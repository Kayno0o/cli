import type { Dialect } from '../guard'
import type { Connect, Row, Tx } from '../run'
import process from 'node:process'
import { fail, jsonOption, jsonText, paint, parse, warn } from '@kaynooo/cli-kit'
import { catalogOptions, connectionOptions, EXITS, HOSTS_NOTE, rowLimit, statementTimeout } from '../args'
import { jsonValue, render, shape } from '../output'
import { connectionUrl, isSqliteTarget, withReadSession } from '../run'

const MYSQL_SYSTEM = '\'mysql\', \'information_schema\', \'performance_schema\', \'sys\''

const quoteSqlite = (name: string) => `"${name.replaceAll('"', '""')}"`
const normalize = (name: string) => name.toLowerCase()
const toBool = (value: unknown) => value === true || Number(value) === 1

export interface IndexInfo {
  schema: string
  table: string
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
  partial?: boolean
  size?: string
  sizeBytes?: number
  scans?: number
}

export interface ForeignKeyInfo {
  schema: string
  table: string
  name: string
  columns: string[]
  referencesSchema?: string
  referencesTable: string
  referencedColumns: string[]
}

export interface IndexAudit {
  indexes: IndexInfo[]
  unused: IndexInfo[]
  missingFkIndexes: ForeignKeyInfo[]
}

export interface IndexScope {
  schema?: string | undefined
  table?: string | undefined
}

const PG_INDEXES = `
select
  n.nspname as schema,
  t.relname as table_name,
  i.relname as index_name,
  ix.indisunique as is_unique,
  ix.indisprimary as is_primary,
  ix.indpred is not null as is_partial,
  pg_size_pretty(pg_relation_size(ix.indexrelid)) as size,
  pg_relation_size(ix.indexrelid)::bigint as size_bytes,
  s.idx_scan::bigint as idx_scan,
  coalesce((
    select json_agg(coalesce(a.attname, '<expr>') order by k.ord)::text
    from unnest(ix.indkey::int2[]) with ordinality as k(attnum, ord)
    left join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum and k.attnum > 0
    where k.ord <= ix.indnkeyatts
  ), '[]') as columns
from pg_index ix
join pg_class t on t.oid = ix.indrelid
join pg_class i on i.oid = ix.indexrelid
join pg_namespace n on n.oid = t.relnamespace
left join pg_stat_user_indexes s on s.indexrelid = ix.indexrelid
where t.relkind in ('r', 'p', 'm')
  and n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg_toast%'
  and ($1::text is null or t.relname = $1)
  and ($2::text is null or n.nspname = $2)
order by n.nspname, t.relname, i.relname`

const PG_FOREIGN_KEYS = `
select
  n.nspname as schema,
  t.relname as table_name,
  c.conname as constraint_name,
  rn.nspname as ref_schema,
  rt.relname as ref_table,
  coalesce((
    select json_agg(a.attname order by k.ord)::text
    from unnest(c.conkey) with ordinality as k(attnum, ord)
    join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
  ), '[]') as columns,
  coalesce((
    select json_agg(ra.attname order by k.ord)::text
    from unnest(c.confkey) with ordinality as k(attnum, ord)
    join pg_attribute ra on ra.attrelid = rt.oid and ra.attnum = k.attnum
  ), '[]') as ref_columns
from pg_constraint c
join pg_class t on t.oid = c.conrelid
join pg_namespace n on n.oid = t.relnamespace
join pg_class rt on rt.oid = c.confrelid
join pg_namespace rn on rn.oid = rt.relnamespace
where c.contype = 'f'
  and n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg_toast%'
  and ($1::text is null or t.relname = $1)
  and ($2::text is null or n.nspname = $2)
order by n.nspname, t.relname, c.conname`

export function parseColumnList(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(item => String(item ?? '')).filter(Boolean)

  if (typeof raw !== 'string' || raw.trim() === '')
    return []

  const trimmed = raw.trim()

  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)

      if (Array.isArray(parsed))
        return parsed.map(item => String(item ?? '')).filter(Boolean)
    }
    catch {
      // Fall through to comma-splitting.
    }
  }

  return trimmed.split(',').map(part => part.trim()).filter(Boolean)
}

