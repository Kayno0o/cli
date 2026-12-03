import { isPlainObject } from './formats'

export type ComparisonOp = '==' | '!=' | '>' | '>=' | '<' | '<=' | '~='

export type Predicate
  = | { kind: 'compare', field: PathSegment[], op: ComparisonOp, value: unknown, regex?: RegExp }
    | { kind: 'exists', field: PathSegment[], negated: boolean }
    | { kind: 'and', left: Predicate, right: Predicate }
    | { kind: 'or', left: Predicate, right: Predicate }

export type PathSegment
  = | { kind: 'key', key: string }
    | { kind: 'index', index: number }
    | { kind: 'slice', start: number | undefined, end: number | undefined }
    | { kind: 'wildcard' }
    | { kind: 'filter', predicate: Predicate }

export type ConcreteSegment
  = | { kind: 'key', key: string }
    | { kind: 'index', index: number }
    | { kind: 'append' }

const IDENT_KEY = /^[a-z_$][\w$-]*$/i
const INTEGER = /^-?\d+$/
const NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i

function readQuoted(input: string, start: number): { value: string, next: number } {
  const quote = input[start]!
  let out = ''

  for (let i = start + 1; i < input.length; i++) {
    const ch = input[i]!

    if (ch === '\\') {
      const escaped = input[i + 1]

      if (escaped === undefined)
        throw new Error(`unterminated escape in ${input}`)

      if (escaped === 'n')
        out += '\n'
      else if (escaped === 't')
        out += '\t'
      else if (escaped === 'r')
        out += '\r'
      else
        out += escaped

      i++

      continue
    }

    if (ch === quote)
      return { value: out, next: i + 1 }

    out += ch
  }

  throw new Error(`unterminated string literal in ${input}`)
}

function findMatchingBracket(input: string, openIndex: number): number {
  let depth = 0
  let inQuote: string | undefined

  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]!

    if (inQuote !== undefined) {
      if (ch === '\\') {
        i++
      }
      else if (ch === inQuote) {
        inQuote = undefined
      }

      continue
    }

    if (ch === '"' || ch === '\'') {
      inQuote = ch

      continue
    }

    if (ch === '[') {
      depth++
    }
    else if (ch === ']') {
      depth--

      if (depth === 0)
        return i
    }
  }

  throw new Error(`unclosed '[' in path: ${input}`)
}

function parseLiteral(raw: string): unknown {
  const trimmed = raw.trim()

  if (trimmed === '')
    throw new Error('expected value in filter expression')

  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    const { value, next } = readQuoted(trimmed, 0)

    if (next !== trimmed.length)
      throw new Error(`unexpected characters after literal: ${trimmed}`)

    return value
  }

  if (trimmed === 'true')
    return true

  if (trimmed === 'false')
    return false

  if (trimmed === 'null')
    return null

  if (NUMBER_LITERAL.test(trimmed)) {
    const num = Number(trimmed)

    if (Number.isFinite(num))
      return num
  }

  return trimmed
}

function splitTopLevel(input: string, operator: '&&' | '||'): string[] {
  const parts: string[] = []
  let start = 0
  let inQuote: string | undefined
  let brackets = 0

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!

    if (inQuote !== undefined) {
      if (ch === '\\')
        i++
      else if (ch === inQuote)
        inQuote = undefined

      continue
    }

    if (ch === '"' || ch === '\'') {
      inQuote = ch

      continue
    }

    if (ch === '[') {
      brackets++

      continue
    }

    if (ch === ']') {
      brackets = Math.max(0, brackets - 1)

      continue
    }

    if (brackets === 0 && input.startsWith(operator, i)) {
      parts.push(input.slice(start, i))
      start = i + operator.length
      i += operator.length - 1
    }
  }

  parts.push(input.slice(start))

  return parts
}

const COMPARE_OPS: readonly ComparisonOp[] = ['==', '!=', '>=', '<=', '~=', '>', '<']

function findComparisonOp(expr: string): { op: ComparisonOp, index: number } | undefined {
  let inQuote: string | undefined
  let brackets = 0

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!

    if (inQuote !== undefined) {
      if (ch === '\\')
        i++
      else if (ch === inQuote)
        inQuote = undefined

      continue
    }

    if (ch === '"' || ch === '\'') {
      inQuote = ch

      continue
    }

    if (ch === '[') {
      brackets++

      continue
    }

    if (ch === ']') {
      brackets = Math.max(0, brackets - 1)

      continue
    }

    if (brackets !== 0)
      continue

    for (const op of COMPARE_OPS) {
      if (expr.startsWith(op, i))
        return { op, index: i }
    }
  }

  return undefined
}

function normalizeFilterField(raw: string): string {
  if (raw === '@')
    return '.'

  return raw.startsWith('@.') ? raw.slice(1) : raw
}

