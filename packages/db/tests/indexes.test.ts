import type { ForeignKeyInfo, IndexInfo } from '../src/commands/indexes'
import type { Dialect } from '../src/guard'
import type { Connect, Result, Row } from '../src/run'
import { join } from 'node:path'
import process from 'node:process'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  assembleMysqlForeignKeys,
  assembleMysqlIndexes,
  assemblePostgresForeignKeys,
  assemblePostgresIndexes,
  auditIndexes,
  findMissingFkIndexes,
  findUnusedIndexes,
  indexCoversForeignKey,
  parseColumnList,
  readIndexes,
} from '../src/commands/indexes'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function dbCli(args: string[], cwd: string) {
  const proc = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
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

function seedSqlite(path: string): void {
  const db = new Database(path)

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE
    );
    CREATE TABLE profiles (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      bio TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      product_id INTEGER NOT NULL,
      qty INTEGER NOT NULL
    );
    CREATE INDEX idx_items_order_product ON order_items(order_id, product_id);
    CREATE TABLE reviews (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      rating INTEGER NOT NULL
    );
    CREATE INDEX idx_reviews_rating_user ON reviews(rating, user_id);
    CREATE TABLE tenants (
      org_id INTEGER NOT NULL,
      id INTEGER NOT NULL,
      PRIMARY KEY (org_id, id)
    );
    CREATE TABLE memberships (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      tenant_id INTEGER NOT NULL,
      note TEXT,
      FOREIGN KEY (org_id, tenant_id) REFERENCES tenants(org_id, id)
    );
    CREATE INDEX idx_memberships_partial ON memberships(org_id, tenant_id) WHERE note IS NOT NULL;
    CREATE INDEX idx_memberships_expr ON memberships(lower(note));
  `)
  db.close()
}

describe('pure index analysis helpers', () => {
  test('parseColumnList handles JSON arrays, JS arrays, CSV strings, and empty values', () => {
    expect(parseColumnList('["user_id","created_at"]')).toEqual(['user_id', 'created_at'])
    expect(parseColumnList(['org_id', 'id'])).toEqual(['org_id', 'id'])
    expect(parseColumnList('a, b, c')).toEqual(['a', 'b', 'c'])
    expect(parseColumnList('')).toEqual([])
    expect(parseColumnList(null)).toEqual([])
  })

  test('findUnusedIndexes flags only non-primary, non-unique indexes with 0 scans', () => {
    const list: IndexInfo[] = [
      { schema: 'public', table: 'users', name: 'users_pkey', columns: ['id'], unique: true, primary: true, scans: 0 },
      { schema: 'public', table: 'users', name: 'users_email_key', columns: ['email'], unique: true, primary: false, scans: 0 },
      { schema: 'public', table: 'orders', name: 'idx_orders_used', columns: ['user_id'], unique: false, primary: false, scans: 12 },
      { schema: 'public', table: 'orders', name: 'idx_orders_unused', columns: ['note'], unique: false, primary: false, scans: 0, size: '32 kB' },
      { schema: 'public', table: 'events_mv', name: 'idx_events_mv', columns: ['ts'], unique: false, primary: false },
    ]

    expect(findUnusedIndexes(list).map(i => i.name)).toEqual(['idx_orders_unused'])
  })

  test('indexCoversForeignKey and findMissingFkIndexes check leading prefix, partial indexes, and table scope', () => {
    const indexes: IndexInfo[] = [
      { schema: 'public', table: 'orders', name: 'idx_orders_user_created', columns: ['user_id', 'created_at'], unique: false, primary: false },
      { schema: 'public', table: 'reviews', name: 'idx_reviews_rating_user', columns: ['rating', 'user_id'], unique: false, primary: false },
      { schema: 'public', table: 'memberships', name: 'idx_mem_org_only', columns: ['org_id'], unique: false, primary: false },
      { schema: 'public', table: 'memberships', name: 'idx_mem_swapped', columns: ['tenant_id', 'org_id'], unique: false, primary: false },
      { schema: 'public', table: 'memberships', name: 'idx_mem_partial', columns: ['org_id', 'tenant_id'], unique: false, primary: false, partial: true },
      { schema: 'public', table: 'memberships_ok', name: 'idx_mem_ok', columns: ['ORG_ID', 'tenant_id', 'role'], unique: false, primary: false },
      { schema: 'other', table: 'orders', name: 'idx_other_schema', columns: ['account_id'], unique: false, primary: false },
    ]

    const fks: ForeignKeyInfo[] = [
      { schema: 'public', table: 'orders', name: 'fk_orders_user', columns: ['user_id'], referencesTable: 'users', referencedColumns: ['id'] },
      { schema: 'public', table: 'orders', name: 'fk_orders_account', columns: ['account_id'], referencesTable: 'accounts', referencedColumns: ['id'] },
      { schema: 'public', table: 'reviews', name: 'fk_reviews_user', columns: ['user_id'], referencesTable: 'users', referencedColumns: ['id'] },
      { schema: 'public', table: 'memberships', name: 'fk_memberships_tenant', columns: ['org_id', 'tenant_id'], referencesTable: 'tenants', referencedColumns: ['org_id', 'id'] },
      { schema: 'public', table: 'memberships_ok', name: 'fk_memberships_ok_tenant', columns: ['org_id', 'tenant_id'], referencesTable: 'tenants', referencedColumns: ['org_id', 'id'] },
    ]

    expect(indexCoversForeignKey(indexes[0]!, fks[0]!)).toBe(true)
    expect(indexCoversForeignKey(indexes[4]!, fks[3]!)).toBe(false)
    expect(indexCoversForeignKey(indexes[5]!, fks[4]!)).toBe(true)
    expect(indexCoversForeignKey(indexes[6]!, fks[1]!)).toBe(false)

    const missing = findMissingFkIndexes(indexes, fks)

    expect(missing.map(fk => fk.name)).toEqual([
      'fk_orders_account',
      'fk_reviews_user',
      'fk_memberships_tenant',
    ])
  })
})

describe('readIndexes across Postgres and MySQL/MariaDB (mocked sessions)', () => {
  test('Postgres: reads pg_index + pg_stat_user_indexes + pg_constraint and flags unused & missing FKs', async () => {
    const { calls, connect } = mockConnect((sql) => {
      if (sql.includes('pg_stat_user_indexes')) {
        return [
          {
            schema: 'public',
            table_name: 'orders',
            index_name: 'orders_pkey',
            is_unique: true,
            is_primary: true,
            is_partial: false,
            size: '16 kB',
            size_bytes: 16384,
            idx_scan: 0,
            columns: '["id"]',
          },
          {
            schema: 'public',
            table_name: 'orders',
            index_name: 'idx_orders_legacy',
            is_unique: false,
            is_primary: false,
            is_partial: false,
            size: '128 kB',
            size_bytes: 131072,
            idx_scan: 0,
            columns: '["legacy_code"]',
          },
          {
            schema: 'public',
            table_name: 'orders',
            index_name: 'idx_orders_tenant_user',
            is_unique: false,
            is_primary: false,
            is_partial: false,
            size: '64 kB',
            size_bytes: 65536,
            idx_scan: 42,
            columns: '["tenant_id","user_id"]',
          },
          {
            schema: 'public',
            table_name: 'orders_mv',
            index_name: 'idx_orders_mv_id',
            is_unique: false,
            is_primary: false,
            is_partial: false,
            size: '8 kB',
            size_bytes: 8192,
            idx_scan: null,
            columns: '["id"]',
          },
        ]
      }

      return [
        {
          schema: 'public',
          table_name: 'orders',
          constraint_name: 'orders_tenant_user_fkey',
          ref_schema: 'public',
          ref_table: 'users',
          columns: '["tenant_id","user_id"]',
          ref_columns: '["tenant_id","id"]',
        },
        {
          schema: 'public',
          table_name: 'orders',
          constraint_name: 'orders_coupon_fkey',
          ref_schema: 'public',
          ref_table: 'coupons',
          columns: '["coupon_id"]',
          ref_columns: '["id"]',
        },
      ]
    })

    const res = await readIndexes('postgres://app:pw@127.0.0.1:5432/app', { schema: 'public', table: 'orders' }, 5000, connect)

    expect(res.dialect).toBe('postgres')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.params).toEqual(['orders', 'public'])
    expect(calls[1]?.params).toEqual(['orders', 'public'])

    const audit = auditIndexes(res.indexes, res.foreignKeys)

    expect(audit.indexes).toHaveLength(4)
    expect(audit.indexes[3]?.scans).toBeUndefined()
    expect(audit.unused.map(i => i.name)).toEqual(['idx_orders_legacy'])
    expect(audit.missingFkIndexes.map(fk => fk.name)).toEqual(['orders_coupon_fkey'])
  })

  test('MySQL/MariaDB: groups multi-column statistics and key_column_usage rows in order', async () => {
    const { calls, connect } = mockConnect((sql) => {
      if (sql.includes('information_schema.statistics')) {
        return [
          { schema: 'shop', table_name: 'orders', index_name: 'PRIMARY', is_unique: 1, is_primary: 1, column_name: 'id', seq_in_index: 1 },
          { schema: 'shop', table_name: 'orders', index_name: 'idx_tenant_user', is_unique: 0, is_primary: 0, column_name: 'tenant_id', seq_in_index: 1 },
          { schema: 'shop', table_name: 'orders', index_name: 'idx_tenant_user', is_unique: 0, is_primary: 0, column_name: 'user_id', seq_in_index: 2 },
          { schema: 'shop', table_name: 'orders', index_name: 'idx_expr', is_unique: 0, is_primary: 0, column_name: null, seq_in_index: 1 },
        ]
      }

      return [
        { schema: 'shop', table_name: 'orders', constraint_name: 'fk_orders_tenant_user', column_name: 'tenant_id', ref_schema: 'shop', ref_table: 'users', ref_column: 'tenant_id', ordinal_position: 1 },
        { schema: 'shop', table_name: 'orders', constraint_name: 'fk_orders_tenant_user', column_name: 'user_id', ref_schema: 'shop', ref_table: 'users', ref_column: 'id', ordinal_position: 2 },
        { schema: 'shop', table_name: 'orders', constraint_name: 'fk_orders_billing', column_name: 'billing_id', ref_schema: 'shop', ref_table: 'billing', ref_column: 'id', ordinal_position: 1 },
      ]
    })

    const res = await readIndexes('mysql://app:pw@127.0.0.1:3306/shop', { schema: 'shop', table: 'orders' }, 5000, connect)

    expect(res.dialect).toBe('mysql')
    expect(calls[0]?.params).toEqual(['shop', 'orders'])
    expect(calls[1]?.params).toEqual(['shop', 'orders'])

    const audit = auditIndexes(res.indexes, res.foreignKeys)

    expect(audit.indexes.find(i => i.name === 'idx_tenant_user')?.columns).toEqual(['tenant_id', 'user_id'])
    expect(audit.indexes.find(i => i.name === 'idx_expr')?.columns).toEqual(['<expr>'])
    expect(audit.unused).toEqual([])
    expect(audit.missingFkIndexes.map(fk => fk.name)).toEqual(['fk_orders_billing'])
  })

  test('dialect assemblers handle Postgres and MySQL row shapes directly', () => {
    expect(assemblePostgresIndexes([
      { schema: 'public', table_name: 't', index_name: 'i', is_unique: false, is_primary: false, is_partial: true, size: '8 kB', size_bytes: '8192', idx_scan: '0', columns: '["a"]' },
    ])).toEqual([
      { schema: 'public', table: 't', name: 'i', columns: ['a'], unique: false, primary: false, partial: true, size: '8 kB', sizeBytes: 8192, scans: 0 },
    ])
    expect(assemblePostgresForeignKeys([
      { schema: 'public', table_name: 't', constraint_name: 'fk', ref_schema: 'public', ref_table: 'p', columns: '["a"]', ref_columns: '["id"]' },
    ])).toEqual([
      { schema: 'public', table: 't', name: 'fk', columns: ['a'], referencesSchema: 'public', referencesTable: 'p', referencedColumns: ['id'] },
    ])
    expect(assembleMysqlIndexes([
      { schema: 'app', table_name: 't', index_name: 'PRIMARY', is_unique: 1, is_primary: 1, column_name: 'id' },
    ])).toEqual([
      { schema: 'app', table: 't', name: 'PRIMARY', columns: ['id'], unique: true, primary: true },
    ])
    expect(assembleMysqlForeignKeys([
      { schema: 'app', table_name: 't', constraint_name: 'fk', column_name: 'p_id', ref_schema: 'app', ref_table: 'p', ref_column: 'id' },
    ])).toEqual([
      { schema: 'app', table: 't', name: 'fk', columns: ['p_id'], referencesSchema: 'app', referencesTable: 'p', referencedColumns: ['id'] },
    ])
  })
})

describe('db indexes CLI with real SQLite database', () => {
  test('lists indexes, recognizes rowid PKs, flags missing FK indexes, and supports direct SQLite targets and table scoping', () => {
    const dir = temp('db-indexes-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    // Direct SQLite file path without -f.
    const full = dbCli(['indexes', appDb, '--json'], dir)

    expect(full.code).toBe(0)
    const parsed = JSON.parse(full.out) as { indexes: IndexInfo[], unused: IndexInfo[], missingFkIndexes: ForeignKeyInfo[] }

    expect(parsed.unused).toEqual([])
    // profiles.user_id is covered by its INTEGER PRIMARY KEY; order_items.order_id is covered by leading (order_id, product_id).
    // orders.user_id, reviews.user_id (non-leading), and memberships(org_id, tenant_id) (partial index only) are flagged!
    expect(parsed.missingFkIndexes.map(fk => `${fk.table}(${fk.columns.join(',')})`)).toEqual([
      'memberships(org_id,tenant_id)',
      'orders(user_id)',
      'reviews(user_id)',
    ])
    expect(parsed.indexes.some(i => i.table === 'profiles' && i.primary && i.columns[0] === 'user_id')).toBe(true)
    expect(parsed.indexes.some(i => i.name === 'idx_memberships_expr' && i.columns[0] === '<expr>')).toBe(true)
    expect(parsed.indexes.some(i => i.name === 'idx_memberships_partial' && i.partial === true)).toBe(true)

    // Direct SQLite target + table scoping.
    const scoped = dbCli(['indexes', appDb, 'orders', '--json'], dir)

    expect(scoped.code).toBe(0)
    const scopedJson = JSON.parse(scoped.out) as { indexes: IndexInfo[], missingFkIndexes: ForeignKeyInfo[] }

    expect(scopedJson.indexes.every(i => i.table === 'orders')).toBe(true)
    expect(scopedJson.missingFkIndexes.map(fk => fk.table)).toEqual(['orders'])

    // Scoped to a table whose FK is covered by a composite index.
    const covered = dbCli(['indexes', '-f', appDb, 'order_items', '--json'], dir)

    expect(covered.code).toBe(0)
    expect((JSON.parse(covered.out) as { missingFkIndexes: ForeignKeyInfo[] }).missingFkIndexes).toEqual([])
  })

  test('supports --missing-fk, --unused, --format csv, -n, human output, and usage errors', () => {
    const dir = temp('db-indexes-cli-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    const human = dbCli(['indexes', appDb], dir)

    expect(human.code).toBe(0)
    expect(human.out).toContain('idx_items_order_product')
    expect(human.out).toContain('missing foreign key indexes (3)')
    expect(human.out).toContain('orders')

    const missingOnly = dbCli(['indexes', appDb, '--missing-fk'], dir)

    expect(missingOnly.code).toBe(0)
    expect(missingOnly.out).toContain('orders')
    expect(missingOnly.out).not.toContain('idx_items_order_product')

    const missingOnlyJson = dbCli(['indexes', appDb, '--missing-fk', '--json'], dir)

    expect(missingOnlyJson.code).toBe(0)
    expect(JSON.parse(missingOnlyJson.out)).toMatchObject({
      indexes: [],
      unused: [],
      missingFkIndexes: expect.arrayContaining([expect.objectContaining({ table: 'orders', columns: ['user_id'] })]),
    })

    const unusedOnly = dbCli(['indexes', appDb, '--unused'], dir)

    expect(unusedOnly.code).toBe(0)
    expect(unusedOnly.out).toContain('Postgres')

    const csv = dbCli(['indexes', appDb, '--format', 'csv'], dir)

    expect(csv.code).toBe(0)
    expect(csv.out).toContain('table,index,columns,unique,primary')
    expect(csv.err).toContain('missing a leading index')

    const capped = dbCli(['indexes', appDb, '-n', '2', '--json'], dir)

    expect(capped.code).toBe(0)
    expect((JSON.parse(capped.out) as { indexes: IndexInfo[] }).indexes).toHaveLength(2)

    const badArgs = dbCli(['indexes', appDb, 'orders', 'extra'], dir)

    expect(badArgs.code).toBe(2)

    const help = dbCli(['indexes', '--help'], dir)

    expect(help.code).toBe(0)
    expect(help.out).toContain('--unused')
    expect(help.out).toContain('--missing-fk')
  })
})
