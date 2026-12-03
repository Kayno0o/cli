import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { parseBlamePorcelain } from '../src/blame'

const CLI = [new URL('../src/cli.ts', import.meta.url).pathname, 'blame']
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1' }

let dir = ''

function run(argv: string[], cwd = dir, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(argv, { cwd, env: { ...ENV, ...env }, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

const git = (...args: string[]) => run(['git', ...args]).out.trim()
const runBlame = (...args: string[]) => run([process.execPath, ...CLI, ...args])

function commitFile(name: string, content: string, message: string, author = 'Alice <alice@example.com>', date = '2026-01-10T12:00:00Z'): string {
  writeFileSync(join(dir, name), content)
  git('add', name)
  run(['git', 'commit', '-q', '-m', message, '--author', author], dir, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })

  return git('rev-parse', '--short=7', 'HEAD')
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cli-code-blame-')))
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('parseBlamePorcelain', () => {
  test('parses porcelain output and reuses cached commit metadata for subsequent lines', () => {
    const porcelain = [
      '1111111111111111111111111111111111111111 1 1 2',
      'author Alice',
      'author-mail <alice@example.com>',
      'author-time 1700000000',
      'author-tz +0000',
      'committer Alice',
      'committer-mail <alice@example.com>',
      'committer-time 1700000000',
      'committer-tz +0000',
      'summary feat: initial lines',
      'filename a.ts',
      '\tconst a = 1',
      '1111111111111111111111111111111111111111 2 2',
      '\tconst b = 2',
      '2222222222222222222222222222222222222222 3 3 1',
      'author Bob',
      'author-time 1700086400',
      'summary fix: add c',
      'filename a.ts',
      '\tconst c = 3',
      '',
    ].join('\n')

    const parsed = parseBlamePorcelain(porcelain, 1700086400 * 1000)

    expect(parsed).toEqual([
      { line: 1, sha: '1111111', author: 'Alice', date: '2023-11-14', age: '1d ago', time: 1700000000, summary: 'feat: initial lines', text: 'const a = 1' },
      { line: 2, sha: '1111111', author: 'Alice', date: '2023-11-14', age: '1d ago', time: 1700000000, summary: 'feat: initial lines', text: 'const b = 2' },
      { line: 3, sha: '2222222', author: 'Bob', date: '2023-11-15', age: 'just now', time: 1700086400, summary: 'fix: add c', text: 'const c = 3' },
    ])
  })
})

describe('src blame', () => {
  test('blames line spans and multiple targets in one call, human and --json', () => {
    const sha1 = commitFile('a.ts', 'line 1\nline 2\nline 3\nline 4\n', 'feat: add a', 'Alice <alice@example.com>', '2026-01-10T12:00:00Z')
    const sha2 = commitFile('a.ts', 'line 1\nline 2 edited\nline 3\nline 4\n', 'fix: update line 2', 'Bob <bob@example.com>', '2026-01-12T12:00:00Z')
    const sha3 = commitFile('b.ts', 'alpha\nbeta\n', 'feat: add b', 'Carol <carol@example.com>', '2026-01-15T12:00:00Z')

    const human = runBlame('a.ts:1-3', 'b.ts:2')

    expect(human.code).toBe(0)
    expect(human.out).toContain('a.ts:1-3')
    expect(human.out).toContain(sha1)
    expect(human.out).toContain('Alice')
    expect(human.out).toContain('feat: add a')
    expect(human.out).toContain(sha2)
    expect(human.out).toContain('Bob')
    expect(human.out).toContain('fix: update line 2')
    expect(human.out).toContain('line 2 edited')
    expect(human.out).toContain('b.ts:2-2')
    expect(human.out).toContain(sha3)
    expect(human.out).toContain('beta')

    const jsonRes = runBlame('a.ts:2-3', 'b.ts:1', '--json')

    expect(jsonRes.code).toBe(0)

    const blocks = JSON.parse(jsonRes.out) as { path: string, from: number, to: number, lines: { line: number, sha: string, author: string, date: string, summary: string, text: string }[] }[]

    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ path: 'a.ts', from: 2, to: 3 })
    expect(blocks[0]?.lines).toEqual([
      expect.objectContaining({ line: 2, sha: sha2, author: 'Bob', date: '2026-01-12', summary: 'fix: update line 2', text: 'line 2 edited' }),
      expect.objectContaining({ line: 3, sha: sha1, author: 'Alice', date: '2026-01-10', summary: 'feat: add a', text: 'line 3' }),
    ])
    expect(blocks[1]).toMatchObject({ path: 'b.ts', from: 1, to: 1 })
    expect(blocks[1]?.lines[0]).toMatchObject({ line: 1, sha: sha3, author: 'Carol', summary: 'feat: add b', text: 'alpha' })
  })

  test('clamps span end to file length and blames a bare file', () => {
    commitFile('only.ts', 'one\ntwo\n', 'feat: two lines')

    const clamped = runBlame('only.ts:2-99', '--json')

    expect(clamped.code).toBe(0)
    expect((JSON.parse(clamped.out) as { path: string, from: number, to: number }[])[0]).toMatchObject({ path: 'only.ts', from: 2, to: 2 })

    const whole = runBlame('only.ts', '--json')

    expect(whole.code).toBe(0)
    expect((JSON.parse(whole.out) as { path: string, from: number, to: number }[])[0]).toMatchObject({ path: 'only.ts', from: 1, to: 2 })
  })

  test('fails cleanly for untracked, missing, out-of-range spans, usage errors, and outside a git repo', () => {
    commitFile('tracked.ts', 'one\ntwo\n', 'feat: tracked')
    writeFileSync(join(dir, 'untracked.ts'), 'new file\n')

    const untracked = runBlame('untracked.ts')

    expect(untracked.code).toBe(1)
    expect(untracked.err).toContain('untracked')

    expect(runBlame('missing.ts').code).toBe(1)
    expect(runBlame('tracked.ts:10-20').code).toBe(1)
    expect(runBlame('tracked.ts:5-2').code).toBe(2)
    expect(runBlame().code).toBe(2)
    expect(runBlame('--help').code).toBe(0)
    expect(runBlame('--unknown-flag').code).toBe(2)

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cli-code-blame-outside-')))

    try {
      writeFileSync(join(outside, 'a.ts'), 'x\n')
      const res = run([process.execPath, ...CLI, 'a.ts'], outside, { GIT_CEILING_DIRECTORIES: dirname(outside) })

      expect(res.code).toBe(2)
      expect(res.err).toContain('not a git repository')
    }
    finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
