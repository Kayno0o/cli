import type { Row } from './run'
import { jsonText, table, warn } from '@kaynooo/cli-kit'
import { maskRows } from './mask'

export interface Shown {
  columns: string[]
  rows: Row[]
  total: number
  omitted: number
  // False when the rows came through a cursor that stopped at the cap, so total and omitted only count what was fetched.
  exact: boolean
  truncated: boolean
  masked: string[]
}

const CELL_WIDTH = 80

export function cell(value: unknown): string {
  if (value === null || value === undefined)
    return 'NULL'

  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? 'invalid date' : value.toISOString()

  if (value instanceof Uint8Array)
    return `<${value.byteLength} bytes>`

  return typeof value === 'object' ? JSON.stringify(value, jsonValue) : String(value)
}

// JSON.stringify cannot do bigint, and bytes are never worth dumping.
export function jsonValue(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint')
    return value.toString()

  return value instanceof Uint8Array ? `<${value.byteLength} bytes>` : value
}

// Caps the rows and masks sensitive columns, keeping how many were left out.
export function shape(rows: Row[], limit: number, raw: boolean, exact = true, unmask?: ReadonlySet<string>): Shown {
  const capped = Number.isFinite(limit) ? rows.slice(0, limit) : rows
  const { rows: masked, masked: columns } = maskRows(capped, raw, unmask)

  return { columns: Object.keys(rows[0] ?? {}), rows: masked, total: rows.length, omitted: Number.isFinite(limit) ? Math.max(0, rows.length - limit) : 0, exact, truncated: Number.isFinite(limit) && rows.length > limit, masked: columns }
}

export type Format = 'tsv' | 'csv' | 'jsonl' | 'json' | 'vertical'

export interface RenderOptions {
  // Suffix appended to the masked-columns note (defaults to ' (--raw shows them)').
  maskHint?: string
}

const TSV_ESCAPES: Record<string, string> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' }
const TSV_SPECIALS = /[\\\t\n\r]/g
const CSV_SPECIALS = /["\r\n,]/

const tsvCell = (value: unknown) => cell(value).replace(TSV_SPECIALS, char => TSV_ESCAPES[char] ?? char)

// RFC 4180: a cell holding a comma, a quote or a line break is quoted, its quotes doubled.
function csvCell(value: unknown): string {
  const text = cell(value)

  return CSV_SPECIALS.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

// One `column | value` block per row, as psql's \x does, names padded to the widest.
function vertical(shown: Shown): string {
  const width = Math.max(...shown.columns.map(column => column.length))

  return shown.rows.map((row, index) => [`-[ RECORD ${index + 1} ]`, ...shown.columns.map(column => `${column.padEnd(width)} | ${cell(row[column])}`)].join('\n')).join('\n')
}

function notes(shown: Shown, maskHint = ' (--raw shows them)'): string[] {
  const lines: string[] = []

  if (shown.truncated && !shown.exact)
    lines.push('... more rows not shown (-n raises the cap)')
  else if (shown.truncated)
    lines.push(`... ${shown.omitted} more ${shown.omitted === 1 ? 'row' : 'rows'} not shown (${shown.total} in all, -n raises the cap)`)

  if (shown.masked.length > 0)
    lines.push(`masked: ${shown.masked.join(', ')}${maskHint}`)

  return lines
}

function warnNotes(shown: Shown, maskHint?: string): void {
  for (const note of notes(shown, maskHint))
    warn(note)
}

// tsv and csv are data for another tool, so their cells are whole and the notes go to stderr.
function delimited(shown: Shown, format: 'tsv' | 'csv', maskHint?: string): string {
  const [separator, escape] = format === 'tsv' ? ['\t', tsvCell] as const : [',', csvCell] as const

  warnNotes(shown, maskHint)

  return [shown.columns, ...shown.rows.map(row => shown.columns.map(column => row[column]))].map(line => line.map(escape).join(separator)).join('\n')
}

export function render(shown: Shown, json: boolean, format?: Format, options: RenderOptions = {}): string {
  if (json)
    return jsonText({ columns: shown.columns, rows: shown.rows, ...(shown.exact ? { total: shown.total, omitted: shown.omitted } : {}), truncated: shown.truncated, masked: shown.masked }, jsonValue)

  if (format === 'json') {
    warnNotes(shown, options.maskHint)

    return jsonText(shown.rows, jsonValue)
  }

  if (shown.total === 0)
    return format === 'tsv' || format === 'csv' || format === 'jsonl' ? '' : 'no rows'

  if (format === 'jsonl') {
    warnNotes(shown, options.maskHint)

    return shown.rows.map(row => JSON.stringify(row, jsonValue)).join('\n')
  }

  if (format === 'tsv' || format === 'csv')
    return delimited(shown, format, options.maskHint)

  if (format === 'vertical')
    return [vertical(shown), ...notes(shown, options.maskHint)].join('\n')

  return [table([
    shown.columns,
    ...shown.rows.map(row => shown.columns.map(column => cell(row[column]))),
  ], { cellWidth: CELL_WIDTH }), ...notes(shown, options.maskHint)].join('\n')
}
