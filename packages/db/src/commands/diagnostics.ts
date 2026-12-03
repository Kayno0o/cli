import type { Dialect } from '../guard'
import type { Connect, Row } from '../run'
import { maskLine } from '@kaynooo/cli-env/mask'
import { fail, jsonOption, jsonText, parse } from '@kaynooo/cli-kit'
import { catalogOptions, connectionOptions, DEFAULT_LIMIT, EXITS, HOSTS_NOTE, rowLimit, rowsOption, statementTimeout } from '../args'
import { jsonValue, render, shape } from '../output'
import { connectionUrl, dialectOf, isSqliteTarget, withReadSession } from '../run'

const WHITESPACE = /\s+/g

export const SLOW_SORTS = ['total', 'mean', 'calls'] as const
export type SlowSort = typeof SLOW_SORTS[number]

export interface SlowQuery {
  calls: number
  totalMs: number
  meanMs: number
  rows: number
  query: string
}

export interface SlowResult {
  dialect: Dialect
  sort: SlowSort
  queries: SlowQuery[]
}

export const BLOAT_SORTS = ['dead', 'ratio', 'size'] as const
export type BloatSort = typeof BLOAT_SORTS[number]

export interface BloatEntry {
  schema: string
  table: string
  liveTuples: number
  deadTuples: number
  deadPercent: number
  totalSize?: string
  totalBytes?: number
  lastVacuum: string | null
  lastAutovacuum: string | null
  lastAnalyze: string | null
  lastAutoanalyze: string | null
}

export interface BloatResult {
  tables: BloatEntry[]
}

const PG_STAT_STATEMENTS_COLS = `
select a.attname as col
from pg_class c
join pg_attribute a on a.attrelid = c.oid
where c.oid = to_regclass('pg_stat_statements')
  and a.attnum > 0
  and not a.attisdropped`

const PG_STAT_HINT = 'Add \'pg_stat_statements\' to shared_preload_libraries, restart Postgres, then run: CREATE EXTENSION pg_stat_statements;'
const MYSQL_PERF_HINT = 'Enable performance_schema=ON in my.cnf (and grant SELECT on performance_schema.events_statements_summary_by_digest) then restart the server.'

const PG_BLOAT_SQL = `
select
  schemaname as schema,
  relname as table_name,
  n_live_tup::bigint as live_tuples,
  n_dead_tup::bigint as dead_tuples,
  case
    when (n_live_tup + n_dead_tup) > 0
    then round((n_dead_tup::numeric * 100) / (n_live_tup + n_dead_tup), 2)::float8
    else 0::float8
  end as dead_pct,
  pg_size_pretty(pg_total_relation_size(relid)) as total_size,
  pg_total_relation_size(relid)::bigint as total_bytes,
  last_vacuum,
  last_autovacuum,
  last_analyze,
  last_autoanalyze
from pg_stat_user_tables
order by n_dead_tup desc, dead_pct desc, schemaname, relname`

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0
}

function toNumber(value: unknown): number {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : 0

  if (typeof value === 'bigint')
    return Number(value)

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)

    return Number.isFinite(parsed) ? parsed : 0
  }

  return 0
}

function toTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '')
    return null

  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value.toISOString()

  return String(value)
}

export function pgSlowSql(hasExecTime: boolean, sort: SlowSort): string {
  const totalCol = hasExecTime ? 'total_exec_time' : 'total_time'
  const meanCol = hasExecTime ? 'mean_exec_time' : 'mean_time'
  let orderBy = totalCol

  if (sort === 'mean')
    orderBy = meanCol
  else if (sort === 'calls')
    orderBy = 'calls'

  return `
select
  calls::bigint as calls,
  round(${totalCol}::numeric, 2)::float8 as total_ms,
  round(${meanCol}::numeric, 2)::float8 as mean_ms,
  rows::bigint as rows,
  query
from pg_stat_statements
where dbid = (select oid from pg_database where datname = current_database())
order by ${orderBy} desc
limit $1`
}

export function mysqlSlowSql(sort: SlowSort, limit: number): string {
  let orderBy = 'sum_timer_wait'

  if (sort === 'mean')
    orderBy = 'avg_timer_wait'
  else if (sort === 'calls')
    orderBy = 'count_star'

  return `
select
  count_star as calls,
  round(sum_timer_wait / 1000000000, 2) as total_ms,
  round(avg_timer_wait / 1000000000, 2) as mean_ms,
  sum_rows_sent as \`rows\`,
  digest_text as query
from performance_schema.events_statements_summary_by_digest
where digest_text is not null
  and (schema_name = database() or database() is null)
order by ${orderBy} desc
limit ${Math.max(0, Math.floor(limit))}`
}

// Postgres keeps utility statements verbatim, so a `CREATE ROLE … PASSWORD '…'` reaches pg_stat_statements with its password.
export function assembleSlowQueries(rows: readonly Row[]): SlowQuery[] {
  return rows.map(row => ({
    calls: Math.round(toNumber(row.calls)),
    totalMs: round2(toNumber(row.total_ms ?? row.totalMs)),
    meanMs: round2(toNumber(row.mean_ms ?? row.meanMs)),
    rows: Math.round(toNumber(row.rows)),
    query: maskLine(String(row.query ?? '').replace(WHITESPACE, ' ').trim()),
  }))
}

