import type { CompareReport } from '../src/schema'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const tempDir = tempDirs()

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })

  if (proc.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)

  return proc.stdout.toString().trim()
}

function runBench(cwd: string, args: string[]): { code: number, out: string, err: string } {
  const proc = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1' },
  })

  return {
    code: proc.exitCode ?? 1,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  }
}

function initRepo(): string {
  const dir = tempDir('bench-compare-')

  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'bench@test.local'])
  git(dir, ['config', 'user.name', 'Bench Test'])

  writeFileSync(join(dir, 'work.sh'), '#!/bin/sh\nexit 0\n')
  git(dir, ['add', 'work.sh'])
  git(dir, ['commit', '-m', 'fast version'])

  return dir
}

describe('bench compare', () => {
  test('detects statistically significant regression in working tree and exits 1 with --fail-on-regression', () => {
    const repo = initRepo()

    // Slow down the working tree version significantly compared to HEAD.
    writeFileSync(join(repo, 'work.sh'), '#!/bin/sh\nsleep 0.15\n')

    const { code, out } = runBench(repo, [
      'compare',
      '--base',
      'HEAD',
      '-n',
      '6',
      '-w',
      '0',
      '--fail-on-regression',
      '10',
      '--json',
      '--',
      'sh',
      'work.sh',
    ])

    expect(code).toBe(1)

    const report = JSON.parse(out) as CompareReport

    expect(report.kind).toBe('compare')
    expect(report.base.ref).toBe('HEAD')
    expect(report.head.ref).toBe('working tree')
    expect(report.base.stats.runs).toBe(6)
    expect(report.head.stats.runs).toBe(6)
    expect(report.delta.medianPct).toBeGreaterThan(50)
    expect(report.welch.significant).toBe(true)
    expect(report.regressed).toBe(true)

    // Verify temporary worktree was cleaned up.
    const worktrees = git(repo, ['worktree', 'list', '--porcelain'])

    expect(worktrees.split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(1)
  })

  test('compares two explicit git refs (--base and --head) and reports speedup', () => {
    const repo = initRepo()

    writeFileSync(join(repo, 'work.sh'), '#!/bin/sh\nsleep 0.15\n')
    git(repo, ['add', 'work.sh'])
    git(repo, ['commit', '-m', 'slow version'])

    const slowSha = git(repo, ['rev-parse', 'HEAD'])

    writeFileSync(join(repo, 'work.sh'), '#!/bin/sh\nexit 0\n')
    git(repo, ['add', 'work.sh'])
    git(repo, ['commit', '-m', 'fast again'])

    const { code, out } = runBench(repo, [
      'compare',
      '--base',
      slowSha,
      '--head',
      'HEAD',
      '-n',
      '6',
      '-w',
      '0',
      '--fail-on-regression',
      '10',
      '--json',
      '--',
      'sh',
      'work.sh',
    ])

    expect(code).toBe(0)

    const report = JSON.parse(out) as CompareReport

    expect(report.head.sha).toBeDefined()
    expect(report.delta.medianPct).toBeLessThan(-40)
    expect(report.welch.significant).toBe(true)
    expect(report.regressed).toBe(false)

    // Both temp worktrees cleaned up.
    const worktrees = git(repo, ['worktree', 'list', '--porcelain'])

    expect(worktrees.split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(1)
  })

  test('renders readable output and exits 2 on unknown git ref', () => {
    const repo = initRepo()

    const okRun = runBench(repo, ['compare', '-n', '3', '-w', '0', '--', 'sh', 'work.sh'])

    expect(okRun.code).toBe(0)
    expect(okRun.out).toContain('Median (p50)')
    expect(okRun.out).toContain('Welch t-test')

    const badRef = runBench(repo, ['compare', '--base', 'no-such-ref-xyz', '-n', '2', '-w', '0', '--', 'true'])

    expect(badRef.code).toBe(2)
  })
})

describe('bench compare node_modules isolation', () => {
  function initRepoWithCache(): { repo: string, cache: string } {
    const repo = initRepo()
    const cache = join(repo, 'node_modules', '.cache')

    writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-m', 'ignore node_modules'])
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true })
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'state'), 'warm')

    return { repo, cache }
  }

  test('leaves the checkout cache untouched when the command writes under node_modules/.cache', () => {
    const { repo, cache } = initRepoWithCache()
    const { code } = runBench(repo, ['compare', '--head', 'HEAD', '-n', '2', '-w', '0', '--', 'sh', '-c', 'echo x >> node_modules/.cache/log; echo y > node_modules/.cache/state'])

    expect(code).toBe(0)
    expect(readdirSync(cache)).toEqual(['state'])
    expect(readFileSync(join(cache, 'state'), 'utf8')).toBe('warm')
  })

  test('keeps the checkout cache when --prepare removes node_modules/.cache', () => {
    const { repo, cache } = initRepoWithCache()
    const { code } = runBench(repo, ['compare', '--head', 'HEAD', '-n', '2', '-w', '0', '--prepare', 'rm -rf node_modules/.cache', '--', 'true'])

    expect(code).toBe(0)
    expect(readFileSync(join(cache, 'state'), 'utf8')).toBe('warm')
  })

  test('starts the base side from a copy of the checkout cache and still links packages', () => {
    const { repo } = initRepoWithCache()
    const { code } = runBench(repo, ['compare', '-n', '2', '-w', '0', '--', 'sh', '-c', 'test "$(cat node_modules/.cache/state)" = warm && test -d node_modules/dep'])

    expect(code).toBe(0)
  })

  test('links the package stores rather than copying them', () => {
    const { repo } = initRepoWithCache()

    for (const store of ['.bun', '.pnpm', '.bin'])
      mkdirSync(join(repo, 'node_modules', store))

    const { code, err } = runBench(repo, ['compare', '--head', 'HEAD', '-n', '2', '-w', '0', '--', 'sh', '-c', 'test -L node_modules/.bun && test -L node_modules/.pnpm && test -L node_modules/.bin && test ! -L node_modules/.cache'])

    expect(code, err).toBe(0)
  })
})