export function assemblePostgresIndexes(rows: readonly Row[]): IndexInfo[] {
  return rows.map((row) => {
    const entry: IndexInfo = {
      schema: String(row.schema ?? ''),
      table: String(row.table_name ?? ''),
      name: String(row.index_name ?? ''),
      columns: parseColumnList(row.columns),
      unique: toBool(row.is_unique),
      primary: toBool(row.is_primary),
    }

    if (toBool(row.is_partial))
      entry.partial = true

    if (row.size !== null && row.size !== undefined)
      entry.size = String(row.size)

    if (row.size_bytes !== null && row.size_bytes !== undefined)
      entry.sizeBytes = Number(row.size_bytes)

    if (row.idx_scan !== null && row.idx_scan !== undefined)
      entry.scans = Number(row.idx_scan)

    return entry
  })
}

export function assemblePostgresForeignKeys(rows: readonly Row[]): ForeignKeyInfo[] {
  return rows.map((row) => {
    const entry: ForeignKeyInfo = {
      schema: String(row.schema ?? ''),
      table: String(row.table_name ?? ''),
      name: String(row.constraint_name ?? ''),
      columns: parseColumnList(row.columns),
      referencesTable: String(row.ref_table ?? ''),
      referencedColumns: parseColumnList(row.ref_columns),
    }

    if (row.ref_schema !== null && row.ref_schema !== undefined)
      entry.referencesSchema = String(row.ref_schema)

    return entry
  })
}

export function assembleMysqlIndexes(rows: readonly Row[]): IndexInfo[] {
  const byKey = new Map<string, IndexInfo>()

  for (const row of rows) {
    const schema = String(row.schema ?? '')
    const table = String(row.table_name ?? '')
    const name = String(row.index_name ?? '')
    const key = `${schema}\0${table}\0${name}`
    let entry = byKey.get(key)

    if (entry === undefined) {
      entry = {
        schema,
        table,
        name,
        columns: [],
        unique: toBool(row.is_unique),
        primary: toBool(row.is_primary),
      }
      byKey.set(key, entry)
    }

    entry.columns.push(row.column_name === null || row.column_name === undefined ? '<expr>' : String(row.column_name))
  }

  return [...byKey.values()]
}

export function assembleMysqlForeignKeys(rows: readonly Row[]): ForeignKeyInfo[] {
  const byKey = new Map<string, ForeignKeyInfo>()

  for (const row of rows) {
    const schema = String(row.schema ?? '')
    const table = String(row.table_name ?? '')
    const name = String(row.constraint_name ?? '')
    const key = `${schema}\0${table}\0${name}`
    let entry = byKey.get(key)

    if (entry === undefined) {
      entry = {
        schema,
        table,
        name,
        columns: [],
        referencesTable: String(row.ref_table ?? ''),
        referencedColumns: [],
      }

      if (row.ref_schema !== null && row.ref_schema !== undefined)
        entry.referencesSchema = String(row.ref_schema)

      byKey.set(key, entry)
    }

    const col = String(row.column_name ?? '')
    const refCol = String(row.ref_column ?? '')

    if (col !== '')
      entry.columns.push(col)

    if (refCol !== '')
      entry.referencedColumns.push(refCol)
  }

  return [...byKey.values()]
}

// Unused indexes: Postgres indexes with 0 scans that do not enforce a primary or unique constraint.
export function findUnusedIndexes(indexes: readonly IndexInfo[]): IndexInfo[] {
  return indexes.filter(index => index.scans === 0 && !index.primary && !index.unique)
}

// A non-partial index on the same table covers a foreign key when the FK's columns are its leading prefix.
export function indexCoversForeignKey(index: IndexInfo, fk: ForeignKeyInfo): boolean {
  if (index.partial === true || fk.columns.length === 0 || index.columns.length < fk.columns.length)
    return false

  if (normalize(index.schema) !== normalize(fk.schema) || normalize(index.table) !== normalize(fk.table))
    return false

  return fk.columns.every((col, pos) => normalize(index.columns[pos] ?? '') === normalize(col))
}

// Foreign keys that have no index on the child table starting with their columns in order.
export function findMissingFkIndexes(indexes: readonly IndexInfo[], foreignKeys: readonly ForeignKeyInfo[]): ForeignKeyInfo[] {
  return foreignKeys.filter(fk => !indexes.some(index => indexCoversForeignKey(index, fk)))
}

export function auditIndexes(indexes: readonly IndexInfo[], foreignKeys: readonly ForeignKeyInfo[]): IndexAudit {
  return {
    indexes: [...indexes],
    unused: findUnusedIndexes(indexes),
    missingFkIndexes: findMissingFkIndexes(indexes, foreignKeys),
  }
}

