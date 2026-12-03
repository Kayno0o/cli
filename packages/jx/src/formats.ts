import { extname } from 'node:path'
import { isTemporal } from '@kaynooo/cli-kit'
import { parseAllDocuments } from 'yaml'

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

// A table of keys, as opposed to an array, a Date or a TOML date, which are scalars here.
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false

  const proto = Object.getPrototypeOf(value)

  return proto === Object.prototype || proto === null
}

export function isDateValue(value: unknown): boolean {
  return value instanceof Date || isTemporal(value)
}

// The text of a date, which tells two of them apart whatever their class.
export function dateKey(value: unknown): string {
  return value instanceof Date ? value.toISOString() : `${Object.prototype.toString.call(value)}${String(value)}`
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER)
const LONG_DIGITS = /\d{16}/
const INTEGER_SOURCE = /^-?\d+$/

function SOURCE_REVIVER(_key: string, value: unknown, context?: { source?: string }): unknown {
  return typeof value === 'number' && context?.source !== undefined && INTEGER_SOURCE.test(context.source) && !Number.isSafeInteger(value) ? BigInt(context.source) : value
}

// JSON.parse, with an integer a double cannot hold read as a bigint instead of rounded.
export function parseStrictJson(text: string): unknown {
  return LONG_DIGITS.test(text) ? JSON.parse(text, SOURCE_REVIVER as Parameters<typeof JSON.parse>[1]) : JSON.parse(text)
}

// Blanks out `//` and `/* */` comments and the commas before a closing bracket, which is all JSONC adds to JSON.
function stripJsonc(text: string): string {
  const parts: string[] = []
  let from = 0
  let i = 0

  while (i < text.length) {
    const ch = text[i]

    if (ch === '"') {
      i++

      while (i < text.length && text[i] !== '"')
        i += text[i] === '\\' ? 2 : 1

      i++
    }
    else if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const line = text[i + 1] === '/'
      const end = line ? text.indexOf('\n', i) : text.indexOf('*/', i + 2)

      if (end === -1 && !line)
        throw new Error('unterminated comment')

      let stop = text.length

      if (end !== -1)
        stop = line ? end : end + 2

      parts.push(text.slice(from, i), ' '.repeat(stop - i))
      from = stop
      i = stop
    }
    else if (ch === ',') {
      let next = i + 1

      while (next < text.length && ' \t\r\n'.includes(text[next]!))
        next++

      if (text[next] === '}' || text[next] === ']') {
        parts.push(text.slice(from, i), ' ')
        from = i + 1
      }

      i++
    }
    else {
      i++
    }
  }

  parts.push(text.slice(from))

  return parts.join('')
}

// JSON, then JSONC (comments and trailing commas), and nothing after the first value.
export function parseJson(text: string): unknown {
  try {
    return parseStrictJson(text)
  }
  catch (error) {
    try {
      return parseStrictJson(stripJsonc(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text))
    }
    catch {
      throw error
    }
  }
}

function parseYaml(text: string): unknown {
  const docs = parseAllDocuments(text, { intAsBigInt: true })

  for (const doc of docs) {
    if (doc.errors.length > 0)
      throw new Error(doc.errors[0]!.message)
  }

  const values = docs.map(doc => smallInts(doc.toJS() as unknown))

  return values.length === 1 ? values[0] : values
}

// The yaml package reads every integer as a bigint to keep the large ones: the ones a double holds go back to numbers.
function smallInts(value: unknown): unknown {
  if (typeof value === 'bigint')
    return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      value[i] = smallInts(value[i])
  }
  else if (isPlainObject(value)) {
    for (const key of Object.keys(value))
      setOwn(value, key, smallInts(value[key]))
  }

  return value
}

// A plain assignment to `__proto__` would change the prototype instead of adding the key.
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
}

// A copy that shares the scalars it cannot clone, such as a TOML date, and keeps a `__proto__` key as data.
export function cloneData<T>(value: T): T {
  if (Array.isArray(value))
    return (value as unknown[]).map(item => cloneData(item)) as T

  if (!isPlainObject(value))
    return value

  const copy: Record<string, unknown> = {}

  for (const key of Object.keys(value))
    setOwn(copy, key, cloneData(value[key]))

  return copy as T
}

function parseJsonl(text: string): unknown[] {
  const lines = text.split(LINE_SPLIT)
  const records: unknown[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()

    if (line === '')
      continue

    try {
      records.push(parseStrictJson(line))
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
    return parseJson(text)

  return format === 'yaml' ? parseYaml(text) : Bun.TOML.parse(text)
}

// Parses stdin when no --format was given: defaults to JSON/JSONC, falling back to JSONL when multi-line JSON records are piped.
export function parseAutoStdin(text: string): { format: Format, data: unknown } {
  const trimmed = text.trim()

  if (trimmed === '')
    throw new Error('empty input')

  try {
    return { format: 'json', data: parseStrictJson(text) }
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
      return { format: 'jsonc', data: parseJson(text) }
    }
    catch {
      throw jsonError
    }
  }
}
