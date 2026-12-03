import type { SchemaTable } from './inspect'
import { fail, jsonOption, jsonText, parse, warn } from '@kaynooo/cli-kit'
import { connectionOptions, EXITS, HOSTS_NOTE, statementTimeout } from '../args'
import { jsonValue } from '../output'
import { connectionUrl, isSqliteTarget } from '../run'
import { readSchema } from './inspect'

const COMMA = /\s*,\s*/
const NON_IDENT = /[^\w-]+/g
const EDGE_UNDERSCORES = /^_+|_+$/g
const ARRAY_SUFFIX = /\[\s*\]/g

export interface ErdColumn {
  name: string
  type: string
  nullable: boolean
  primaryKey: boolean
  foreignKey: boolean
}

export interface ErdTable {
  schema: string
  name: string
  entity: string
  kind: string
  columns: ErdColumn[]
}

export interface ErdRelation {
  fromTable: string
  fromColumn: string
  toTable: string
  toColumn: string
  cardinality: '1:1' | '1:N'
}

export interface ErdResult {
  mermaid: string
  tables: ErdTable[]
  relations: ErdRelation[]
  missingTables?: string[]
}

export function parseTableFilter(raw: readonly string[] | undefined): string[] {
  if (raw === undefined || raw.length === 0)
    return []

  const seen = new Set<string>()
  const names: string[] = []

  for (const item of raw) {
    for (const part of item.split(COMMA)) {
      const trimmed = part.trim()

      if (trimmed === '')
        continue

      const key = trimmed.toLowerCase()

      if (!seen.has(key)) {
        seen.add(key)
        names.push(trimmed)
      }
    }
  }

  return names
}

// Mermaid erDiagram entity and attribute identifiers must not contain spaces, dots or quotes.
export function sanitizeMermaidId(name: string): string {
  const cleaned = name.trim().replace(NON_IDENT, '_').replace(EDGE_UNDERSCORES, '')

  return cleaned === '' ? 'unnamed' : cleaned
}

// Mermaid erDiagram attribute types must be a single token without spaces or commas.
export function sanitizeMermaidType(type: string): string {
  const cleaned = type
    .trim()
    .replace(ARRAY_SUFFIX, '_array')
    .replace(NON_IDENT, '_')
    .replace(EDGE_UNDERSCORES, '')

  return cleaned === '' ? 'any' : cleaned
}

function tableKey(schema: string, name: string): string {
  return `${schema.toLowerCase()}.${name.toLowerCase()}`
}

function displayTableName(schema: string, name: string, showSchema: boolean): string {
  return showSchema && schema !== '' ? `${schema}.${name}` : name
}

function resolveReferencedTable(
  sourceSchema: string,
  referencesTable: string,
  byQualified: ReadonlyMap<string, { schema: string, name: string, entity: string }>,
  byName: ReadonlyMap<string, { schema: string, name: string, entity: string }>,
): { schema: string, name: string, entity: string } | undefined {
  const lower = referencesTable.toLowerCase()

  if (lower.includes('.'))
    return byQualified.get(lower)

  return byQualified.get(`${sourceSchema.toLowerCase()}.${lower}`) ?? byName.get(lower)
}