async function readSqliteIndexes(tx: Tx, scope: IndexScope): Promise<{ indexes: IndexInfo[], foreignKeys: ForeignKeyInfo[] }> {
  if (scope.schema !== undefined && normalize(scope.schema) !== 'main')
    return { indexes: [], foreignKeys: [] }

  const tables = scope.table === undefined
    ? await tx.unsafe(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`)
    : await tx.unsafe(`select name from sqlite_master where type = 'table' and name = ?`, [scope.table])
  const indexes: IndexInfo[] = []
  const foreignKeys: ForeignKeyInfo[] = []

  for (const row of tables) {
    const tableName = String(row.name ?? '')
    const quoted = quoteSqlite(tableName)
    const rawCols = await tx.unsafe(`pragma table_info(${quoted})`)
    const rawIndexes = await tx.unsafe(`pragma index_list(${quoted})`)
    const hasPkIndex = rawIndexes.some(idx => idx.origin === 'pk')

    // SQLite's INTEGER PRIMARY KEY aliases rowid and is omitted from pragma index_list.
    if (!hasPkIndex) {
      const pkCols = rawCols
        .filter(col => Number(col.pk) > 0)
        .toSorted((a, b) => Number(a.pk) - Number(b.pk))
        .map(col => String(col.name ?? ''))
        .filter(Boolean)

      if (pkCols.length > 0) {
        indexes.push({
          schema: 'main',
          table: tableName,
          name: 'PRIMARY',
          columns: pkCols,
          unique: true,
          primary: true,
        })
      }
    }

    for (const idx of rawIndexes) {
      const idxName = String(idx.name ?? '')
      const rawIdxCols = await tx.unsafe(`pragma index_info(${quoteSqlite(idxName)})`)
      const columns = rawIdxCols
        .toSorted((a, b) => Number(a.seqno) - Number(b.seqno))
        .map(col => col.name === null || col.name === undefined ? '<expr>' : String(col.name))
      const entry: IndexInfo = {
        schema: 'main',
        table: tableName,
        name: idxName,
        columns,
        unique: Number(idx.unique) === 1,
        primary: idx.origin === 'pk',
      }

      if (Number(idx.partial) === 1)
        entry.partial = true

      indexes.push(entry)
    }

    const rawFks = await tx.unsafe(`pragma foreign_key_list(${quoted})`)
    const fkGroups = new Map<number, Row[]>()

    for (const fk of rawFks) {
      const id = Number(fk.id ?? 0)
      const list = fkGroups.get(id)

      if (list === undefined)
        fkGroups.set(id, [fk])
      else
        list.push(fk)
    }

    for (const [id, group] of [...fkGroups.entries()].toSorted(([a], [b]) => a - b)) {
      const sorted = group.toSorted((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))

      foreignKeys.push({
        schema: 'main',
        table: tableName,
        name: `fk_${tableName}_${id}`,
        columns: sorted.map(r => String(r.from ?? '')).filter(Boolean),
        referencesTable: String(sorted[0]?.table ?? ''),
        referencedColumns: sorted.map(r => r.to === null || r.to === undefined ? '' : String(r.to)).filter(Boolean),
      })
    }
  }

  return { indexes, foreignKeys }
}

async function readMysqlIndexes(tx: Tx, scope: IndexScope): Promise<{ indexes: IndexInfo[], foreignKeys: ForeignKeyInfo[] }> {
  const filters: string[] = []
  const params: unknown[] = []

  if (scope.schema === undefined) {
    filters.push(`table_schema = coalesce(database(), table_schema) and table_schema not in (${MYSQL_SYSTEM})`)
  }
  else {
    filters.push('table_schema = ?')
    params.push(scope.schema)
  }

  if (scope.table !== undefined) {
    filters.push('table_name = ?')
    params.push(scope.table)
  }

  const where = filters.join(' and ')
  const indexRows = await tx.unsafe(`
    select
      table_schema as \`schema\`,
      table_name,
      index_name,
      non_unique = 0 as is_unique,
      index_name = 'PRIMARY' as is_primary,
      column_name,
      seq_in_index
    from information_schema.statistics
    where ${where}
    order by table_schema, table_name, index_name, seq_in_index`, params)
  const fkRows = await tx.unsafe(`
    select
      table_schema as \`schema\`,
      table_name,
      constraint_name,
      column_name,
      referenced_table_schema as ref_schema,
      referenced_table_name as ref_table,
      referenced_column_name as ref_column,
      ordinal_position
    from information_schema.key_column_usage
    where referenced_table_name is not null and ${where}
    order by table_schema, table_name, constraint_name, ordinal_position`, params)

  return {
    indexes: assembleMysqlIndexes(indexRows),
    foreignKeys: assembleMysqlForeignKeys(fkRows),
  }
}

