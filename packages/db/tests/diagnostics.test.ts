import type { Dialect } from '../src/guard'
import type { Connect, Result, Row } from '../src/run'
import { join } from 'node:path'
import process from 'node:process'
import { Exit } from '@kaynooo/cli-kit'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  assembleBloatTables,
  assembleSlowQueries,
  formatBloatRows,
  formatSlowRows,
  mysqlSlowSql,
  pgSlowSql,
  readBloat,
  readSlowQueries,
} from '../src/commands/diagnostics'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function dbCli(args: string[], cwd: string) {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: '1' }

  delete env.FORCE_COLOR

  const proc = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })

  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
}

function mockConnect(handler: (statement: string, params: unknown[]) => Row[]): { calls: { sql: string, params: unknown[] }[], connect: Connect } {
  const calls: { sql: string, params: unknown[] }[] = []
  const connect: Connect = (_url: string, _dialect: Dialect) => ({
    async transaction(work) {
      await work({
        async unsafe(statement, params = []): Promise<Result> {
          await Promise.resolve()
          calls.push({ sql: statement, params })
          const rows = handler(statement, params)

          return Object.assign([...rows], { affected: rows.length })
        },
      })
    },
    async close() {
      await Promise.resolve()
    },
  })

  return { calls, connect }
}

async function catchExit(fn: () => Promise<unknown>): Promise<Exit> {
  try {
    await fn()
  }
  catch (error) {
    if (error instanceof Exit)
      return error

    throw error
  }

  throw new Error('expected Exit to be thrown')
}

describe('slow and bloat pure helpers', () => {
  test('pgSlowSql and mysqlSlowSql honor version columns and sort order', () => {
    expect(pgSlowSql(true, 'total')).toContain('order by total_exec_time desc')
    expect(pgSlowSql(true, 'mean')).toContain('order by mean_exec_time desc')
    expect(pgSlowSql(false, 'total')).toContain('total_time')
    expect(pgSlowSql(false, 'calls')).toContain('order by calls desc')
    expect(mysqlSlowSql('total', 10)).toContain('order by sum_timer_wait desc')
    expect(mysqlSlowSql('mean', 5)).toContain('order by avg_timer_wait desc')
    expect(mysqlSlowSql('calls', 5)).toContain('limit 5')
  })

  test('assembleSlowQueries and formatSlowRows normalize numbers and whitespace', () => {
    const assembled = assembleSlowQueries([
      { calls: '42', total_ms: '1234.567', mean_ms: 29.394, rows: 100n, query: 'SELECT *\n  FROM users\n  WHERE id = $1' },
    ])

    expect(assembled).toEqual([
      { calls: 42, totalMs: 1234.57, meanMs: 29.39, rows: 100, query: 'SELECT * FROM users WHERE id = $1' },
    ])
    expect(formatSlowRows(assembled)).toEqual([
      { calls: 42, total_ms: '1234.57', mean_ms: '29.39', rows: 100, query: 'SELECT * FROM users WHERE id = $1' },
    ])
  })

  test('assembleSlowQueries masks the passwords of role, user and subscription statements Postgres keeps verbatim', () => {
    const queries = assembleSlowQueries([
      `CREATE ROLE app LOGIN PASSWORD 'hunter22'`,
      `ALTER USER app WITH ENCRYPTED PASSWORD 'hunter22'`,
      `CREATE SUBSCRIPTION s CONNECTION 'host=db user=rep password=hunter22' PUBLICATION p`,
      `CREATE USER MAPPING FOR app SERVER s OPTIONS (user 'rep', password 'hunter22')`,
    ].map(query => ({ calls: 1, total_ms: 1, mean_ms: 1, rows: 0, query })))

    for (const { query } of queries)
      expect(query).not.toContain('hunter22')

    expect(queries[0]?.query).toStartWith('CREATE ROLE app LOGIN PASSWORD ')
  })

  test('assembleBloatTables computes dead %, handles zero tuples, and sorts by dead/ratio/size', () => {
    const raw: Row[] = [
      { schema: 'public', table_name: 'empty_tbl', n_live_tup: 0, n_dead_tup: 0, total_size: '8 kB', total_bytes: 8192, last_vacuum: null, last_autovacuum: null, last_analyze: null, last_autoanalyze: null },
      { schema: 'public', table_name: 'small_dirty', n_live_tup: 50, n_dead_tup: 150, total_size: '64 kB', total_bytes: 65536, last_vacuum: null, last_autovacuum: '2026-01-02T00:00:00Z', last_analyze: '2026-01-01T00:00:00Z', last_autoanalyze: '2026-01-03T00:00:00Z' },
      { schema: 'public', table_name: 'big_table', n_live_tup: 9000, n_dead_tup: 1000, total_size: '10 MB', total_bytes: 10485760, last_vacuum: '2026-01-04T00:00:00Z', last_autovacuum: null, last_analyze: null, last_autoanalyze: null },
    ]

    const byDead = assembleBloatTables(raw, 'dead')

    expect(byDead.map(t => t.table)).toEqual(['big_table', 'small_dirty', 'empty_tbl'])
    expect(byDead[0]?.deadPercent).toBe(10)
    expect(byDead[1]?.deadPercent).toBe(75)
    expect(byDead[2]?.deadPercent).toBe(0)

    const byRatio = assembleBloatTables(raw, 'ratio')

    expect(byRatio.map(t => t.table)).toEqual(['small_dirty', 'big_table', 'empty_tbl'])

    const bySize = assembleBloatTables(raw, 'size')

    expect(bySize.map(t => t.table)).toEqual(['big_table', 'small_dirty', 'empty_tbl'])

    const formatted = formatBloatRows(byDead)

    expect(formatted[0]).toEqual({
      table: 'big_table',
      live: 9000,
      dead: 1000,
      dead_pct: '10.0%',
      size: '10 MB',
      last_autovacuum: '2026-01-04T00:00:00Z',
      last_analyze: null,
    })
    expect(formatted[1]?.last_analyze).toBe('2026-01-03T00:00:00Z')
  })
})