function parseSliceBound(text: string): number | undefined {
  if (text === '')
    return undefined

  return INTEGER.test(text) ? Number(text) : Number.NaN
}

function iterableValues(current: unknown): unknown[] {
  if (Array.isArray(current))
    return current

  return isPlainObject(current) ? Object.values(current) : []
}

export function parsePredicate(raw: string): Predicate {
  const expr = raw.trim()

  if (expr === '')
    throw new Error('empty filter expression')

  const orParts = splitTopLevel(expr, '||')

  if (orParts.length > 1)
    return orParts.map(parsePredicate).reduce((left, right) => ({ kind: 'or', left, right }))

  const andParts = splitTopLevel(expr, '&&')

  if (andParts.length > 1)
    return andParts.map(parsePredicate).reduce((left, right) => ({ kind: 'and', left, right }))

  const found = findComparisonOp(expr)

  if (found !== undefined) {
    const lhs = expr.slice(0, found.index).trim()
    const rhs = expr.slice(found.index + found.op.length).trim()

    if (lhs === '')
      throw new Error(`missing field before '${found.op}' in filter: ${expr}`)

    const field = parsePath(normalizeFilterField(lhs))
    const value = parseLiteral(rhs)

    if (found.op === '~=') {
      let regex: RegExp

      try {
        regex = new RegExp(String(value))
      }
      catch {
        throw new Error(`invalid regex '${String(value)}' in filter: ${expr}`)
      }

      return { kind: 'compare', field, op: found.op, value, regex }
    }

    return { kind: 'compare', field, op: found.op, value }
  }

  const negated = expr.startsWith('!')
  const target = (negated ? expr.slice(1) : expr).trim()

  if (target === '')
    throw new Error(`invalid filter expression: ${expr}`)

  return { kind: 'exists', field: parsePath(normalizeFilterField(target)), negated }
}

export function parsePath(raw: string): PathSegment[] {
  const trimmed = raw.trim()

  if (trimmed === '' || trimmed === '.' || trimmed === '$')
    return []

  let i = 0

  if (trimmed.startsWith('$.'))
    i = 2
  else if (trimmed.startsWith('$['))
    i = 1
  else if (trimmed.startsWith('.'))
    i = 1

  const segments: PathSegment[] = []

  while (i < trimmed.length) {
    const ch = trimmed[i]!

    if (ch === '.') {
      i++

      if (i >= trimmed.length)
        throw new Error(`trailing '.' in path: ${raw}`)

      continue
    }

    if (ch === '*') {
      segments.push({ kind: 'wildcard' })
      i++

      if (i < trimmed.length && trimmed[i] !== '.' && trimmed[i] !== '[')
        throw new Error(`unexpected '${trimmed[i]}' after '*' in path: ${raw}`)

      continue
    }

    if (ch === '[') {
      const close = findMatchingBracket(trimmed, i)
      const inner = trimmed.slice(i + 1, close).trim()

      if (inner === '' || inner === '*') {
        segments.push({ kind: 'wildcard' })
      }
      else if (inner.startsWith('?')) {
        segments.push({ kind: 'filter', predicate: parsePredicate(inner.slice(1)) })
      }
      else if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith('\'') && inner.endsWith('\''))) {
        const { value, next } = readQuoted(inner, 0)

        if (next !== inner.length)
          throw new Error(`invalid quoted key in path: ${raw}`)

        segments.push({ kind: 'key', key: value })
      }
      else if (inner.includes(':')) {
        const parts = inner.split(':')

        if (parts.length !== 2)
          throw new Error(`invalid slice '${inner}' in path: ${raw}`)

        const start = parseSliceBound(parts[0]!.trim())
        const end = parseSliceBound(parts[1]!.trim())

        if ((start !== undefined && Number.isNaN(start)) || (end !== undefined && Number.isNaN(end)))
          throw new Error(`invalid slice '${inner}' in path: ${raw}`)

        segments.push({ kind: 'slice', start, end })
      }
      else if (INTEGER.test(inner)) {
        segments.push({ kind: 'index', index: Number(inner) })
      }
      else {
        throw new Error(`invalid bracket expression '[${inner}]' in path: ${raw}`)
      }

      i = close + 1

      continue
    }

    // Bare key segment up to next '.' or '['.
    let end = i

    while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[')
      end++

    const key = trimmed.slice(i, end)

    if (key === '')
      throw new Error(`empty path segment in: ${raw}`)

    segments.push({ kind: 'key', key })
    i = end
  }

  return segments
}

export function parseWritePath(raw: string): ConcreteSegment[] {
  const trimmed = raw.trim()

  if (trimmed === '' || trimmed === '.' || trimmed === '$')
    throw new Error('path cannot be root for this operation')

  const segments = parsePath(trimmed)
  const concrete: ConcreteSegment[] = []

  for (const [index, segment] of segments.entries()) {
    if (segment.kind === 'key') {
      concrete.push(segment)
    }
    else if (segment.kind === 'index') {
      concrete.push(segment)
    }
    else if (segment.kind === 'wildcard' && index === segments.length - 1 && trimmed.endsWith('[]')) {
      concrete.push({ kind: 'append' })
    }
    else {
      throw new Error(`wildcards, slices and filters are not allowed in write path: ${raw}`)
    }
  }

  return concrete
}