async function readPostgresIndexes(tx: Tx, scope: IndexScope): Promise<{ indexes: IndexInfo[], foreignKeys: ForeignKeyInfo[] }> {
  const params = [scope.table ?? null, scope.schema ?? null]
  const indexRows = await tx.unsafe(PG_INDEXES, params)
  const fkRows = await tx.unsafe(PG_FOREIGN_KEYS, params)

  return {
    indexes: assemblePostgresIndexes(indexRows),
    foreignKeys: assemblePostgresForeignKeys(fkRows),
  }
}

export async function readIndexes(url: string, scope: IndexScope = {}, timeoutMs?: number, connect?: Connect): Promise<{ dialect: Dialect, indexes: IndexInfo[], foreignKeys: ForeignKeyInfo[] }> {
  return withReadSession(url, async (tx, dialect) => {
    let data: { indexes: IndexInfo[], foreignKeys: ForeignKeyInfo[] }

    if (dialect === 'sqlite')
      data = await readSqliteIndexes(tx, scope)
    else if (dialect === 'postgres')
      data = await readPostgresIndexes(tx, scope)
    else
      data = await readMysqlIndexes(tx, scope)

    return { dialect, ...data }
  }, connect, timeoutMs)
}

function parseTarget(target: string | undefined): IndexScope {
  if (target === undefined)
    return {}

  const [first, second] = target.split('.')

  return second === undefined ? { table: target } : { schema: first, table: second }
}

function formatTableName(schema: string, table: string, showSchema: boolean): string {
  return showSchema && schema !== '' ? `${schema}.${table}` : table
}

function indexDisplayRows(list: readonly IndexInfo[], showSchema: boolean, hasStats: boolean): Row[] {
  const hasPartial = list.some(idx => idx.partial === true)

  return list.map((idx) => {
    const row: Row = {
      table: formatTableName(idx.schema, idx.table, showSchema),
      index: idx.name,
      columns: idx.columns.join(', '),
      unique: idx.unique,
      primary: idx.primary,
    }

    if (hasPartial)
      row.partial = idx.partial === true

    if (hasStats) {
      row.size = idx.size ?? null
      row.scans = idx.scans ?? null
    }

    return row
  })
}

function unusedDisplayRows(list: readonly IndexInfo[], showSchema: boolean): Row[] {
  return list.map(idx => ({
    table: formatTableName(idx.schema, idx.table, showSchema),
    index: idx.name,
    columns: idx.columns.join(', '),
    size: idx.size ?? null,
    scans: idx.scans ?? 0,
  }))
}

function missingFkDisplayRows(list: readonly ForeignKeyInfo[], showSchema: boolean): Row[] {
  return list.map(fk => ({
    table: formatTableName(fk.schema, fk.table, showSchema),
    constraint: fk.name,
    columns: fk.columns.join(', '),
    references: `${fk.referencesTable}${fk.referencedColumns.length > 0 ? `(${fk.referencedColumns.join(', ')})` : ''}`,
  }))
}

const options = {
  ...connectionOptions,
  ...catalogOptions,
  'json': jsonOption('{indexes, unused, missingFkIndexes}'),
  'unused': { type: 'boolean', description: 'show only unused indexes (Postgres: 0 scans, non-primary, non-unique)' },
  'missing-fk': { type: 'boolean', description: 'show only foreign keys without a matching leading index' },
} as const

