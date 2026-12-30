const BARE_KEY = /^[\w-]+$/

// Bun reads TOML dates and times as Temporal objects, which no JSON, YAML or clone code knows.
export function isTemporal(value: unknown): value is object {
  return typeof value === 'object' && value !== null && Object.prototype.toString.call(value).startsWith('[object Temporal.')
}

function isTable(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false

  const proto = Object.getPrototypeOf(value)

  return proto === Object.prototype || proto === null
}

function tomlKey(key: string): string {
  return BARE_KEY.test(key) ? key : JSON.stringify(key)
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string')
    return JSON.stringify(value)

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return String(value)

  if (value instanceof Date)
    return value.toISOString()

  if (isTemporal(value))
    return String(value)

  if (Array.isArray(value))
    return `[${value.map(item => tomlValue(item)).join(', ')}]`

  if (isTable(value)) {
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

    if (isTable(value))
      tables.push([key, value])
    else if (Array.isArray(value) && value.length > 0 && value.every(isTable))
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
  if (!isTable(value))
    throw new Error('TOML requires an object at the root')

  // Bun.TOML.stringify handles Date/Temporal and standard values natively; fall back only for bigint or skipped null properties.
  try {
    return Bun.TOML.stringify(value).trimEnd()
  }
  catch {
    const lines: string[] = []

    emitTomlTable(value, [], lines)

    return lines.join('\n')
  }
}
