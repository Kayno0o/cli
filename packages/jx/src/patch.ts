import type { Document } from 'yaml'
import type { DiffChange } from './diff'
import type { EditableFormat } from './formats'
import type { ConcreteSegment } from './path'
import { patchJsonc, rawBigint, stringifyToml } from '@kaynooo/cli-kit'
import { parseDocument } from 'yaml'
import { cloneData, isPlainObject, parseStrictJson, setOwn } from './formats'
import { formatConcretePath, parseWritePath } from './path'

export interface Assignment {
  rawPath: string
  segments: ConcreteSegment[]
  value: unknown
}

// One edit as a concrete path of keys and indexes, which a YAML document can replay on its own tree.
export type PatchOp = { kind: 'set', path: (string | number)[], value: unknown } | { kind: 'del', path: (string | number)[] }

export interface Patched {
  next: unknown
  changes: DiffChange[]
  ops: PatchOp[]
}

export function parseValueLiteral(raw: string, asString: boolean): unknown {
  if (asString)
    return raw

  const trimmed = raw.trim()

  if (trimmed === '')
    return ''

  try {
    return parseStrictJson(trimmed)
  }
  catch {
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"'))
      throw new Error(`invalid JSON literal: ${raw} (use --string to store as plain text)`)

    return raw
  }
}

export function parseAssignment(expr: string, asString: boolean): Assignment {
  const eq = expr.indexOf('=')

  if (eq <= 0)
    throw new Error(`expected <path>=<value>, got ${expr}`)

  const rawPath = expr.slice(0, eq).trim()
  const rawValue = expr.slice(eq + 1)

  return {
    rawPath,
    segments: parseWritePath(rawPath),
    value: parseValueLiteral(rawValue, asString),
  }
}

function resolveIndex(length: number, index: number, allowEnd: boolean): number {
  const resolved = index < 0 ? length + index : index
  const upper = allowEnd ? length : length - 1

  if (resolved < 0 || resolved > upper)
    throw new Error(`array index ${index} out of bounds (length ${length})`)

  return resolved
}

export function applySet(root: unknown, assignments: readonly Assignment[]): Patched {
  const next = cloneData(root)
  const changes: DiffChange[] = []
  const ops: PatchOp[] = []

  for (const { segments, value } of assignments) {
    let current: unknown = next
    const trail: (string | number)[] = []

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!
      const peek = segments[i + 1]!

      if (seg.kind === 'append')
        throw new Error('append [] is only allowed at the end of a path')

      if (seg.kind === 'key') {
        if (!isPlainObject(current))
          throw new Error(`cannot traverse property '${seg.key}' on non-object at ${formatConcretePath(segments.slice(0, i))}`)

        if (!Object.hasOwn(current, seg.key) || current[seg.key] === undefined || current[seg.key] === null)
          setOwn(current, seg.key, peek.kind === 'index' || peek.kind === 'append' ? [] : {})

        current = current[seg.key]
        trail.push(seg.key)
      }
      else {
        if (!Array.isArray(current))
          throw new TypeError(`cannot index non-array at ${formatConcretePath(segments.slice(0, i))}`)

        const idx = resolveIndex(current.length, seg.index, false)

        current = current[idx]
        trail.push(idx)
      }
    }

    const last = segments.at(-1)!
    const path = formatConcretePath(segments)

    if (last.kind === 'key') {
      if (!isPlainObject(current))
        throw new Error(`cannot set property '${last.key}' on non-object at ${formatConcretePath(segments.slice(0, -1))}`)

      const existed = Object.hasOwn(current, last.key)
      const before = current[last.key]

      if (existed && Bun.deepEquals(before, value, true))
        continue

      setOwn(current, last.key, value)
      changes.push(existed ? { kind: 'change', path, before, after: value } : { kind: 'add', path, after: value })
      ops.push({ kind: 'set', path: [...trail, last.key], value })
    }
    else if (last.kind === 'append') {
      if (!Array.isArray(current))
        throw new TypeError(`cannot append to non-array at ${formatConcretePath(segments.slice(0, -1))}`)

      const appendedIndex = current.length

      current.push(value)
      changes.push({
        kind: 'add',
        path: formatConcretePath([...segments.slice(0, -1), { kind: 'index', index: appendedIndex }]),
        after: value,
      })
      ops.push({ kind: 'set', path: [...trail, appendedIndex], value })
    }
    else {
      if (!Array.isArray(current))
        throw new TypeError(`cannot index non-array at ${formatConcretePath(segments.slice(0, -1))}`)

      const idx = resolveIndex(current.length, last.index, true)
      const existed = idx < current.length
      const before = current[idx]

      if (existed && Bun.deepEquals(before, value, true))
        continue

      current[idx] = value
      changes.push(existed ? { kind: 'change', path, before, after: value } : { kind: 'add', path, after: value })
      ops.push({ kind: 'set', path: [...trail, idx], value })
    }
  }

  return { next, changes, ops }
}

