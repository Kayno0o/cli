import { badUsage, isSecretName, MASK, truncate } from '@kaynooo/cli-kit'
import { redactHeader, redactJson, redactText } from './env'

const NOTABLE_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'cache-control',
  'etag',
  'last-modified',
  'location',
  'set-cookie',
  'x-request-id',
  'x-correlation-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'retry-after',
  'www-authenticate',
  'server',
])

const IDENTIFIER = /^[a-z_$][\w$]*$/i
const ARRAY_INDEX = /^\d+$/
const EXPECT_EXACT = /^[1-5]\d{2}$/
const EXPECT_CLASS = /^([1-5])xx$/i
const EXPECT_RANGE = /^([1-5]\d{2})-([1-5]\d{2})$/

export function filterHeaders(raw: Record<string, string>, all: boolean, secrets: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {}

  for (const name of Object.keys(raw).sort()) {
    const lower = name.toLowerCase()

    if (!all && !NOTABLE_HEADERS.has(lower))
      continue

    out[lower] = redactHeader(lower, raw[name] ?? '', secrets)
  }

  return out
}

export function validateExpect(spec: string): (status: number) => boolean {
  const parts = spec.split(',').map(part => part.trim()).filter(Boolean)

  if (parts.length === 0)
    badUsage(`--expect takes a status such as 200, 2xx or 200-299, not ${spec}`)

  const checks: ((status: number) => boolean)[] = []

  for (const part of parts) {
    if (EXPECT_EXACT.test(part)) {
      const target = Number(part)

      checks.push(status => status === target)
    }
    else if (EXPECT_CLASS.test(part)) {
      const century = Number(EXPECT_CLASS.exec(part)![1])

      checks.push(status => Math.floor(status / 100) === century)
    }
    else if (EXPECT_RANGE.test(part)) {
      const [, lowText, highText] = EXPECT_RANGE.exec(part)!
      const low = Number(lowText)
      const high = Number(highText)

      if (low > high)
        badUsage(`--expect range ${part} has start greater than end`)

      checks.push(status => status >= low && status <= high)
    }
    else {
      badUsage(`--expect takes a status such as 200, 2xx or 200-299, not ${spec}`)
    }
  }

  return status => checks.some(check => check(status))
}

type PathSegment = string | number

// Parses dot/bracket paths such as `data.items[0].id`, `$.users[1]['first.name']`, or `[0].name`.
export function parsePath(path: string): PathSegment[] {
  const trimmed = path.trim()

  if (trimmed === '')
    badUsage('--pick path cannot be empty')

  let index = 0

  if (trimmed[index] === '$')
    index++

  const segments: PathSegment[] = []

  while (index < trimmed.length) {
    const char = trimmed[index]

    if (char === '.') {
      index++

      if (index >= trimmed.length)
        badUsage(`invalid --pick path: ${path}`)

      let end = index

      while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[')
        end++

      if (end === index)
        badUsage(`invalid --pick path: ${path}`)

      segments.push(trimmed.slice(index, end))
      index = end
    }
    else if (char === '[') {
      index++

      const quote = trimmed[index]

      if (quote === '\'' || quote === '"') {
        index++
        let key = ''

        while (index < trimmed.length && trimmed[index] !== quote) {
          if (trimmed[index] === '\\' && index + 1 < trimmed.length) {
            key += trimmed[index + 1]
            index += 2
          }
          else {
            key += trimmed[index]
            index++
          }
        }

        if (trimmed[index] !== quote || trimmed[index + 1] !== ']')
          badUsage(`invalid --pick path: ${path}`)

        segments.push(key)
        index += 2
      }
      else {
        const close = trimmed.indexOf(']', index)

        if (close === -1)
          badUsage(`invalid --pick path: ${path}`)

        const raw = trimmed.slice(index, close).trim()

        if (!ARRAY_INDEX.test(raw))
          badUsage(`invalid array index in --pick path: ${path}`)

        segments.push(Number(raw))
        index = close + 1
      }
    }
    else if (segments.length === 0) {
      let end = index

      while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[')
        end++

      segments.push(trimmed.slice(index, end))
      index = end
    }
    else {
      badUsage(`invalid --pick path: ${path}`)
    }
  }

  return segments
}

export function pickPath(data: unknown, path: string): { found: true, value: unknown } | { found: false } {
  const segments = parsePath(path)
  let current: unknown = data

  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length)
        return { found: false }

      current = current[segment]
    }
    else {
      if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment))
        return { found: false }

      current = (current as Record<string, unknown>)[segment]
    }
  }

  return { found: true, value: current }
}

export type ShapeNode
  = | { type: 'null' }
    | { type: 'boolean', sample: boolean }
    | { type: 'number', sample: number }
    | { type: 'string', sample: string }
    | { type: 'array', length: number, item: ShapeNode | null }
    | { type: 'object', keys: number, properties: Record<string, { shape: ShapeNode, optional?: boolean }>, truncatedKeys?: number }
    | { type: 'union', variants: ShapeNode[] }