export function formatSlowRows(queries: readonly SlowQuery[]): Row[] {
  return queries.map(entry => ({
    calls: entry.calls,
    total_ms: entry.totalMs.toFixed(2),
    mean_ms: entry.meanMs.toFixed(2),
    rows: entry.rows,
    query: entry.query,
  }))
}

function isPerfSchemaEnabled(value: unknown): boolean {
  if (typeof value === 'boolean')
    return value

  if (typeof value === 'number' || typeof value === 'bigint')
    return Number(value) === 1

  const text = String(value ?? '').trim().toLowerCase()

  return text === '1' || text === 'on' || text === 'true'
}

export async function readSlowQueries(
  url: string,
  { limit = DEFAULT_LIMIT, sort = 'total' }: { limit?: number, sort?: SlowSort } = {},
  timeoutMs?: number,
  connect?: Connect,
): Promise<SlowResult> {
  const dialect = dialectOf(new URL(url))

  if (dialect === 'sqlite')
    fail('db slow is not supported on SQLite: SQLite does not track server-side query statistics (use `db explain "<sql>"` to inspect individual query plans)', 2)

  if (limit === 0)
    return { dialect, sort, queries: [] }

  return withReadSession(url, async (tx) => {
    if (dialect === 'postgres') {
      const cols = await tx.unsafe(PG_STAT_STATEMENTS_COLS)

      if (cols.length === 0)
        fail('pg_stat_statements is not installed on this Postgres database', 1, PG_STAT_HINT)

      const names = new Set(cols.map(row => String(row.col ?? '').toLowerCase()))
      const hasExecTime = names.has('total_exec_time')
      const sql = pgSlowSql(hasExecTime, sort)

      try {
        const rows = await tx.unsafe(sql, [limit])

        return { dialect, sort, queries: assembleSlowQueries(rows) }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)

        if (message.includes('shared_preload_libraries') || message.includes('pg_stat_statements'))
          fail(`pg_stat_statements is not available: ${message}`, 1, PG_STAT_HINT)

        throw error
      }
    }

    // MySQL / MariaDB
    try {
      const status = await tx.unsafe('select @@performance_schema as enabled')

      if (status.length > 0 && !isPerfSchemaEnabled(status[0]?.enabled))
        fail('performance_schema is disabled on this MySQL/MariaDB server', 1, MYSQL_PERF_HINT)
    }
    catch (error) {
      if (error instanceof Error && error.message.includes('performance_schema is disabled'))
        throw error
      // Older or restricted servers may block @@performance_schema; try querying the summary table next.
    }

    try {
      const rows = await tx.unsafe(mysqlSlowSql(sort, limit))

      return { dialect, sort, queries: assembleSlowQueries(rows) }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      fail(`performance_schema.events_statements_summary_by_digest is not available: ${message}`, 1, MYSQL_PERF_HINT)
    }
  }, connect, timeoutMs)
}

export function assembleBloatTables(rows: readonly Row[], sort: BloatSort = 'dead'): BloatEntry[] {
  const entries: BloatEntry[] = rows.map((row) => {
    const liveTuples = Math.max(0, Math.round(toNumber(row.live_tuples ?? row.n_live_tup)))
    const deadTuples = Math.max(0, Math.round(toNumber(row.dead_tuples ?? row.n_dead_tup)))
    const total = liveTuples + deadTuples
    let deadPercent = 0

    if (row.dead_pct !== undefined && row.dead_pct !== null)
      deadPercent = round2(toNumber(row.dead_pct))
    else if (total > 0)
      deadPercent = round2((deadTuples * 100) / total)

    const entry: BloatEntry = {
      schema: String(row.schema ?? row.schemaname ?? ''),
      table: String(row.table_name ?? row.relname ?? ''),
      liveTuples,
      deadTuples,
      deadPercent,
      lastVacuum: toTimestamp(row.last_vacuum),
      lastAutovacuum: toTimestamp(row.last_autovacuum),
      lastAnalyze: toTimestamp(row.last_analyze),
      lastAutoanalyze: toTimestamp(row.last_autoanalyze),
    }

    if (row.total_size !== undefined && row.total_size !== null)
      entry.totalSize = String(row.total_size)

    if (row.total_bytes !== undefined && row.total_bytes !== null)
      entry.totalBytes = Math.round(toNumber(row.total_bytes))

    return entry
  })

  return entries.toSorted((a, b) => {
    if (sort === 'ratio')
      return b.deadPercent - a.deadPercent || b.deadTuples - a.deadTuples || a.table.localeCompare(b.table)

    if (sort === 'size')
      return (b.totalBytes ?? 0) - (a.totalBytes ?? 0) || b.deadTuples - a.deadTuples || a.table.localeCompare(b.table)

    return b.deadTuples - a.deadTuples || b.deadPercent - a.deadPercent || a.table.localeCompare(b.table)
  })
}

