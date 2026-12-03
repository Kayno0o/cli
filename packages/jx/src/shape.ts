import process from 'node:process'
import { isSecretName, MASK, maskValue, paint, role, takesControlCodes, truncate } from '@kaynooo/cli-kit'
import { dateKey, isDateValue, isPlainObject } from './formats'

export type ValueType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array' | 'date'

export interface ShapeNode {
  types: ValueType[]
  count: number
  optional?: boolean
  present?: number
  total?: number
  distinct?: number
  distinctCapped?: boolean
  samples?: string[]
  minLength?: number
  maxLength?: number
  item?: ShapeNode
  keys?: Record<string, ShapeNode>
  keyCount?: number
  truncated?: boolean
}

export interface ShapeOptions {
  maxDepth?: number
  mask?: boolean
}

const DISTINCT_CAP = 1000
const MAX_SAMPLES = 3
const SAMPLE_WIDTH = 40

interface Collector {
  types: Set<ValueType>
  count: number
  distinct: Set<string>
  distinctCapped: boolean
  samples: string[]
  minLength: number
  maxLength: number
  hasArray: boolean
  item: Collector | undefined
  keys: Map<string, Collector>
  objectCount: number
  allKeyNames: Set<string>
  truncated: boolean
}

function createCollector(): Collector {
  return {
    types: new Set(),
    count: 0,
    distinct: new Set(),
    distinctCapped: false,
    samples: [],
    minLength: Number.POSITIVE_INFINITY,
    maxLength: 0,
    hasArray: false,
    item: undefined,
    keys: new Map(),
    objectCount: 0,
    allKeyNames: new Set(),
    truncated: false,
  }
}

function typeOf(value: unknown): ValueType {
  if (value === null)
    return 'null'

  if (Array.isArray(value))
    return 'array'

  if (isDateValue(value))
    return 'date'

  if (typeof value === 'object')
    return 'object'

  if (typeof value === 'number' || typeof value === 'bigint')
    return 'number'

  return typeof value === 'boolean' ? 'boolean' : 'string'
}

function formatSample(value: unknown, keyName: string | undefined, mask: boolean): string {
  if (value === null)
    return 'null'

  if (mask && keyName !== undefined && isSecretName(keyName))
    return JSON.stringify(MASK)

  if (typeof value === 'string') {
    const safe = mask ? maskValue(keyName ?? '', value) : value

    return JSON.stringify(truncate(safe, SAMPLE_WIDTH))
  }

  return value instanceof Date ? value.toISOString() : String(value)
}

function rawKey(value: unknown): string {
  if (value === null)
    return 'null:'

  return isDateValue(value) ? `date:${dateKey(value)}` : `${typeof value}:${String(value)}`
}

function observe(collector: Collector, value: unknown, depth: number, maxDepth: number, keyName: string | undefined, mask: boolean): void {
  const kind = typeOf(value)

  collector.types.add(kind)
  collector.count++

  if (kind === 'array') {
    const list = value as unknown[]

    collector.hasArray = true
    collector.minLength = Math.min(collector.minLength, list.length)
    collector.maxLength = Math.max(collector.maxLength, list.length)

    if (depth >= maxDepth) {
      if (list.length > 0)
        collector.truncated = true

      return
    }

    if (list.length > 0) {
      collector.item ??= createCollector()

      for (const entry of list)
        observe(collector.item, entry, depth + 1, maxDepth, keyName, mask)
    }

    return
  }

  if (kind === 'object') {
    const obj = value as Record<string, unknown>

    collector.objectCount++

    for (const key of Object.keys(obj))
      collector.allKeyNames.add(key)

    if (depth >= maxDepth) {
      if (Object.keys(obj).length > 0)
        collector.truncated = true

      return
    }

    for (const [key, entry] of Object.entries(obj)) {
      let child = collector.keys.get(key)

      if (child === undefined) {
        child = createCollector()
        collector.keys.set(key, child)
      }

      observe(child, entry, depth + 1, maxDepth, key, mask)
    }

    return
  }

  if (kind === 'null')
    return

  const id = rawKey(value)

  if (!collector.distinct.has(id)) {
    if (collector.distinct.size < DISTINCT_CAP) {
      collector.distinct.add(id)
    }
    else {
      collector.distinctCapped = true
    }

    const shown = formatSample(value, keyName, mask)

    if (collector.samples.length < MAX_SAMPLES && !collector.samples.includes(shown))
      collector.samples.push(shown)
  }
}