const MAX_OBJECT_KEYS = 40
const MAX_ARRAY_SAMPLE = 12
const MAX_SAMPLE_CHARS = 48
const MAX_SHAPE_DEPTH = 6

export interface ShapeOptions {
  raw?: boolean
  secrets?: readonly string[]
}

function sampleString(text: string, key: string | undefined, { raw = false, secrets = [] }: ShapeOptions): string {
  let safe = text

  if (!raw)
    safe = key !== undefined && isSecretName(key) && text !== '' ? MASK : redactText(text, secrets)

  return truncate(safe.replaceAll(/[\r\n]+/g, ' '), MAX_SAMPLE_CHARS)
}

function mergeShapes(nodes: ShapeNode[]): ShapeNode {
  const [first, ...rest] = nodes

  if (first === undefined)
    return { type: 'null' }

  if (rest.length === 0)
    return first

  // Merge homogeneous objects to mark keys absent in some items as optional.
  if (nodes.every(node => node.type === 'object')) {
    const objects = nodes
    const allKeys: string[] = []
    const seen = new Set<string>()

    for (const obj of objects) {
      for (const key of Object.keys(obj.properties)) {
        if (!seen.has(key)) {
          seen.add(key)
          allKeys.push(key)
        }
      }
    }

    const properties: Record<string, { shape: ShapeNode, optional?: boolean }> = {}
    const kept = allKeys.slice(0, MAX_OBJECT_KEYS)

    for (const key of kept) {
      const present = objects.map(obj => obj.properties[key]).filter((entry): entry is { shape: ShapeNode, optional?: boolean } => entry !== undefined)
      const optional = present.length < objects.length || present.some(entry => entry.optional === true)
      const merged = mergeShapes(present.map(entry => entry.shape))

      properties[key] = optional ? { shape: merged, optional: true } : { shape: merged }
    }

    const truncatedKeys = Math.max(0, allKeys.length - kept.length)

    return truncatedKeys > 0
      ? { type: 'object', keys: allKeys.length, properties, truncatedKeys }
      : { type: 'object', keys: allKeys.length, properties }
  }

  // Collapse identical primitive or array types into the first representative sample.
  const byType = new Map<string, ShapeNode[]>()

  for (const node of nodes) {
    const flat = node.type === 'union' ? node.variants : [node]

    for (const variant of flat) {
      const bucket = byType.get(variant.type) ?? []

      bucket.push(variant)
      byType.set(variant.type, bucket)
    }
  }

  const variants: ShapeNode[] = []

  for (const [type, group] of byType) {
    if (type === 'object') {
      variants.push(mergeShapes(group))
    }
    else if (type === 'array') {
      const arrays = group as Extract<ShapeNode, { type: 'array' }>[]
      const items = arrays.map(arr => arr.item).filter((item): item is ShapeNode => item !== null)
      const representative = arrays[0]!

      variants.push({ type: 'array', length: representative.length, item: items.length === 0 ? null : mergeShapes(items) })
    }
    else {
      variants.push(group[0]!)
    }
  }

  return variants.length === 1 ? variants[0]! : { type: 'union', variants }
}

// Builds a compact structural summary of JSON data without dumping huge arrays.
export function shapeOf(data: unknown, options: ShapeOptions = {}, key?: string, depth = 0): ShapeNode {
  if (data === null)
    return { type: 'null' }

  if (typeof data === 'boolean')
    return { type: 'boolean', sample: data }

  if (typeof data === 'number')
    return { type: 'number', sample: data }

  if (typeof data === 'string')
    return { type: 'string', sample: sampleString(data, key, options) }

  if (Array.isArray(data)) {
    if (data.length === 0 || depth >= MAX_SHAPE_DEPTH)
      return { type: 'array', length: data.length, item: null }

    const sampled = data.slice(0, MAX_ARRAY_SAMPLE).map(item => shapeOf(item, options, undefined, depth + 1))

    return { type: 'array', length: data.length, item: mergeShapes(sampled) }
  }

  if (typeof data === 'object') {
    const entries = Object.entries(data as Record<string, unknown>)

    if (depth >= MAX_SHAPE_DEPTH)
      return { type: 'object', keys: entries.length, properties: {}, ...(entries.length > 0 ? { truncatedKeys: entries.length } : {}) }

    const kept = entries.slice(0, MAX_OBJECT_KEYS)
    const properties: Record<string, { shape: ShapeNode, optional?: boolean }> = {}

    for (const [propKey, propValue] of kept)
      properties[propKey] = { shape: shapeOf(propValue, options, propKey, depth + 1) }

    const truncatedKeys = entries.length - kept.length

    return truncatedKeys > 0
      ? { type: 'object', keys: entries.length, properties, truncatedKeys }
      : { type: 'object', keys: entries.length, properties }
  }

  return { type: 'string', sample: String(data) }
}