function latestTimestamp(first: string | null, second: string | null): string | null {
  if (first === null)
    return second

  if (second === null)
    return first

  return first >= second ? first : second
}

export function formatBloatRows(entries: readonly BloatEntry[]): Row[] {
  const showSchema = new Set(entries.map(entry => entry.schema)).size > 1
  const hasSize = entries.some(entry => entry.totalSize !== undefined)

  return entries.map((entry) => {
    const row: Row = {
      table: showSchema && entry.schema !== '' ? `${entry.schema}.${entry.table}` : entry.table,
      live: entry.liveTuples,
      dead: entry.deadTuples,
      dead_pct: `${entry.deadPercent.toFixed(1)}%`,
    }

    if (hasSize)
      row.size = entry.totalSize ?? null

    row.last_autovacuum = latestTimestamp(entry.lastAutovacuum, entry.lastVacuum)
    row.last_analyze = latestTimestamp(entry.lastAutoanalyze, entry.lastAnalyze)

    return row
  })
}

export async function readBloat(
  url: string,
  { sort = 'dead' }: { sort?: BloatSort } = {},
  timeoutMs?: number,
  connect?: Connect,
): Promise<BloatResult> {
  const dialect = dialectOf(new URL(url))

  if (dialect === 'sqlite')
    fail('db bloat is only supported on Postgres: SQLite does not track dead tuples (run VACUUM on a writable database to reclaim free pages)', 2)

  if (dialect === 'mysql')
    fail('db bloat is only supported on Postgres: MySQL/MariaDB does not expose pg_stat_user_tables (inspect information_schema.tables data_free or run db sizes instead)', 2)

  return withReadSession(url, async (tx) => {
    const rows = await tx.unsafe(PG_BLOAT_SQL)

    return { tables: assembleBloatTables(rows, sort) }
  }, connect, timeoutMs)
}

const slowOptions = {
  ...connectionOptions,
  rows: rowsOption,
  sort: { type: 'string', choices: SLOW_SORTS, description: 'sort by total time (default), mean time, or call count' },
  json: jsonOption('{dialect, sort, queries}'),
  format: catalogOptions.format,
} as const

export async function slow(args: string[]): Promise<number> {
  const usage = `db slow [-n ${DEFAULT_LIMIT}] [--sort total|mean|calls] [--json]

Shows top slow queries from pg_stat_statements (Postgres) or performance_schema.events_statements_summary_by_digest (MySQL/MariaDB).

${HOSTS_NOTE}`

  const { values, positionals } = parse(args, usage, slowOptions, { exits: EXITS })
  let file = values.file
  let rest = positionals

  if (file === undefined && rest.length >= 1 && isSqliteTarget(rest[0] ?? '')) {
    file = rest[0]
    rest = rest.slice(1)
  }

  if (rest.length > 0)
    fail('db slow takes no positional arguments')

  const limit = rowLimit(values)
  const sort: SlowSort = values.sort ?? 'total'
  const url = await connectionUrl({ ...values, file })
  const result = await readSlowQueries(url, { limit, sort }, statementTimeout(values))

  if (values.json === true) {
    console.log(jsonText(result, jsonValue))

    return 0
  }

  const displayRows = formatSlowRows(result.queries)

  if (displayRows.length === 0 && values.format === undefined) {
    console.log('no slow queries recorded')

    return 0
  }

  console.log(render(shape(displayRows, limit, true, true), false, values.format))

  return 0
}

const bloatOptions = {
  ...connectionOptions,
  ...catalogOptions,
  sort: { type: 'string', choices: BLOAT_SORTS, description: 'sort by dead tuples (default), dead ratio, or total size' },
  json: jsonOption('{tables}'),
} as const

export async function bloat(args: string[]): Promise<number> {
  const usage = `db bloat [-n ${DEFAULT_LIMIT}|--all] [--sort dead|ratio|size] [--json]

Shows Postgres table dead-tuple counts, dead percentage, and last autovacuum/analyze timestamps from pg_stat_user_tables.

${HOSTS_NOTE}`

  const { values, positionals } = parse(args, usage, bloatOptions, { exits: EXITS })
  let file = values.file
  let rest = positionals

  if (file === undefined && rest.length >= 1 && isSqliteTarget(rest[0] ?? '')) {
    file = rest[0]
    rest = rest.slice(1)
  }

  if (rest.length > 0)
    fail('db bloat takes no positional arguments')

  const limit = rowLimit(values)
  const sort: BloatSort = values.sort ?? 'dead'
  const url = await connectionUrl({ ...values, file })
  const result = await readBloat(url, { sort }, statementTimeout(values))

  if (values.json === true) {
    const tables = Number.isFinite(limit) ? result.tables.slice(0, limit) : result.tables

    console.log(jsonText({ tables }, jsonValue))

    return 0
  }

  const displayRows = formatBloatRows(result.tables)

  if (displayRows.length === 0 && values.format === undefined) {
    console.log('no user tables found')

    return 0
  }

  console.log(render(shape(displayRows, limit, true, true), false, values.format))

  return 0
}
