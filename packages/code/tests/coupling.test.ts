import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { beforeEach, describe, expect, test } from 'bun:test'
import { couplingSince } from '../src/coupling'

const temp = tempDirs()
const CLI = [new URL('../src/cli.ts', import.meta.url).pathname, 'coupling']

let dir = ''

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}

function commit(root: string, date: string, ...paths: string[]): void {
  for (const path of paths)
    write(root, path, `// ${date}\nexport const v = '${path}'\n`)

  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }

  Bun.spawnSync(['git', 'add', '-A'], { cwd: root, env })
  Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', date], { cwd: root, env })
}

function runCoupling(cwd: string, args: string[], env: Record<string, string | undefined> = process.env) {
  const result = Bun.spawnSync([process.execPath, ...CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...env, NO_COLOR: '1' },
  })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

beforeEach(() => {
  dir = temp('coupling-')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
})

describe('couplingSince', () => {
  test('counts single-file commits in per-file totals so coupling percentages are not inflated', async () => {
    // a.ts and b.ts co-change twice; a.ts also has 3 solo commits and b.ts has 2 solo commits.
    // Total commits: a = 5, b = 4, coChanges = 2 -> coupling = 2 / min(5, 4) = 0.5 (not 1.0!).
    commit(dir, '2026-10-01T00:00:00Z', 'src/a.ts', 'src/b.ts')
    commit(dir, '2026-10-02T00:00:00Z', 'src/a.ts', 'src/b.ts')
    commit(dir, '2026-10-03T00:00:00Z', 'src/a.ts')
    commit(dir, '2026-10-04T00:00:00Z', 'src/a.ts')
    commit(dir, '2026-10-05T00:00:00Z', 'src/a.ts')
    commit(dir, '2026-10-06T00:00:00Z', 'src/b.ts')
    commit(dir, '2026-10-07T00:00:00Z', 'src/b.ts')

    const pairs = await couplingSince(dir, '2026-01-01', { bulk: 25, min: 2, all: false })

    expect(pairs).toEqual([
      { a: 'src/a.ts', b: 'src/b.ts', coChanges: 2, commitsA: 5, commitsB: 4, coupling: 0.5 },
    ])
  })

  test('ignores bulk sweep commits for both co-changes and per-file totals', async () => {
    commit(dir, '2026-10-01T00:00:00Z', 'src/a.ts', 'src/b.ts')
    commit(dir, '2026-10-02T00:00:00Z', 'src/a.ts', 'src/b.ts')
    // Sweep touching 4 files exceeds bulk = 2 and must be ignored entirely.
    commit(dir, '2026-10-03T00:00:00Z', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts')

    const pairs = await couplingSince(dir, '2026-01-01', { bulk: 2, min: 2, all: false })

    expect(pairs).toEqual([
      { a: 'src/a.ts', b: 'src/b.ts', coChanges: 2, commitsA: 2, commitsB: 2, coupling: 1 },
    ])
  })

  test('excludes test and generated files unless all is true', async () => {
    commit(dir, '2026-10-01T00:00:00Z', 'src/a.ts', 'tests/a.test.ts')
    commit(dir, '2026-10-02T00:00:00Z', 'src/a.ts', 'tests/a.test.ts')

    expect(await couplingSince(dir, '2026-01-01', { bulk: 25, min: 2, all: false })).toEqual([])
    expect(await couplingSince(dir, '2026-01-01', { bulk: 25, min: 2, all: true })).toEqual([
      { a: 'src/a.ts', b: 'tests/a.test.ts', coChanges: 2, commitsA: 2, commitsB: 2, coupling: 1 },
    ])
  })

  test('supports dir filter and running from a subdirectory', async () => {
    commit(dir, '2026-10-01T00:00:00Z', 'pkg/a.ts', 'pkg/b.ts', 'other/x.ts', 'other/y.ts')
    commit(dir, '2026-10-02T00:00:00Z', 'pkg/a.ts', 'pkg/b.ts', 'other/x.ts', 'other/y.ts')

    const scoped = await couplingSince(dir, '2026-01-01', { bulk: 25, min: 2, all: false, dir: 'pkg' })

    expect(scoped).toEqual([
      { a: 'pkg/a.ts', b: 'pkg/b.ts', coChanges: 2, commitsA: 2, commitsB: 2, coupling: 1 },
    ])

    const fromSubdir = await couplingSince(join(dir, 'pkg'), '2026-01-01', { bulk: 25, min: 2, all: false })

    expect(fromSubdir).toEqual([
      { a: 'a.ts', b: 'b.ts', coChanges: 2, commitsA: 2, commitsB: 2, coupling: 1 },
    ])
  })

  test('returns undefined outside a git repository', async () => {
    const plain = temp('coupling-nogit-')

    expect(await couplingSince(plain, '2026-01-01', { bulk: 25, min: 2, all: false })).toBeUndefined()
  })
})

describe('src coupling CLI', () => {
  test('prints table and JSON, honours --min and --limit, and exits 1/2 appropriately', () => {
    commit(dir, '2026-10-01T00:00:00Z', 'src/a.ts', 'src/b.ts')
    commit(dir, '2026-10-02T00:00:00Z', 'src/a.ts', 'src/b.ts')
    commit(dir, '2026-10-03T00:00:00Z', 'src/a.ts', 'src/c.ts')
    commit(dir, '2026-10-04T00:00:00Z', 'src/a.ts', 'src/c.ts')
    commit(dir, '2026-10-05T00:00:00Z', 'src/a.ts', 'src/b.ts')

    const table = runCoupling(dir, ['--since', '2026-01-01', '--limit', '1'])

    expect(table.code).toBe(0)
    expect(table.out).toContain('src/a.ts')
    expect(table.out).toContain('src/b.ts')
    expect(table.out).toContain('more, rerun with --full')

    const json = runCoupling(dir, ['--since', '2026-01-01', '--json'])

    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toEqual([
      { a: 'src/a.ts', b: 'src/b.ts', coChanges: 3, commitsA: 5, commitsB: 3, coupling: 1 },
      { a: 'src/a.ts', b: 'src/c.ts', coChanges: 2, commitsA: 5, commitsB: 2, coupling: 1 },
    ])

    expect(runCoupling(dir, ['--since', '2026-01-01', '--min', '4']).code).toBe(1)
    expect(runCoupling(dir, ['a', 'b']).code).toBe(2)

    const nogit = temp('coupling-cli-nogit-')

    expect(runCoupling(nogit, []).code).toBe(2)
  })

  test('prefers src user config over legacy hotspots config', () => {
    commit(dir, '2020-01-01T00:00:00Z', 'src/old-a.ts', 'src/old-b.ts')
    commit(dir, '2020-01-02T00:00:00Z', 'src/old-a.ts', 'src/old-b.ts')

    const xdg = temp('coupling-xdg-')

    write(xdg, 'kaynooo-cli/config.json', JSON.stringify({ hotspots: { since: '2019-01-01' } }))
    expect(runCoupling(dir, ['--json'], { ...process.env, XDG_CONFIG_HOME: xdg }).code).toBe(0)

    write(xdg, 'kaynooo-cli/config.json', JSON.stringify({ hotspots: { since: '2019-01-01' }, src: { since: '2025-01-01' } }))
    expect(runCoupling(dir, ['--json'], { ...process.env, XDG_CONFIG_HOME: xdg }).code).toBe(1)
  })
})
