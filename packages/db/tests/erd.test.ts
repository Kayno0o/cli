import type { SchemaTable } from '../src/commands/inspect'
import { join } from 'node:path'
import process from 'node:process'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { buildErd, parseTableFilter, sanitizeMermaidId, sanitizeMermaidType } from '../src/commands/erd'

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

function seedSqlite(path: string): void {
  const db = new Database(path)

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL
    );
    CREATE TABLE profiles (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      bio TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      total INTEGER NOT NULL
    );
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY,
      message TEXT NOT NULL
    );
  `)
  db.close()
}

describe('ERD pure helpers', () => {
  test('parseTableFilter splits comma lists, trims, and deduplicates case-insensitively', () => {
    expect(parseTableFilter(undefined)).toEqual([])
    expect(parseTableFilter(['users, orders', 'orders', 'public.profiles, '])).toEqual(['users', 'orders', 'public.profiles'])
  })

  test('sanitizes Mermaid entity identifiers and complex SQL types', () => {
    expect(sanitizeMermaidId('public.user_profiles')).toBe('public_user_profiles')
    expect(sanitizeMermaidId('   ')).toBe('unnamed')
    expect(sanitizeMermaidType('character varying(255)')).toBe('character_varying_255')
    expect(sanitizeMermaidType('decimal(10, 2)')).toBe('decimal_10_2')
    expect(sanitizeMermaidType('text[]')).toBe('text_array')
    expect(sanitizeMermaidType('')).toBe('any')
  })

  test('buildErd emits PK/FK/PK,FK annotations, 1:1 vs 1:N relations, multi-schema entities, and table filtering', () => {
    const schema: SchemaTable[] = [
      {
        schema: 'auth',
        name: 'users',
        kind: 'table',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, primaryKey: true, defaultValue: null },
          { name: 'email', type: 'character varying', nullable: false, primaryKey: false, defaultValue: null },
        ],
        foreignKeys: [],
      },
      {
        schema: 'auth',
        name: 'profiles',
        kind: 'table',
        columns: [
          { name: 'user_id', type: 'bigint', nullable: false, primaryKey: true, defaultValue: null },
          { name: 'bio', type: 'text', nullable: true, primaryKey: false, defaultValue: null },
        ],
        foreignKeys: [
          { column: 'user_id', referencesTable: 'users', referencedColumn: 'id' },
        ],
      },
      {
        schema: 'shop',
        name: 'orders',
        kind: 'table',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, primaryKey: true, defaultValue: null },
          { name: 'user_id', type: 'bigint', nullable: false, primaryKey: false, defaultValue: null },
        ],
        foreignKeys: [
          { column: 'user_id', referencesTable: 'users', referencedColumn: 'id' },
          // Duplicate FK row should be deduplicated.
          { column: 'user_id', referencesTable: 'users', referencedColumn: 'id' },
        ],
      },
    ]

    const full = buildErd(schema)

    expect(full.mermaid).toContain('erDiagram')
    expect(full.mermaid).toContain('auth_users {')
    expect(full.mermaid).toContain('character_varying email')
    expect(full.mermaid).toContain('bigint user_id PK,FK')
    expect(full.mermaid).toContain('auth_users ||--o| auth_profiles : "user_id -> id"')
    expect(full.mermaid).toContain('auth_users ||--o{ shop_orders : "user_id -> id"')
    expect(full.relations).toHaveLength(2)

    // Filter to a subset + an unknown table.
    const subset = buildErd(schema, ['auth.users', 'orders', 'nonexistent'])

    expect(subset.tables.map(t => t.name)).toEqual(['users', 'orders'])
    expect(subset.relations).toHaveLength(1)
    expect(subset.missingTables).toEqual(['nonexistent'])
  })
})

describe('db erd CLI with SQLite', () => {
  test('emits Mermaid erDiagram, supports --tables (comma-separated and repeated) and --json', () => {
    const dir = temp('db-erd-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    const full = dbCli(['erd', appDb], dir)

    expect(full.code).toBe(0)
    expect(full.out).toStartWith('erDiagram\n')
    expect(full.out).toContain('  users {')
    expect(full.out).toContain('    INTEGER id PK')
    expect(full.out).toContain('    INTEGER user_id PK,FK')
    expect(full.out).toContain('    INTEGER user_id FK')
    expect(full.out).toContain('  users ||--o| profiles : "user_id -> id"')
    expect(full.out).toContain('  users ||--o{ orders : "user_id -> id"')

    // Comma-separated + repeated --tables with --json.
    const filtered = dbCli(['erd', '-f', appDb, '--tables', 'users,orders', '--tables', 'profiles', '--json'], dir)

    expect(filtered.code).toBe(0)
    const parsed = JSON.parse(filtered.out) as {
      mermaid: string
      tables: { name: string }[]
      relations: { fromTable: string, toTable: string, cardinality: string }[]
    }

    expect(parsed.tables.map(t => t.name)).toEqual(['orders', 'profiles', 'users'])
    expect(parsed.relations).toMatchObject([
      { fromTable: 'orders', toTable: 'users', cardinality: '1:N' },
      { fromTable: 'profiles', toTable: 'users', cardinality: '1:1' },
    ])
    expect(parsed.mermaid).not.toContain('audit_logs')

    // Missing table in --tables emits a warning on stderr.
    const missing = dbCli(['erd', appDb, '--tables', 'users,ghost'], dir)

    expect(missing.code).toBe(0)
    expect(missing.err).toContain('ghost')

    // Help and unknown option.
    const help = dbCli(['erd', '--help'], dir)

    expect(help.code).toBe(0)
    expect(help.out).toMatch(/^(?:Exits(?::| (?:0 |with ))|Exit codes:)/m)
    expect(dbCli(['erd', '--no-such-option-for-the-exit-test'], dir).code).toBe(2)
  })
})
