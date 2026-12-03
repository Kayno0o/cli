import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

const G = new URL('../src/g.ts', import.meta.url).pathname
// The user's global hooks and settings stay out of the test repositories; commits get a fixed author.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', NO_COLOR: '1' }

// What the table pads its columns with, a tab for an agent.
const COLUMNS = /\t| {2,}/

let top = ''
let root = ''

function run(argv: string[], cwd = root) {
  const result = Bun.spawnSync(argv, { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

const git = (cwd: string, ...args: string[]) => run(['git', ...args], cwd).out.trim()
const gst = (...args: string[]) => run([process.execPath, G, 'st', ...args])
const gp = (...args: string[]) => run([process.execPath, G, 'p', ...args])

// A repository with one commit, at `dir` under the root.
function repo(dir: string): string {
  const path = join(root, dir)

  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q', '-b', 'main')
  commit(path, 'first')

  return path
}

function commit(path: string, name: string): void {
  writeFileSync(join(path, `${name}.txt`), name)
  git(path, 'add', '.')
  git(path, 'commit', '-qm', name)
}

// A bare remote named origin, the branch pushed to it when `track` says so.
function remote(path: string, name: string, track = true): string {
  const bare = join(top, `${name}.git`)

  git(top, 'init', '-q', '--bare', '-b', 'main', bare)
  git(path, 'remote', 'add', 'origin', bare)

  if (track)
    git(path, 'push', '-q', '-u', 'origin', 'main')

  return bare
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'cli-git-repos-')))
  root = join(top, 'project')
  repo('.')
  // Nested repositories: one tracked, one with a remote but no upstream, one with no remote; and some never walked into.
  repo('app')
  repo('tools/lib')
  repo('node_modules/dep')
  repo('.data/db')
  writeFileSync(join(root, '.gitignore'), 'app\ntools\nnode_modules\n.data\n')
  git(root, 'add', '.gitignore')
  git(root, 'commit', '-qm', 'ignore')
})

afterEach(() => {
  rmSync(top, { recursive: true, force: true })
})

describe('g st dir handling', () => {
  test('a single dir shows that repository as if run from there, and several dirs are refused', () => {
    writeFileSync(join(root, 'app', 'new.txt'), 'x')

    expect(gst('app').out).toBe(run([process.execPath, G, 'st'], join(root, 'app')).out)
    expect(gst('app').out).toContain('untracked:\n  new.txt')
    expect(gst('nowhere').code).toBe(2)
    expect(gst('app', 'tools/lib').code).toBe(2)
  })
})

