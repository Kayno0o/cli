import { extname } from 'node:path'

export const FORMATS = ['json', 'jsonc', 'yaml', 'toml', 'jsonl', 'csv'] as const
export type Format = (typeof FORMATS)[number]

export const EDITABLE_FORMATS = ['json', 'jsonc', 'yaml', 'toml'] as const
export type EditableFormat = (typeof EDITABLE_FORMATS)[number]

const FORMAT_ALIASES: Record<string, Format> = {
  json: 'json',
  jsonc: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  jsonl: 'jsonl',
  ndjson: 'jsonl',
  csv: 'csv',
}

const BARE_TOML_KEY = /^[\w-]+$/
const SAFE_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i
const LINE_SPLIT = /\r?\n/

export function normalizeFormat(raw: string): Format | undefined {
  return FORMAT_ALIASES[raw.toLowerCase()]
}

export function isEditableFormat(format: Format): format is EditableFormat {
  return (EDITABLE_FORMATS as readonly string[]).includes(format)
}

export function detectFormatFromPath(filePath: string | undefined): Format | undefined {
  if (filePath === undefined || filePath === '-')
    return undefined

  const ext = extname(filePath).slice(1).toLowerCase()

  return ext === '' ? undefined : FORMAT_ALIASES[ext]
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function parseJsonl(text: string): unknown[] {
  const lines = text.split(LINE_SPLIT)
  const records: unknown[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()

    if (line === '')
      continue

    try {
      records.push(JSON.parse(line))
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)

      throw new Error(`invalid JSONL on line ${i + 1}: ${reason}`)
    }
  }

  return records
}

interface CsvCell {
  raw: string
  quoted: boolean
}

function parseCsvRows(text: string): CsvCell[][] {
  const rows: CsvCell[][] = []
  let row: CsvCell[] = []
  let field = ''
  let quoted = false
  let inQuotes = false
  let atStart = true

  // Strip UTF-8 BOM if present.
  const start = text.startsWith('\uFEFF') ? 1 : 0

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        }
        else {
          inQuotes = false
        }
      }
      else {
        field += ch
      }

      continue
    }

    if (atStart && ch === '"') {
      inQuotes = true
      quoted = true
      atStart = false

      continue
    }

    if (ch === ',') {
      row.push({ raw: field, quoted })
      field = ''
      quoted = false
      atStart = true

      continue
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n')
        i++

      row.push({ raw: field, quoted })
      rows.push(row)
      row = []
      field = ''
      quoted = false
      atStart = true

      continue
    }

    field += ch
    atStart = false
  }

  if (inQuotes)
    throw new Error('unterminated quoted field in CSV')

  if (!atStart || row.length > 0) {
    row.push({ raw: field, quoted })
    rows.push(row)
  }

  return rows
}

function coerceCsvCell({ raw, quoted }: CsvCell): unknown {
  if (quoted)
    return raw

  if (raw === '')
    return null

  if (raw === 'true')
    return true

  if (raw === 'false')
    return false

  if (SAFE_NUMBER.test(raw)) {
    const num = Number(raw)

    if (Number.isFinite(num)) {
      const isInt = !raw.includes('.') && !raw.includes('e') && !raw.includes('E')

      if (!isInt || Number.isSafeInteger(num))
        return num
    }
  }

  return raw
}

export function parseCsv(text: string): Record<string, unknown>[] {
  const rows = parseCsvRows(text)

  if (rows.length === 0)
    return []

  const header = rows[0]!.map(cell => cell.raw.trim())
  const records: Record<string, unknown>[] = []

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!

    // Skip trailing blank lines.
    if (cells.length === 1 && !cells[0]!.quoted && cells[0]!.raw.trim() === '')
      continue

    const record: Record<string, unknown> = {}

    for (let c = 0; c < header.length; c++) {
      const heading = header[c]
      const key = heading !== undefined && heading !== '' ? heading : `col_${c + 1}`
      const cell = cells[c]

      record[key] = cell === undefined ? null : coerceCsvCell(cell)
    }

    records.push(record)
  }

  return records
}

export function parseData(format: Format, text: string): unknown {
  if (format === 'jsonl')
    return parseJsonl(text)

  if (format === 'csv')
    return parseCsv(text)

  if (text.trim() === '')
    throw new Error(`empty ${format} input`)

  if (format === 'json' || format === 'jsonc')
    return Bun.JSONC.parse(text)

  return format === 'yaml' ? Bun.YAML.parse(text) : Bun.TOML.parse(text)
}

// Parses stdin when no --format was given: defaults to JSON/JSONC, falling back to JSONL when multi-line JSON records are piped.
export function parseAutoStdin(text: string): { format: Format, data: unknown } {
  const trimmed = text.trim()

  if (trimmed === '')
    throw new Error('empty input')

  try {
    return { format: 'json', data: JSON.parse(text) }
  }
  catch (jsonError) {
    const lines = trimmed.split(LINE_SPLIT).filter(line => line.trim() !== '')

    if (lines.length > 1) {
      try {
        return { format: 'jsonl', data: parseJsonl(text) }
      }
      catch {}
    }

    try {
      return { format: 'jsonc', data: Bun.JSONC.parse(text) }
    }
    catch {
      throw jsonError
    }
  }
}

function tomlKey(key: string): string {
  return BARE_TOML_KEY.test(key) ? key : JSON.stringify(key)
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string')
    return JSON.stringify(value)

  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value)

  if (value instanceof Date)
    return value.toISOString()

  if (Array.isArray(value))
    return `[${value.map(item => tomlValue(item)).join(', ')}]`

  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null)
      .map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`)

    return `{ ${entries.join(', ')} }`
  }

  throw new Error(`TOML cannot represent ${value === null ? 'null' : typeof value}`)
}

function emitTomlTable(obj: Record<string, unknown>, prefix: string[], lines: string[], emitHeader = true): void {
  const scalars: [string, unknown][] = []
  const tables: [string, Record<string, unknown>][] = []
  const tableArrays: [string, Record<string, unknown>[]][] = []

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null)
      continue

    if (isPlainObject(value))
      tables.push([key, value])
    else if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject))
      tableArrays.push([key, value])
    else
      scalars.push([key, value])
  }

  if (emitHeader && prefix.length > 0 && (scalars.length > 0 || (tables.length === 0 && tableArrays.length === 0))) {
    if (lines.length > 0)
      lines.push('')

    lines.push(`[${prefix.map(tomlKey).join('.')}]`)
  }

  for (const [key, value] of scalars)
    lines.push(`${tomlKey(key)} = ${tomlValue(value)}`)

  for (const [key, table] of tables)
    emitTomlTable(table, [...prefix, key], lines)

  for (const [key, items] of tableArrays) {
    const itemPrefix = [...prefix, key]
    const header = itemPrefix.map(tomlKey).join('.')

    for (const item of items) {
      if (lines.length > 0)
        lines.push('')

      lines.push(`[[${header}]]`)
      emitTomlTable(item, itemPrefix, lines, false)
    }
  }
}

export function stringifyToml(value: unknown): string {
  if (!isPlainObject(value))
    throw new Error('TOML requires an object at the root')

  const lines: string[] = []

  emitTomlTable(value, [], lines)

  return lines.join('\n')
}

export function stringifyData(format: EditableFormat, value: unknown, compact = false): string {
  if (format === 'json' || format === 'jsonc')
    return JSON.stringify(value, null, compact ? undefined : 2)

  return format === 'yaml' ? Bun.YAML.stringify(value, null, 2).trimEnd() : stringifyToml(value)
}