export async function indexes(args: string[]): Promise<number> {
  const usage = `db indexes [sqlite-file] [table] [--unused] [--missing-fk]\n\nLists indexes across Postgres, MySQL/MariaDB and SQLite (optionally scoped to one table or \`schema.table\`), with size and scan counts on Postgres. Flags unused indexes (Postgres: 0 scans, non-primary, non-unique) and foreign keys missing a leading index.\n\n${HOSTS_NOTE}`
  const { values, positionals } = parse(args, usage, options, { exits: EXITS })
  let file = values.file
  let rest = positionals

  // Support `db indexes ./app.db` and `db indexes ./app.db orders` shorthand.
  if (file === undefined && rest.length >= 1 && isSqliteTarget(rest[0] ?? '')) {
    file = rest[0]
    rest = rest.slice(1)
  }

  const [target, ...extra] = rest

  if (extra.length > 0)
    fail('db indexes takes at most one table name')

  const scope = parseTarget(target)
  const limit = rowLimit(values)
  const url = await connectionUrl({ ...values, file })
  const { dialect, indexes: allIndexes, foreignKeys } = await readIndexes(url, scope, statementTimeout(values))
  const audit = auditIndexes(allIndexes, foreignKeys)
  const onlyUnused = values.unused === true
  const onlyMissingFk = values['missing-fk'] === true
  const filtered = onlyUnused || onlyMissingFk

  if (values.json === true) {
    const jsonLimit = values.rows === undefined ? Number.POSITIVE_INFINITY : limit
    const cap = <T>(items: T[]): T[] => Number.isFinite(jsonLimit) ? items.slice(0, jsonLimit) : items
    let shownIndexes: IndexInfo[] = []

    if (!filtered)
      shownIndexes = cap(audit.indexes)
    else if (onlyUnused)
      shownIndexes = cap(audit.unused)

    const payload: IndexAudit = {
      indexes: shownIndexes,
      unused: !filtered || onlyUnused ? cap(audit.unused) : [],
      missingFkIndexes: !filtered || onlyMissingFk ? cap(audit.missingFkIndexes) : [],
    }

    console.log(jsonText(payload, jsonValue))

    return 0
  }

  const showSchema = new Set([...audit.indexes.map(i => i.schema), ...audit.missingFkIndexes.map(fk => fk.schema)]).size > 1
  const hasStats = dialect === 'postgres' || audit.indexes.some(i => i.size !== undefined || i.scans !== undefined)
  const delimited = values.format === 'tsv' || values.format === 'csv' || values.format === 'jsonl' || values.format === 'json'
  const colors = paint(process.stdout)

  if (onlyUnused && !onlyMissingFk) {
    const rows = unusedDisplayRows(audit.unused, showSchema)

    if (rows.length === 0) {
      if (!delimited)
        console.log(dialect === 'postgres' ? 'no unused indexes' : 'no unused indexes (scan counts are only tracked on Postgres)')

      return 0
    }

    console.log(render(shape(rows, limit, true, true), false, values.format))

    return 0
  }

  if (onlyMissingFk && !onlyUnused) {
    const rows = missingFkDisplayRows(audit.missingFkIndexes, showSchema)

    if (rows.length === 0) {
      if (!delimited)
        console.log('no missing foreign key indexes')

      return 0
    }

    console.log(render(shape(rows, limit, true, true), false, values.format))

    return 0
  }

  if (onlyUnused && onlyMissingFk) {
    const unusedRows = unusedDisplayRows(audit.unused, showSchema)
    const missingRows = missingFkDisplayRows(audit.missingFkIndexes, showSchema)

    if (unusedRows.length === 0 && missingRows.length === 0) {
      if (!delimited)
        console.log('no index issues found')

      return 0
    }

    const sections: string[] = []

    if (unusedRows.length > 0)
      sections.push(`${colors.yellow(`unused indexes (${unusedRows.length})`)}\n${render(shape(unusedRows, limit, true, true), false, values.format)}`)

    if (missingRows.length > 0)
      sections.push(`${colors.yellow(`missing foreign key indexes (${missingRows.length})`)}\n${render(shape(missingRows, limit, true, true), false, values.format)}`)

    console.log(sections.join('\n\n'))

    return 0
  }

  const mainRows = indexDisplayRows(audit.indexes, showSchema, hasStats)

  if (delimited) {
    if (mainRows.length > 0)
      console.log(render(shape(mainRows, limit, true, true), false, values.format))

    if (audit.unused.length > 0)
      warn(`${audit.unused.length} unused ${audit.unused.length === 1 ? 'index' : 'indexes'} (--unused to list)`)

    if (audit.missingFkIndexes.length > 0)
      warn(`${audit.missingFkIndexes.length} foreign ${audit.missingFkIndexes.length === 1 ? 'key' : 'keys'} missing a leading index (--missing-fk to list)`)

    return 0
  }

  const sections: string[] = [
    mainRows.length === 0 ? 'no indexes' : render(shape(mainRows, limit, true, true), false, values.format),
  ]

  if (audit.unused.length > 0) {
    const unusedRows = unusedDisplayRows(audit.unused, showSchema)

    sections.push(`${colors.yellow(`unused indexes (${unusedRows.length})`)}\n${render(shape(unusedRows, unusedRows.length, true, true), false, values.format)}`)
  }

  if (audit.missingFkIndexes.length > 0) {
    const missingRows = missingFkDisplayRows(audit.missingFkIndexes, showSchema)

    sections.push(`${colors.yellow(`missing foreign key indexes (${missingRows.length})`)}\n${render(shape(missingRows, missingRows.length, true, true), false, values.format)}`)
  }

  console.log(sections.join('\n\n'))

  return 0
}