export function buildErd(schemaTables: readonly SchemaTable[], selectedTables: readonly string[] = []): ErdResult {
  let filtered = [...schemaTables]
  const missingTables: string[] = []

  if (selectedTables.length > 0) {
    const wanted = new Set(selectedTables.map(name => name.toLowerCase()))

    filtered = schemaTables.filter(entry => wanted.has(entry.name.toLowerCase()) || wanted.has(tableKey(entry.schema, entry.name)))

    const matched = new Set<string>()

    for (const entry of filtered) {
      matched.add(entry.name.toLowerCase())
      matched.add(tableKey(entry.schema, entry.name))
    }

    for (const requested of selectedTables) {
      if (!matched.has(requested.toLowerCase()))
        missingTables.push(requested)
    }
  }

  const showSchema = new Set(filtered.map(t => t.schema)).size > 1
  const byQualified = new Map<string, { schema: string, name: string, entity: string }>()
  const byName = new Map<string, { schema: string, name: string, entity: string }>()

  const tables: ErdTable[] = filtered.map((entry) => {
    const entity = sanitizeMermaidId(showSchema && entry.schema !== '' ? `${entry.schema}_${entry.name}` : entry.name)
    const fkCols = new Set(entry.foreignKeys.map(fk => fk.column.toLowerCase()))
    const record = { schema: entry.schema, name: entry.name, entity }

    byQualified.set(tableKey(entry.schema, entry.name), record)

    if (!byName.has(entry.name.toLowerCase()))
      byName.set(entry.name.toLowerCase(), record)

    return {
      schema: entry.schema,
      name: entry.name,
      entity,
      kind: entry.kind,
      columns: entry.columns.map(col => ({
        name: col.name,
        type: col.type,
        nullable: col.nullable,
        primaryKey: col.primaryKey,
        foreignKey: fkCols.has(col.name.toLowerCase()),
      })),
    }
  })

  const relations: ErdRelation[] = []
  const relationLines: string[] = []
  const seenRelations = new Set<string>()

  for (const entry of filtered) {
    const source = byQualified.get(tableKey(entry.schema, entry.name))

    if (source === undefined)
      continue

    const pkColumns = entry.columns.filter(col => col.primaryKey)

    for (const fk of entry.foreignKeys) {
      const target = resolveReferencedTable(entry.schema, fk.referencesTable, byQualified, byName)

      if (target === undefined)
        continue

      const dedupeKey = `${source.schema}.${source.name}|${fk.column.toLowerCase()}|${target.schema}.${target.name}|${fk.referencedColumn.toLowerCase()}`

      if (seenRelations.has(dedupeKey))
        continue

      seenRelations.add(dedupeKey)

      const isOneToOne = pkColumns.length === 1 && pkColumns[0]?.name.toLowerCase() === fk.column.toLowerCase()
      const cardinality: '1:1' | '1:N' = isOneToOne ? '1:1' : '1:N'
      const symbol = isOneToOne ? '||--o|' : '||--o{'
      const label = fk.referencedColumn !== '' ? `${fk.column} -> ${fk.referencedColumn}` : fk.column

      relations.push({
        fromTable: displayTableName(source.schema, source.name, showSchema),
        fromColumn: fk.column,
        toTable: displayTableName(target.schema, target.name, showSchema),
        toColumn: fk.referencedColumn,
        cardinality,
      })
      relationLines.push(`  ${target.entity} ${symbol} ${source.entity} : "${label.replaceAll('"', '\'')}"`)
    }
  }

  const lines: string[] = ['erDiagram']

  for (const table of tables) {
    lines.push(`  ${table.entity} {`)

    for (const col of table.columns) {
      const tags: string[] = []

      if (col.primaryKey)
        tags.push('PK')

      if (col.foreignKey)
        tags.push('FK')

      const suffix = tags.length === 0 ? '' : ` ${tags.join(',')}`

      lines.push(`    ${sanitizeMermaidType(col.type)} ${sanitizeMermaidId(col.name)}${suffix}`)
    }

    lines.push('  }')
  }

  for (const line of relationLines)
    lines.push(line)

  const result: ErdResult = {
    mermaid: lines.join('\n'),
    tables,
    relations,
  }

  if (missingTables.length > 0)
    result.missingTables = missingTables

  return result
}

const erdOptions = {
  ...connectionOptions,
  tables: { type: 'string', short: 't', multiple: true, description: 'include only these tables (comma-separated or repeated; accepts name or schema.name)' },
  json: jsonOption('{mermaid, tables, relations}'),
} as const

export async function erd(args: string[]): Promise<number> {
  const usage = `db erd [sqlite-file] [--tables <list>] [--json]

Emits a Mermaid erDiagram (tables, columns with PK/FK/type annotations, and foreign key relationships) from the database schema.

${HOSTS_NOTE}`

  const { values, positionals } = parse(args, usage, erdOptions, { exits: EXITS })
  let file = values.file
  let rest = positionals

  if (file === undefined && rest.length >= 1 && isSqliteTarget(rest[0] ?? '')) {
    file = rest[0]
    rest = rest.slice(1)
  }

  if (rest.length > 0)
    fail('db erd takes no table positional arguments; use --tables <list> to filter')

  const url = await connectionUrl({ ...values, file })
  const schemaTables = await readSchema(url, statementTimeout(values))
  const selected = parseTableFilter(values.tables)
  const result = buildErd(schemaTables, selected)

  if (result.missingTables !== undefined && result.missingTables.length > 0)
    warn(`tables not found in schema: ${result.missingTables.join(', ')}`)

  if (values.json === true) {
    console.log(jsonText({ mermaid: result.mermaid, tables: result.tables, relations: result.relations }, jsonValue))

    return 0
  }

  console.log(result.mermaid)

  return 0
}