describe('g p', () => {
  test('pushes the current repository alone, skipping it when nothing is ahead, or explicit dirs', () => {
    const bare = remote(root, 'project')
    const app = remote(join(root, 'app'), 'app', false)

    expect(gp().out.trim().split(COLUMNS)).toEqual(['.', 'nothing to push'])
    expect(JSON.parse(gp('app', '--json').out)).toEqual([{ path: 'app', branch: 'main', remote: 'origin/main', commits: 1, outcome: 'pushed' }])

    commit(root, 'second')

    const { code, out } = gp('.', 'tools/lib')

    expect(code).toBe(0)
    expect(out.trimEnd().split('\n').map(line => line.split(COLUMNS))).toEqual([
      ['.', 'ok: pushed main -> origin/main, 1 commit'],
      ['tools/lib', 'no upstream, and no origin remote to push to'],
    ])
    expect(git(top, '--git-dir', bare, 'log', '-1', '--format=%s', 'main')).toBe('second')
    expect(git(top, '--git-dir', app, 'log', '-1', '--format=%s', 'main')).toBe('first')
    expect(git(join(root, 'app'), 'rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe('origin/main')
  })

  test('--dry-run says what would go out and pushes nothing', () => {
    const bare = remote(root, 'project')

    commit(root, 'second')

    expect(gp('--dry-run').out.trim().split(COLUMNS)).toEqual(['.', 'would push main -> origin/main, 1 commit'])
    expect(git(top, '--git-dir', bare, 'log', '-1', '--format=%s', 'main')).toBe('ignore')
  })

  test('a push the remote refuses exits 1 with git\'s reason, the others still going', () => {
    const bare = remote(root, 'project')
    const other = join(top, 'other')

    git(top, 'clone', '-q', bare, other)
    commit(other, 'theirs')
    git(other, 'push', '-q')
    commit(root, 'mine')
    git(root, 'fetch', '-q')

    const refused = JSON.parse(gp('--json').out) as { outcome: string, reason: string }[]

    expect(gp().code).toBe(1)
    expect(refused[0]).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('rejected') })
  })

  test('a failing pre-push hook reports the hook refusal and its output, not its first error: line', () => {
    remote(root, 'project')
    mkdirSync(join(root, '.git/hooks'), { recursive: true })
    writeFileSync(join(root, '.git/hooks/pre-push'), '#!/bin/sh\necho "running checks"\necho "error: SMTP down" >&2\necho "FAIL tests/api.test.ts" >&2\nexit 1\n', { mode: 0o755 })
    commit(root, 'second')

    const asJson = gp('--json')
    const [first] = JSON.parse(asJson.out) as { outcome: string, reason?: string, output?: string }[]

    expect(asJson.code).toBe(1)
    expect(first?.outcome).toBe('refused')
    expect(first?.reason).toContain('pre-push hook')
    expect(first?.reason).not.toContain('error: SMTP down')
    expect(first?.output).toContain('FAIL tests/api.test.ts')

    const plain = gp()

    expect(plain.code).toBe(1)
    expect(plain.out).toContain('pre-push hook')
    expect(plain.out).toContain('FAIL tests/api.test.ts')

    writeFileSync(join(root, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const [silent] = JSON.parse(gp('--json').out) as { outcome: string, reason?: string, output?: string }[]

    expect(silent?.outcome).toBe('refused')
    expect(silent?.reason).toContain('pre-push hook')
    expect(silent?.output).toBeUndefined()
  })

  test('a passing pre-push hook with error: lines pushes cleanly, and a subsequent remote rejection reports the rejection line', () => {
    const bare = remote(root, 'project')

    mkdirSync(join(root, '.git/hooks'), { recursive: true })
    writeFileSync(join(root, '.git/hooks/pre-push'), '#!/bin/sh\necho "error: SMTP down" >&2\nexit 0\n', { mode: 0o755 })
    commit(root, 'clean')

    const ok = gp('--json')

    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.out)).toEqual([{ path: '.', branch: 'main', remote: 'origin/main', commits: 1, outcome: 'pushed' }])

    const other = join(top, 'other')

    git(top, 'clone', '-q', bare, other)
    commit(other, 'theirs')
    git(other, 'push', '-q')
    commit(root, 'mine')
    git(root, 'fetch', '-q')

    const refused = gp('--json')
    const [first] = JSON.parse(refused.out) as { outcome: string, reason?: string }[]

    expect(refused.code).toBe(1)
    expect(first?.outcome).toBe('refused')
    expect(first?.reason).toContain('rejected')
    expect(first?.reason).not.toContain('error: SMTP down')
    expect(first?.reason).not.toContain('pre-push hook')
  })

  test('a detached HEAD is skipped, and what follows -- goes to git push even with nothing ahead', () => {
    const bare = remote(root, 'project')

    git(root, 'tag', 'v1')
    expect(gp('--', '--tags').code).toBe(0)
    expect(git(top, '--git-dir', bare, 'tag')).toBe('v1')

    git(root, 'checkout', '-q', '--detach')
    expect(gp().out.trim().split(COLUMNS)).toEqual(['.', 'detached HEAD'])
  })

  test('--branch pushes a branch that is not checked out, with -u when it has no upstream, leaving the current one', () => {
    const bare = remote(root, 'project')

    git(root, 'branch', 'feature')
    git(root, 'checkout', '-q', 'feature')
    commit(root, 'feature work')
    git(root, 'checkout', '-q', 'main')
    commit(root, 'main work')

    expect(gp('-b', 'feature', '--dry-run').out.trim().split(COLUMNS)).toEqual(['.', 'would push feature -> origin/feature, 1 commit'])
    expect(gp('-b', 'feature').code).toBe(0)
    expect(git(top, '--git-dir', bare, 'log', '-1', '--format=%s', 'feature')).toBe('feature work')
    expect(git(top, '--git-dir', bare, 'log', '-1', '--format=%s', 'main')).not.toBe('main work')
    expect(git(root, 'rev-parse', '--abbrev-ref', 'feature@{upstream}')).toBe('origin/feature')
  })

  test('--branch pushes to the upstream it tracks, under its name there, and skips what is even or missing', () => {
    const bare = remote(root, 'project')

    git(root, 'branch', 'local')
    git(root, 'push', '-q', '-u', 'origin', 'local:shared')
    git(root, 'checkout', '-q', 'local')
    commit(root, 'local work')
    git(root, 'checkout', '-q', 'main')

    expect(JSON.parse(gp('-b', 'local', '-b', 'main', '-b', 'nope', '--json').out)).toEqual([
      { path: '.', branch: 'local', remote: 'origin/shared', commits: 1, outcome: 'pushed' },
      { path: '.', branch: 'main', remote: null, commits: null, outcome: 'skipped', reason: 'nothing to push' },
      { path: '.', branch: 'nope', remote: null, commits: null, outcome: 'skipped', reason: 'no branch nope' },
    ])
    expect(git(top, '--git-dir', bare, 'log', '-1', '--format=%s', 'shared')).toBe('local work')
  })

  test('a branch with no commit yet is skipped as nothing to push', () => {
    const fresh = join(root, 'fresh')

    mkdirSync(fresh)
    git(fresh, 'init', '-q', '-b', 'main')
    git(fresh, 'remote', 'add', 'origin', join(top, 'none.git'))

    const { code, out } = gp('fresh')

    expect(code).toBe(0)
    expect(out.trim().split(COLUMNS)).toEqual(['fresh', 'no commit yet, nothing to push'])
  })

  test('outside a repository it is a usage error', () => {
    expect(run([process.execPath, G, 'p'], top).code).toBe(2)
  })
})
