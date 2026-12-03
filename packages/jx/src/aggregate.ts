import process from 'node:process'
import { bar, formatPercent, keyValue, rawBigint, role, sparkline, takesControlCodes, textWidth } from '@kaynooo/cli-kit'
import { evalPredicate, parsePath, parsePredicate, queryPath } from './path'

export interface GroupBucket {
  key: string
  count: number
  percent: number
}

export interface GroupResult {
  field: string
  total: number
  unique: number
  groups: GroupBucket[]
  otherGroups: number
  otherCount: number
}

export interface StatsResult {
  field: string
  count: number
  skipped: number
  min: number
  p50: number
  p95: number
  p99: number
  max: number
  mean: number
  sum: number
  histogram: number[]
}

function toRecords(data: unknown, fieldExpr: string): { records: unknown[], fieldPath: ReturnType<typeof parsePath> } {
  const fieldPath = parsePath(fieldExpr)

  if (Array.isArray(data))
    return { records: data, fieldPath }

  // Support querying into a nested array via `items[*].status` on an object root.
  const queried = queryPath(data, fieldPath)

  if (queried.found && Array.isArray(queried.value))
    return { records: queried.value, fieldPath: [] }

  throw new Error('input must be a JSON array, JSONL stream, or CSV table')
}

function keyLabel(value: unknown, found: boolean): string {
  if (!found || value === undefined)
    return '(missing)'

  if (value === null)
    return '(null)'

  if (typeof value === 'string')
    return value === '' ? '(empty)' : value

  return typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? String(value) : JSON.stringify(value, rawBigint)
}

export function groupRecords(data: unknown, fieldExpr: string, options: { where?: string, top?: number } = {}): GroupResult {
  const { records, fieldPath } = toRecords(data, fieldExpr)
  const predicate = options.where === undefined ? undefined : parsePredicate(options.where)
  const filtered = predicate === undefined ? records : records.filter(record => evalPredicate(record, predicate))
  const counts = new Map<string, number>()

  for (const record of filtered) {
    const res = fieldPath.length === 0 ? { found: true, value: record } : queryPath(record, fieldPath)
    const label = keyLabel(res.value, res.found)

    counts.set(label, (counts.get(label) ?? 0) + 1)
  }

  const total = filtered.length
  const sorted = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]): GroupBucket => ({
      key,
      count,
      percent: total === 0 ? 0 : count / total,
    }))

  const limit = options.top
  const shown = limit !== undefined && limit < sorted.length ? sorted.slice(0, limit) : sorted
  const rest = limit !== undefined && limit < sorted.length ? sorted.slice(limit) : []
  const otherCount = rest.reduce((acc, item) => acc + item.count, 0)

  return {
    field: fieldExpr,
    total,
    unique: sorted.length,
    groups: shown,
    otherGroups: rest.length,
    otherCount,
  }
}

export function renderGroup(result: GroupResult, stream: { isTTY?: boolean } = process.stdout): string {
  if (result.groups.length === 0)
    return 'no matching records'

  // A reduce, not Math.max(...list): spreading a million groups overflows the call stack.
  const widest = (sizes: number[]): number => sizes.reduce((max, size) => Math.max(max, size), 0)
  const maxCount = widest(result.groups.map(group => group.count))
  const keyWidth = widest(result.groups.map(group => textWidth(group.key)))
  const countWidth = widest(result.groups.map(group => String(group.count).length))
  const pctTexts = result.groups.map(group => formatPercent(group.percent, 1))
  const pctWidth = widest(pctTexts.map(text => text.length))
  const muted = takesControlCodes(stream) ? role('label', stream) : (text: string) => text

  const lines = result.groups.map((group, index) => {
    const label = `${group.key}${' '.repeat(keyWidth - textWidth(group.key))}`
    const count = String(group.count).padStart(countWidth)
    const pct = pctTexts[index]!.padStart(pctWidth)
    const gauge = bar(maxCount === 0 ? 0 : group.count / maxCount, { width: 20, stream })

    return `${label}  ${count}  ${muted(pct)}  ${gauge}`
  })

  if (result.otherGroups > 0)
    lines.push(muted(`… ${result.otherGroups} more (${result.otherCount} records)`))

  return lines.join('\n')
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined

  if (typeof value === 'string') {
    const trimmed = value.trim()

    if (trimmed === '')
      return undefined

    const num = Number(trimmed)

    return Number.isFinite(num) ? num : undefined
  }

  return undefined
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 1)
    return sorted[0]!

  const pos = (sorted.length - 1) * p
  const lower = Math.floor(pos)
  const upper = Math.ceil(pos)

  if (lower === upper)
    return sorted[lower]!

  const weight = pos - lower

  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

function buildHistogram(sorted: readonly number[], bins = 16): number[] {
  if (sorted.length === 0)
    return []

  const min = sorted[0]!
  const max = sorted.at(-1)!

  if (min === max)
    return [sorted.length]

  const count = Math.min(bins, sorted.length)
  const buckets = Array.from<number>({ length: count }).fill(0)
  const span = max - min

  for (const value of sorted) {
    const idx = Math.min(count - 1, Math.floor(((value - min) / span) * count))

    buckets[idx] = (buckets[idx] ?? 0) + 1
  }

  return buckets
}

export function statsRecords(data: unknown, fieldExpr: string, options: { where?: string } = {}): StatsResult {
  const { records, fieldPath } = toRecords(data, fieldExpr)
  const predicate = options.where === undefined ? undefined : parsePredicate(options.where)
  const filtered = predicate === undefined ? records : records.filter(record => evalPredicate(record, predicate))
  const numbers: number[] = []
  let skipped = 0

  for (const record of filtered) {
    const res = fieldPath.length === 0 ? { found: true, value: record } : queryPath(record, fieldPath)
    const num = res.found ? toFiniteNumber(res.value) : undefined

    if (num === undefined)
      skipped++
    else
      numbers.push(num)
  }

  if (numbers.length === 0)
    throw new Error(`no numeric values found for '${fieldExpr}'`)

  numbers.sort((a, b) => a - b)

  let sum = 0

  for (const num of numbers)
    sum += num

  const mean = sum / numbers.length

  return {
    field: fieldExpr,
    count: numbers.length,
    skipped,
    min: numbers[0]!,
    p50: percentile(numbers, 0.5),
    p95: percentile(numbers, 0.95),
    p99: percentile(numbers, 0.99),
    max: numbers.at(-1)!,
    mean,
    sum,
    histogram: buildHistogram(numbers),
  }
}

function formatNum(value: number): string {
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(4)).toString()
}

export function renderStats(result: StatsResult, stream: { isTTY?: boolean } = process.stdout): string {
  const rows: [string, string][] = [
    ['count', result.skipped > 0 ? `${result.count} (${result.skipped} skipped)` : String(result.count)],
    ['min', formatNum(result.min)],
    ['p50', formatNum(result.p50)],
    ['p95', formatNum(result.p95)],
    ['p99', formatNum(result.p99)],
    ['max', formatNum(result.max)],
    ['mean', formatNum(result.mean)],
    ['sum', formatNum(result.sum)],
  ]

  if (result.histogram.length > 0)
    rows.push(['dist', sparkline(result.histogram, { stream })])

  return keyValue(rows, { stream })
}