export function applyDel(root: unknown, rawPaths: readonly string[]): Patched {
  const next = cloneData(root)
  const changes: DiffChange[] = []
  const ops: PatchOp[] = []

  for (const rawPath of rawPaths) {
    const segments = parseWritePath(rawPath)
    let current: unknown = next
    const trail: (string | number)[] = []

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!

      if (seg.kind === 'append')
        throw new Error(`cannot delete append path: ${rawPath}`)

      if (seg.kind === 'key') {
        if (!isPlainObject(current) || !Object.hasOwn(current, seg.key))
          throw new Error(`path not found: ${rawPath}`)

        current = current[seg.key]
        trail.push(seg.key)
      }
      else {
        if (!Array.isArray(current))
          throw new TypeError(`path not found: ${rawPath}`)

        const idx = resolveIndex(current.length, seg.index, false)

        current = current[idx]
        trail.push(idx)
      }
    }

    const last = segments.at(-1)!
    const path = formatConcretePath(segments)

    if (last.kind === 'append')
      throw new Error(`cannot delete append path: ${rawPath}`)

    if (last.kind === 'key') {
      if (!isPlainObject(current) || !Object.hasOwn(current, last.key))
        throw new Error(`path not found: ${rawPath}`)

      const before = current[last.key]

      delete current[last.key]
      changes.push({ kind: 'remove', path, before })
      ops.push({ kind: 'del', path: [...trail, last.key] })
    }
    else {
      if (!Array.isArray(current))
        throw new TypeError(`path not found: ${rawPath}`)

      const idx = resolveIndex(current.length, last.index, false)
      const before = current[idx]

      current.splice(idx, 1)
      changes.push({ kind: 'remove', path, before })
      ops.push({ kind: 'del', path: [...trail, idx] })
    }
  }

  return { next, changes, ops }
}

function containsNull(value: unknown): boolean {
  if (value === null)
    return true

  if (Array.isArray(value))
    return value.some(containsNull)

  return isPlainObject(value) && Object.values(value).some(containsNull)
}

// TOML has no null, so a rewrite would drop the key and report a change it never made.
export function assertStorable(format: EditableFormat, assignments: readonly Assignment[]): void {
  if (format !== 'toml')
    return

  for (const { rawPath, value } of assignments) {
    if (containsNull(value))
      throw new Error(`TOML cannot store null (${rawPath})`)
  }
}

// Scans for a `#` outside the strings, which is all a TOML comment is.
export function hasTomlComment(text: string): boolean {
  let i = 0

  while (i < text.length) {
    const ch = text[i]!

    if (ch === '#')
      return true

    if (ch !== '"' && ch !== '\'') {
      i++

      continue
    }

    const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch

    i += quote.length

    while (i < text.length && !text.startsWith(quote, i) && (quote.length === 3 || text[i] !== '\n'))
      i += ch === '"' && text[i] === '\\' ? 2 : 1

    i += quote.length
  }

  return false
}

// Braces and brackets padded inside, as `{ a: 1 }` and `[ 1 ]`, which the yaml package only writes when told.
const PADDED_FLOW = /[[{] \S/

function patchYaml(text: string, ops: readonly PatchOp[]): string {
  const doc: Document = parseDocument(text, { intAsBigInt: true })

  if (doc.errors.length > 0)
    throw new Error(doc.errors[0]!.message)

  for (const op of ops) {
    if (op.kind === 'del')
      doc.deleteIn(op.path)
    else
      doc.setIn(op.path, typeof op.value === 'object' && op.value !== null ? doc.createNode(op.value) : op.value)
  }

  return doc.toString({ lineWidth: 0, flowCollectionPadding: PADDED_FLOW.test(text) })
}

// The new text of a file, patched in place where its format allows so what the edit did not touch stays as written.
export function renderPatched(format: EditableFormat, text: string, before: unknown, { next, ops }: Patched, compact: boolean): string {
  let out: string

  if (format === 'toml') {
    if (hasTomlComment(text))
      throw new Error('this TOML file has comments that a rewrite would lose: remove them or edit the file by hand')

    out = `${stringifyToml(next)}\n`
  }
  else if (format === 'yaml') {
    out = patchYaml(text, ops)
  }
  else {
    out = compact ? `${JSON.stringify(next, rawBigint)}\n` : patchJsonc(text, before as Record<string, unknown>, next as Record<string, unknown>)
  }

  return text.includes('\r\n') ? out.replaceAll(/\r?\n/g, '\r\n') : out
}