export function formatShape(node: ShapeNode, indent = 0): string {
  const pad = '  '.repeat(indent)

  if (node.type === 'null')
    return 'null'

  if (node.type === 'boolean')
    return `boolean (${node.sample})`

  if (node.type === 'number')
    return `number (${node.sample})`

  if (node.type === 'string')
    return `string (${JSON.stringify(node.sample)})`

  if (node.type === 'union')
    return node.variants.map(variant => formatShape(variant, indent)).join(' | ')

  if (node.type === 'array')
    return node.item === null ? `array[${node.length}]` : `array[${node.length}] of ${formatShape(node.item, indent)}`

  const keys = Object.entries(node.properties)

  if (keys.length === 0)
    return node.truncatedKeys !== undefined && node.truncatedKeys > 0 ? `{ /* ${node.truncatedKeys} keys */ }` : '{}'

  const lines = ['{']

  for (const [key, entry] of keys)
    lines.push(`${pad}  ${key}${entry.optional === true ? '?' : ''}: ${formatShape(entry.shape, indent + 1)}`)

  if (node.truncatedKeys !== undefined && node.truncatedKeys > 0)
    lines.push(`${pad}  ... +${node.truncatedKeys} more keys`)

  lines.push(`${pad}}`)

  return lines.join('\n')
}

export interface JsonDiffEntry {
  path: string
  kind: 'add' | 'remove' | 'change'
  before?: unknown
  after?: unknown
  masked?: true
}

function joinJsonPath(base: string, key: string): string {
  return IDENTIFIER.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Semantic JSON diff ignoring object key order and reporting exact `$.path` changes.
export function diffJson(left: unknown, right: unknown, path = '$', out: JsonDiffEntry[] = []): JsonDiffEntry[] {
  if (Object.is(left, right))
    return out

  if (Array.isArray(left) && Array.isArray(right)) {
    const max = Math.max(left.length, right.length)

    for (let index = 0; index < max; index++) {
      const itemPath = `${path}[${index}]`

      if (index >= left.length)
        out.push({ path: itemPath, kind: 'add', after: right[index] })
      else if (index >= right.length)
        out.push({ path: itemPath, kind: 'remove', before: left[index] })
      else
        diffJson(left[index], right[index], itemPath, out)
    }

    return out
  }

  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()

    for (const key of keys) {
      const hasLeft = Object.hasOwn(left, key)
      const hasRight = Object.hasOwn(right, key)
      const childPath = joinJsonPath(path, key)

      if (!hasLeft)
        out.push({ path: childPath, kind: 'add', after: right[key] })
      else if (!hasRight)
        out.push({ path: childPath, kind: 'remove', before: left[key] })
      else
        diffJson(left[key], right[key], childPath, out)
    }

    return out
  }

  out.push({ path, kind: 'change', before: left, after: right })

  return out
}

// Diffs the raw bodies, so two different secrets differ, and reports each change as the masked bodies show it; a change that masking hides comes back flagged `masked`, with no values.
export function diffJsonMasked(left: unknown, right: unknown, secrets: readonly string[] = []): JsonDiffEntry[] {
  const shown = new Map(diffJson(redactJson(left, secrets), redactJson(right, secrets)).map(entry => [`${entry.kind}:${entry.path}`, entry]))

  return diffJson(left, right).map(entry => shown.get(`${entry.kind}:${entry.path}`) ?? { path: entry.path, kind: 'change', masked: true })
}

export interface TextDiffLine {
  kind: 'same' | 'add' | 'remove'
  line: string
}

// Simple line diff for non-JSON responses.
export function diffText(left: string, right: string): TextDiffLine[] {
  const a = left.split('\n')
  const b = right.split('\n')

  if (a.length * b.length > 200_000) {
    // Fallback for very large bodies to avoid quadratic LCS memory.
    const out: TextDiffLine[] = []
    const max = Math.max(a.length, b.length)

    for (let index = 0; index < max; index++) {
      const lineA = a[index]
      const lineB = b[index]

      if (lineA === lineB && lineA !== undefined) {
        out.push({ kind: 'same', line: lineA })
      }
      else {
        if (lineA !== undefined)
          out.push({ kind: 'remove', line: lineA })

        if (lineB !== undefined)
          out.push({ kind: 'add', line: lineB })
      }
    }

    return out
  }

  const rows = a.length + 1
  const cols = b.length + 1
  const dp = new Uint32Array(rows * cols)

  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * cols + j] = a[i] === b[j]
        ? (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1
        : Math.max(dp[(i + 1) * cols + j] ?? 0, dp[i * cols + (j + 1)] ?? 0)
    }
  }

  const out: TextDiffLine[] = []
  let i = 0
  let j = 0

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', line: a[i]! })
      i++
      j++
    }
    else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + (j + 1)] ?? 0)) {
      out.push({ kind: 'remove', line: a[i]! })
      i++
    }
    else {
      out.push({ kind: 'add', line: b[j]! })
      j++
    }
  }

  while (i < a.length)
    out.push({ kind: 'remove', line: a[i++]! })

  while (j < b.length)
    out.push({ kind: 'add', line: b[j++]! })

  return out
}