describe('readSlowQueries and readBloat across engines (mocked sessions)', () => {
  test('Postgres slow: reads pg_stat_statements (PG 13+ and PG 12) and reports actionable message when missing', async () => {
    const pg13 = mockConnect((sql) => {
      if (sql.includes('to_regclass'))
        return [{ col: 'calls' }, { col: 'total_exec_time' }, { col: 'mean_exec_time' }, { col: 'rows' }, { col: 'query' }]

      return [{ calls: 15, total_ms: 450.25, mean_ms: 30.02, rows: 150, query: 'select * from orders where user_id = $1' }]
    })

    const res13 = await readSlowQueries('postgres://app:pw@127.0.0.1:5432/app', { limit: 10, sort: 'mean' }, 5000, pg13.connect)

    expect(res13.dialect).toBe('postgres')
    expect(res13.queries).toHaveLength(1)
    expect(pg13.calls[1]?.sql).toContain('mean_exec_time')
    expect(pg13.calls[1]?.params).toEqual([10])

    const pg12 = mockConnect((sql) => {
      if (sql.includes('to_regclass'))
        return [{ col: 'calls' }, { col: 'total_time' }, { col: 'mean_time' }, { col: 'rows' }, { col: 'query' }]

      return [{ calls: 3, total_ms: 90, mean_ms: 30, rows: 3, query: 'select 1' }]
    })

    const res12 = await readSlowQueries('postgres://app:pw@127.0.0.1:5432/app', { limit: 5, sort: 'total' }, 5000, pg12.connect)

    expect(res12.queries[0]?.calls).toBe(3)
    expect(pg12.calls[1]?.sql).toContain('total_time')

    const missing = mockConnect(() => [])
    const missingExit = await catchExit(async () => readSlowQueries('postgres://app:pw@127.0.0.1:5432/app', {}, 5000, missing.connect))

    expect(missingExit.code).toBe(1)
    expect(missingExit.message).toContain('pg_stat_statements')
    expect(missingExit.hint).toContain('CREATE EXTENSION pg_stat_statements')

    const notPreloaded = mockConnect((sql) => {
      if (sql.includes('to_regclass'))
        return [{ col: 'total_exec_time' }]

      throw new Error('pg_stat_statements must be loaded via "shared_preload_libraries"')
    })
    const preloadExit = await catchExit(async () => readSlowQueries('postgres://app:pw@127.0.0.1:5432/app', {}, 5000, notPreloaded.connect))

    expect(preloadExit.code).toBe(1)
    expect(preloadExit.hint).toContain('shared_preload_libraries')
  })

  test('MySQL/MariaDB slow: reads performance_schema or reports actionable message when disabled/inaccessible', async () => {
    const enabled = mockConnect((sql) => {
      if (sql.includes('@@performance_schema'))
        return [{ enabled: 1 }]

      return [{ calls: 8, total_ms: 120.5, mean_ms: 15.06, rows: 80, query: 'SELECT * FROM `orders` WHERE `id` = ?' }]
    })

    const res = await readSlowQueries('mysql://app:pw@127.0.0.1:3306/shop', { limit: 5, sort: 'total' }, 5000, enabled.connect)

    expect(res.dialect).toBe('mysql')
    expect(res.queries[0]?.totalMs).toBe(120.5)

    const disabled = mockConnect(() => [{ enabled: 0 }])
    const disabledExit = await catchExit(async () => readSlowQueries('mysql://app:pw@127.0.0.1:3306/shop', {}, 5000, disabled.connect))

    expect(disabledExit.code).toBe(1)
    expect(disabledExit.message).toContain('performance_schema')
    expect(disabledExit.hint).toContain('performance_schema=ON')

    const denied = mockConnect((sql) => {
      if (sql.includes('@@performance_schema'))
        return [{ enabled: 1 }]

      throw new Error('SELECT command denied to user')
    })
    const deniedExit = await catchExit(async () => readSlowQueries('mysql://app:pw@127.0.0.1:3306/shop', {}, 5000, denied.connect))

    expect(deniedExit.code).toBe(1)
    expect(deniedExit.message).toContain('events_statements_summary_by_digest')
  })

  test('Postgres bloat reads pg_stat_user_tables; MySQL and SQLite fail with clear messages', async () => {
    const pg = mockConnect(() => [
      { schema: 'public', table_name: 'events', live_tuples: 1000, dead_tuples: 400, dead_pct: 28.57, total_size: '2 MB', total_bytes: 2097152, last_vacuum: null, last_autovacuum: '2026-01-01T12:00:00Z', last_analyze: null, last_autoanalyze: '2026-01-01T12:05:00Z' },
    ])
    const res = await readBloat('postgres://app:pw@127.0.0.1:5432/app', { sort: 'dead' }, 5000, pg.connect)

    expect(res.tables).toHaveLength(1)
    expect(res.tables[0]).toMatchObject({ table: 'events', liveTuples: 1000, deadTuples: 400, deadPercent: 28.57 })

    const mysqlExit = await catchExit(async () => readBloat('mysql://app:pw@127.0.0.1:3306/shop'))

    expect(mysqlExit.code).toBe(2)
    expect(mysqlExit.message).toContain('only supported on Postgres')

    const sqliteExit = await catchExit(async () => readBloat('sqlite:///tmp/app.db'))

    expect(sqliteExit.code).toBe(2)
    expect(sqliteExit.message).toContain('only supported on Postgres')
  })
})

describe('db slow and db bloat CLI behavior', () => {
  test('give clear actionable messages on SQLite and satisfy help / exit code contracts', () => {
    const dir = temp('db-diag-')
    const appDb = join(dir, 'app.db')
    const db = new Database(appDb)

    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);')
    db.close()

    const slowSqlite = dbCli(['slow', appDb], dir)

    expect(slowSqlite.code).toBe(2)
    expect(slowSqlite.err).toContain('not supported on SQLite')

    const bloatSqlite = dbCli(['bloat', '-f', appDb], dir)

    expect(bloatSqlite.code).toBe(2)
    expect(bloatSqlite.err).toContain('only supported on Postgres')

    for (const cmd of ['slow', 'bloat']) {
      const help = dbCli([cmd, '--help'], dir)

      expect(help.code).toBe(0)
      expect(help.out).toMatch(/^(?:Exits(?::| (?:0 |with ))|Exit codes:)/m)
      expect(dbCli([cmd, '--no-such-option-for-the-exit-test'], dir).code).toBe(2)
      expect(dbCli([cmd, '--sort', 'bogus'], dir).code).toBe(2)
    }
  })
})
