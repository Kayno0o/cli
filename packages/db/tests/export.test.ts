import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'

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
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO users (id, name, email, password_hash, note, created_at) VALUES
      (1, 'Alice', 'alice@example.com', 'hash_a', 'hello, "world"', '2026-01-01'),
      (2, 'Bob', 'bob@example.com', 'hash_b', NULL, '2026-01-02'),
      (3, 'Cara', 'cara@example.com', 'hash_c', 'vip', '2026-01-03');
  `)
  db.close()
}

describe('db export and --format csv|jsonl|json on query/sample', () => {
  test('db export defaults to masked CSV on stdout, supports --format jsonl|json, --out, --limit, --where, --order, --latest, and --unmask', () => {
    const dir = temp('db-export-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    // Default CSV export via direct SQLite target: sensitive columns masked, quotes escaped.
    const csv = dbCli(['export', appDb, 'users', '--order', 'id asc'], dir)

    expect(csv.code).toBe(0)
    expect(csv.out).toContain('id,name,email,password_hash,note,created_at')
    expect(csv.out).toContain('1,Alice,***,***,"hello, ""world""",2026-01-01')
    expect(csv.out).not.toContain('alice@example.com')
    expect(csv.out).not.toContain('hash_a')
    expect(csv.err).toContain('masked: email, password_hash')
    expect(csv.err).not.toContain('--raw')

    // JSONL export with --latest and --limit.
    const jsonl = dbCli(['export', 'users', '-f', appDb, '--format', 'jsonl', '--latest', '--limit', '2'], dir)

    expect(jsonl.code).toBe(0)
    const jsonlRows = jsonl.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)

    expect(jsonlRows).toHaveLength(2)
    expect(jsonlRows[0]).toMatchObject({ id: 3, name: 'Cara', email: '***', password_hash: '***' })
    expect(jsonlRows[1]).toMatchObject({ id: 2, name: 'Bob', email: '***', password_hash: '***' })

    // JSON export with --where, --unmask, and --out into a nested path.
    const outFile = join(dir, 'exports', 'users.json')
    const toFile = dbCli(['export', appDb, 'users', '--format', 'json', '--where', 'id >= 2', '--order', 'id desc', '--unmask', 'email', '--out', outFile], dir)

    expect(toFile.code).toBe(0)
    expect(toFile.out).toContain('exported 2 rows (json)')
    expect(toFile.err).toContain('masked: password_hash')

    const saved = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, unknown>[]

    expect(saved).toEqual([
      { id: 3, name: 'Cara', email: 'cara@example.com', password_hash: '***', note: 'vip', created_at: '2026-01-03' },
      { id: 2, name: 'Bob', email: 'bob@example.com', password_hash: '***', note: null, created_at: '2026-01-02' },
    ])

    // Empty export for json yields [] and for jsonl yields empty stdout.
    const emptyJson = dbCli(['export', appDb, 'users', '--format', 'json', '--where', 'id > 999'], dir)

    expect(emptyJson.code).toBe(0)
    expect(JSON.parse(emptyJson.out)).toEqual([])

    const emptyJsonl = dbCli(['export', appDb, 'users', '--format', 'jsonl', '--where', 'id > 999'], dir)

    expect(emptyJsonl.code).toBe(0)
    expect(emptyJsonl.out).toBe('')
  })

  test('db export enforces masking, validates --format, guards --where, and honors exit codes', () => {
    const dir = temp('db-export-guard-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    // --raw and --no-mask are refused (exit 2).
    expect(dbCli(['export', appDb, 'users', '--raw'], dir).code).toBe(2)
    expect(dbCli(['export', appDb, 'users', '--no-mask'], dir).code).toBe(2)

    // Invalid --format is refused (exit 2).
    const badFormat = dbCli(['export', appDb, 'users', '--format', 'xml'], dir)

    expect(badFormat.code).toBe(2)
    expect(badFormat.err).toContain('csv')

    // Write smuggling in --where is blocked.
    const smuggled = dbCli(['export', appDb, 'users', '--where', '1=1; delete from users'], dir)

    expect(smuggled.code).toBe(2)

    // Invalid table name refused.
    expect(dbCli(['export', appDb, 'users; drop table users'], dir).code).toBe(2)

    // --help exits 0 and states exit codes; unknown option exits 2.
    const help = dbCli(['export', '--help'], dir)

    expect(help.code).toBe(0)
    expect(help.out).toMatch(/^(?:Exits(?::| (?:0 |with ))|Exit codes:)/m)
    expect(dbCli(['export', '--no-such-option-for-the-exit-test'], dir).code).toBe(2)
  })

  test('db query and db sample support --format csv|jsonl|json while keeping --json compatible', () => {
    const dir = temp('db-formats-')
    const appDb = join(dir, 'app.db')

    seedSqlite(appDb)

    // db query --format jsonl
    const qJsonl = dbCli([appDb, 'select id, name, email from users order by id', '--format', 'jsonl'], dir)

    expect(qJsonl.code).toBe(0)
    const qLines = qJsonl.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)

    expect(qLines).toEqual([
      { id: 1, name: 'Alice', email: '***' },
      { id: 2, name: 'Bob', email: '***' },
      { id: 3, name: 'Cara', email: '***' },
    ])
    expect(qJsonl.err).toContain('masked: email')

    // db query --format json (plain array of rows) vs --json (envelope)
    const qFormatJson = dbCli([appDb, 'select id, name, email from users where id = 1', '--format', 'json'], dir)

    expect(qFormatJson.code).toBe(0)
    expect(JSON.parse(qFormatJson.out)).toEqual([{ id: 1, name: 'Alice', email: '***' }])

    const qFlagJson = dbCli([appDb, 'select id, name, email from users where id = 1', '--json'], dir)

    expect(qFlagJson.code).toBe(0)
    expect(JSON.parse(qFlagJson.out)).toMatchObject({
      columns: ['id', 'name', 'email'],
      rows: [{ id: 1, name: 'Alice', email: '***' }],
      masked: ['email'],
    })

    // db sample --format csv|jsonl|json
    const sCsv = dbCli(['sample', 'users', '-f', appDb, '--latest', '-n', '1', '--format', 'csv'], dir)

    expect(sCsv.code).toBe(0)
    expect(sCsv.out).toContain('id,name,email,password_hash,note,created_at')
    expect(sCsv.out).toContain('3,Cara,***,***,vip,2026-01-03')

    const sJsonl = dbCli(['sample', 'users', '-f', appDb, '--order', 'id asc', '-n', '2', '--format', 'jsonl'], dir)

    expect(sJsonl.code).toBe(0)
    expect(sJsonl.out.trim().split('\n')).toHaveLength(2)

    const sJson = dbCli(['sample', 'users', '-f', appDb, '--order', 'id asc', '-n', '1', '--format', 'json'], dir)

    expect(sJson.code).toBe(0)
    expect(JSON.parse(sJson.out)).toEqual([
      { id: 1, name: 'Alice', email: '***', password_hash: '***', note: 'hello, "world"', created_at: '2026-01-01' },
    ])

    // Conflicting --json and --format, or invalid --format, exit 2.
    expect(dbCli(['sample', 'users', '-f', appDb, '--json', '--format', 'json'], dir).code).toBe(2)
    expect(dbCli([appDb, 'select 1', '--format', 'yaml'], dir).code).toBe(2)
  })
})