const TYPE_ORDER: readonly ValueType[] = ['object', 'array', 'string', 'number', 'boolean', 'date', 'null']

function finalize(collector: Collector, parentObjects?: number): ShapeNode {
  const types = TYPE_ORDER.filter(t => collector.types.has(t))
  const node: ShapeNode = { types, count: collector.count }

  if (parentObjects !== undefined && parentObjects > 1 && collector.count < parentObjects) {
    node.optional = true
    node.present = collector.count
    node.total = parentObjects
  }

  if (collector.hasArray) {
    node.minLength = collector.minLength === Number.POSITIVE_INFINITY ? 0 : collector.minLength
    node.maxLength = collector.maxLength

    if (collector.item !== undefined)
      node.item = finalize(collector.item)
  }

  if (collector.objectCount > 0) {
    node.keyCount = collector.allKeyNames.size

    if (collector.keys.size > 0) {
      const keys: Record<string, ShapeNode> = {}

      for (const [key, child] of collector.keys.entries())
        keys[key] = finalize(child, collector.objectCount)

      node.keys = keys
    }
  }

  if (collector.distinct.size > 0) {
    node.distinct = collector.distinct.size

    if (collector.distinctCapped)
      node.distinctCapped = true
  }

  if (collector.samples.length > 0)
    node.samples = collector.samples

  if (collector.truncated)
    node.truncated = true

  return node
}

export function inspectShape(data: unknown, { maxDepth = 4, mask = true }: ShapeOptions = {}): ShapeNode {
  const root = createCollector()

  observe(root, data, 0, maxDepth, undefined, mask)

  return finalize(root)
}

function formatLength(min: number | undefined, max: number | undefined): string {
  if (min === undefined || max === undefined)
    return ''

  return min === max ? `[${min}]` : `[${min}..${max}]`
}

function formatTypeSummary(node: ShapeNode): string {
  const parts = node.types.map((type) => {
    if (type === 'array')
      return `array${formatLength(node.minLength, node.maxLength)}`

    if (type === 'object') {
      return node.truncated === true && node.keyCount !== undefined ? `object{${node.keyCount} keys}` : 'object'
    }

    return type
  })

  return parts.join(' | ')
}

function formatMeta(node: ShapeNode): string {
  const bits: string[] = []

  if (node.optional === true && node.present !== undefined && node.total !== undefined)
    bits.push(`${node.present}/${node.total}`)

  if (node.distinct !== undefined && node.count > 1)
    bits.push(`${node.distinct}${node.distinctCapped === true ? '+' : ''} distinct`)

  if (node.samples !== undefined && node.samples.length > 0)
    bits.push(`e.g. ${node.samples.join(', ')}`)

  return bits.length === 0 ? '' : `  (${bits.join('; ')})`
}

export function renderShape(node: ShapeNode, stream: { isTTY?: boolean } = process.stdout): string {
  const styled = takesControlCodes(stream)
  const keyTint = styled ? role('accent', stream) : (text: string) => text
  const typeTint = styled ? paint(stream).yellow : (text: string) => text
  const metaTint = styled ? role('label', stream) : (text: string) => text
  const lines: string[] = []

  function walk(current: ShapeNode, label: string | undefined, indent: string): void {
    const optionalMark = current.optional === true ? '?' : ''
    const typeText = typeTint(formatTypeSummary(current))
    const metaText = metaTint(formatMeta(current))

    lines.push(label === undefined ? `${indent}${typeText}${metaText}` : `${indent}${keyTint(`${label}${optionalMark}`)}: ${typeText}${metaText}`)

    if (current.keys !== undefined) {
      for (const [key, child] of Object.entries(current.keys))
        walk(child, key, `${indent}  `)
    }

    if (current.item !== undefined) {
      if (current.item.keys !== undefined && current.item.types.length === 1 && current.item.types[0] === 'object') {
        for (const [key, child] of Object.entries(current.item.keys))
          walk(child, key, `${indent}  `)
      }
      else {
        walk(current.item, '[]', `${indent}  `)
      }
    }
    else if (current.truncated === true && current.types.includes('array') && current.maxLength !== undefined && current.maxLength > 0) {
      lines.push(`${indent}  ${metaTint('…')}`)
    }
  }

  walk(node, undefined, '')

  return lines.join('\n')
}

export function rootSummary(data: unknown): { rootType: ValueType, count?: number } {
  const rootType = typeOf(data)

  if (Array.isArray(data))
    return { rootType, count: data.length }

  return isPlainObject(data) ? { rootType, count: Object.keys(data).length } : { rootType }
}