export function hasFanOut(segments: readonly PathSegment[]): boolean {
  return segments.some(segment => segment.kind === 'wildcard' || segment.kind === 'filter' || segment.kind === 'slice')
}

function compareValues(actual: unknown, op: ComparisonOp, expected: unknown, regex?: RegExp): boolean {
  if (op === '==')
    return actual === expected

  if (op === '!=')
    return actual !== expected

  if (op === '~=') {
    if (actual === undefined || actual === null)
      return false

    return (regex ?? new RegExp(String(expected))).test(String(actual))
  }

  if (typeof actual === 'number' && typeof expected === 'number') {
    if (op === '>')
      return actual > expected

    if (op === '>=')
      return actual >= expected

    return op === '<' ? actual < expected : actual <= expected
  }

  if (typeof actual === 'string' && typeof expected === 'string') {
    if (op === '>')
      return actual > expected

    if (op === '>=')
      return actual >= expected

    return op === '<' ? actual < expected : actual <= expected
  }

  return false
}

export function evalPredicate(item: unknown, predicate: Predicate): boolean {
  if (predicate.kind === 'and')
    return evalPredicate(item, predicate.left) && evalPredicate(item, predicate.right)

  if (predicate.kind === 'or')
    return evalPredicate(item, predicate.left) || evalPredicate(item, predicate.right)

  const result = queryPath(item, predicate.field)

  if (predicate.kind === 'exists') {
    const present = result.found && result.value !== null && result.value !== undefined && result.value !== false && result.value !== ''

    return predicate.negated ? !present : present
  }

  if (!result.found)
    return predicate.op === '!=' && predicate.value !== null && predicate.value !== undefined

  return compareValues(result.value, predicate.op, predicate.value, predicate.regex)
}

export interface QueryResult {
  found: boolean
  value: unknown
}

function stepSingle(current: unknown, segment: PathSegment): QueryResult {
  if (segment.kind === 'key') {
    if (isPlainObject(current) && Object.hasOwn(current, segment.key))
      return { found: true, value: current[segment.key] }

    return { found: false, value: undefined }
  }

  if (segment.kind === 'index') {
    if (!Array.isArray(current))
      return { found: false, value: undefined }

    const idx = segment.index < 0 ? current.length + segment.index : segment.index

    return idx < 0 || idx >= current.length ? { found: false, value: undefined } : { found: true, value: current[idx] }
  }

  return { found: false, value: undefined }
}

function collectFanOut(current: unknown, segments: readonly PathSegment[], offset: number): unknown[] {
  if (offset >= segments.length)
    return [current]

  const segment = segments[offset]!

  if (segment.kind === 'wildcard')
    return iterableValues(current).flatMap(item => collectFanOut(item, segments, offset + 1))

  if (segment.kind === 'slice') {
    if (!Array.isArray(current))
      return []

    return current.slice(segment.start, segment.end).flatMap(item => collectFanOut(item, segments, offset + 1))
  }

  if (segment.kind === 'filter')
    return iterableValues(current).filter(item => evalPredicate(item, segment.predicate)).flatMap(item => collectFanOut(item, segments, offset + 1))

  const next = stepSingle(current, segment)

  return next.found ? collectFanOut(next.value, segments, offset + 1) : []
}

export function queryPath(root: unknown, segments: readonly PathSegment[]): QueryResult {
  if (segments.length === 0)
    return { found: true, value: root }

  if (!hasFanOut(segments)) {
    let current = root

    for (const segment of segments) {
      const next = stepSingle(current, segment)

      if (!next.found)
        return { found: false, value: undefined }

      current = next.value
    }

    return { found: true, value: current }
  }

  return { found: true, value: collectFanOut(root, segments, 0) }
}

export function formatPath(parts: readonly (string | number)[]): string {
  let out = '$'

  for (const part of parts) {
    if (typeof part === 'number')
      out += `[${part}]`
    else if (IDENT_KEY.test(part))
      out += `.${part}`
    else
      out += `[${JSON.stringify(part)}]`
  }

  return out
}

export function formatConcretePath(segments: readonly ConcreteSegment[]): string {
  let out = '$'

  for (const segment of segments) {
    if (segment.kind === 'append')
      out += '[]'
    else if (segment.kind === 'index')
      out += `[${segment.index}]`
    else if (IDENT_KEY.test(segment.key))
      out += `.${segment.key}`
    else
      out += `[${JSON.stringify(segment.key)}]`
  }

  return out
}
