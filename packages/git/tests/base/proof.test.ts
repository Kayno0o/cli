import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { beforeEach, describe, expect, test } from 'bun:test'

const temp = tempDirs()

const CLI = new URL('../../src/g.ts', import.meta.url).pathname

let repo = ''

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

  return result.stdout.toString().trim()
}

function proof(args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, 'proof', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

function file(name: string, text: string): void {
  mkdirSync(join(repo, name, '..'), { recursive: true })
  writeFileSync(join(repo, name), text)
}

// A test that prints what it checked, so the output of the failing side can be told.
function check(word: string): string[] {
  return ['--', `grep -q ${word} a.txt || { echo "missing ${word}"; exit 1; }`]
}

beforeEach(() => {
  repo = realpathSync(temp('proof-test-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  file('a.txt', 'second\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
})

describe('proof', () => {
  test('fails before and passes now: exit 0, with the output of the run before', () => {
    file('a.txt', 'fixed\n')
    const result = proof(check('fixed'))

    expect(result.code).toBe(0)
    expect(result.out).toBe(`fails at ${git('rev-parse', '--short=7', 'HEAD')}, passes now\n\nmissing fixed\n`)
  })

  test('passes before too: exit 1', () => {
    const result = proof(check('second'))

    expect(result.code).toBe(1)
    expect(result.out).toBe(`passes at ${git('rev-parse', '--short=7', 'HEAD')} too: it does not fail without the change\n`)
  })

  test('fails before and fails now: exit 1, with the output of the run now', () => {
    const result = proof(check('nothing'))

    expect(result.code).toBe(1)
    expect(result.out).toBe(`fails at ${git('rev-parse', '--short=7', 'HEAD')} and fails now too\n\nmissing nothing\n`)
  })

  test('passes before and fails now: exit 1, with the output of the run now', () => {
    file('a.txt', 'other\n')
    const result = proof(check('second'))

    expect(result.code).toBe(1)
    expect(result.out).toBe(`passes at ${git('rev-parse', '--short=7', 'HEAD')}, fails now\n\nmissing second\n`)
  })

  test('--ref picks the commit run before and --keep carries a new file there', () => {
    file('a.txt', 'third\n')
    git('commit', '-q', '-am', 'second')
    file('new.test.txt', 'new\n')
    const first = git('rev-parse', '--short=7', 'HEAD~1')
    const result = proof(['--ref', 'HEAD~1', '--keep', 'new.test.txt', '--', 'grep -q third a.txt && grep -q new new.test.txt || { echo "red"; exit 1; }'])

    expect(result.code).toBe(0)
    expect(result.out).toBe(`fails at ${first}, passes now\n\nred\n`)
  })

  test('--json prints the outcome and both runs', () => {
    file('a.txt', 'fixed\n')
    const result = proof(['--json', ...check('fixed')])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({
      outcome: 'proved',
      proved: true,
      ref: 'HEAD',
      sha: git('rev-parse', 'HEAD'),
      autoKept: [],
      before: { code: 1, output: 'missing fixed\n' },
      now: { code: 0, output: '' },
      runs: [{ code: 0 }],
    })
  })

  test('a missing command or a killed run is no test result: exit 2', () => {
    file('a.txt', 'fixed\n')

    expect(proof(['--', 'sh', '-c', 'exit 127']).code).toBe(2)
    expect(proof(['--', 'sh', '-c', 'kill -9 $$']).err).toContain('did not run properly')
  })

  test('exit 125 is no test result either', () => {
    expect(proof(['--', 'sh', '-c', 'exit 125']).err).toContain('did not run properly')
  })

  test('--timeout kills a hung run and says so: exit 2', () => {
    const started = Date.now()
    const result = proof(['--timeout', '1s', '--', 'sh', '-c', 'echo before; sleep 30'])

    expect(result.code).toBe(2)
    expect(result.err).toContain('ran past --timeout 1s')
    expect(result.err).toContain('before')
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(proof(['--timeout', 'soon', '--', 'true']).code).toBe(2)
  })

  test('folds a long output of the failing side', () => {
    file('a.txt', 'fixed\n')
    const result = proof(['--', 'sh', '-c', 'grep -q fixed a.txt || { seq 1 500; exit 1; }'])

    expect(result.code).toBe(0)
    expect(result.out).toContain('lines omitted')
    expect(result.out).not.toContain('\n250\n')
  })

  test('stops after an interrupt in the run before, never printing proved', async () => {
    const proc = Bun.spawn([process.execPath, CLI, 'proof', '--', 'sleep', '30'], { cwd: repo, stdout: 'pipe', stderr: 'pipe', detached: true })

    for (let i = 0; i < 100 && git('worktree', 'list').split('\n').length === 1; i++)
      await Bun.sleep(50)

    await Bun.sleep(200)
    proc.kill('SIGINT')

    expect(await proc.exited).toBe(130)
    expect(await new Response(proc.stdout).text()).not.toContain('passes now')
    expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  })

  test('exits 2 on no command, an unknown ref or a command that cannot start', () => {
    expect(proof([]).code).toBe(2)
    expect(proof(['--ref', 'nope', '--', 'true']).code).toBe(2)
    expect(proof(['--', 'no-such-binary-here']).code).toBe(2)
    expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  })
})

describe('proof --runs', () => {
  // Fails at HEAD, then passes on the first and third run now and fails on the second.
  const flaky = ['--', 'grep -q fixed a.txt && echo x >> count && test "$(wc -l < count)" -ne 2']

  test('fails when any of the runs now fails, reporting each run', () => {
    file('a.txt', 'fixed\n')
    const result = proof(['--runs', '3', ...flaky])

    expect(result.code).toBe(1)
    expect(result.out).toStartWith(`fails at ${git('rev-parse', '--short=7', 'HEAD')}, but 1 of 3 runs fail now\nnow: run 1 passed, run 2 failed (exit 1), run 3 passed\n`)
  })

  test('passes when every run passes, and one run is the default', () => {
    file('a.txt', 'fixed\n')

    expect(proof(['--runs', '3', ...check('fixed')])).toMatchObject({ code: 0, out: expect.stringContaining('passes now in 3 of 3 runs') })
    expect(proof(check('fixed')).out).not.toContain('run 1')
    expect(proof(['--runs', '0', ...check('fixed')]).code).toBe(2)
  })

  test('--json carries every run', () => {
    file('a.txt', 'fixed\n')
    const json = JSON.parse(proof(['--runs', '3', '--json', ...flaky]).out) as { outcome: string, runs: { code: number }[] }

    expect(json.outcome).toBe('flaky')
    expect(json.runs.map(run => run.code)).toEqual([0, 1, 0])
  })
})

describe('proof default ref', () => {
  test('on a branch ahead of origin/main the ref is the merge base, else HEAD', () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    expect(proof(check('second')).out).toContain('passes at')
    git('checkout', '-q', '-b', 'feat')
    file('a.txt', 'fixed\n')
    git('commit', '-q', '-am', 'fix')

    const result = proof(check('fixed'))

    expect(result.code).toBe(0)
    expect(result.out).toStartWith(`fails at ${git('rev-parse', '--short=7', 'origin/main')}, passes now`)
    expect(proof(['--ref', 'HEAD', ...check('fixed')]).code).toBe(1)
  })

  test('follows origin/HEAD when the default branch is not main', () => {
    git('update-ref', 'refs/remotes/origin/master', 'HEAD')
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master')
    git('checkout', '-q', '-b', 'feat')
    file('a.txt', 'fixed\n')
    git('commit', '-q', '-am', 'fix')

    expect(proof(check('fixed')).out).toStartWith(`fails at ${git('rev-parse', '--short=7', 'origin/master')}, passes now`)
  })

  test('defaults to HEAD when a feature branch has uncommitted changes, and auto-keeps untracked files referenced in the command', () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', '-b', 'feat')
    file('a.txt', 'committed\n')
    git('commit', '-q', '-am', 'feat commit')
    file('a.txt', 'dirty-fix\n')
    file('new.spec.txt', 'check-me\n')

    const result = proof(['--', 'sh', '-c', 'grep -q dirty-fix a.txt && grep -q check-me new.spec.txt'])

    expect(result.code).toBe(0)
    expect(result.err).toContain('working tree has uncommitted changes')
    expect(result.err).toContain('auto-kept new.spec.txt')
    expect(result.out).toStartWith(`fails at ${git('rev-parse', '--short=7', 'HEAD')}, passes now`)
  })

  test('--keep-new copies untracked files even when not named in the command', () => {
    file('a.txt', 'fixed\n')
    file('helper.txt', 'present\n')

    const result = proof(['--keep-new', '--', 'sh', '-c', 'test -f helper.txt && grep -q fixed a.txt'])

    expect(result.code).toBe(0)
    expect(result.err).toContain('auto-kept helper.txt')
  })
})

describe('base bisect', () => {
  test('finds the first commit where the command starts failing', () => {
    file('a.txt', 'v1\n')
    git('commit', '-q', '-am', 'c1')
    const good = git('rev-parse', 'HEAD')

    file('a.txt', 'v2\n')
    git('commit', '-q', '-am', 'c2')
    file('a.txt', 'broken\n')
    git('commit', '-q', '-am', 'c3-bad')
    const badSha = git('rev-parse', 'HEAD')

    file('a.txt', 'broken-still\n')
    git('commit', '-q', '-am', 'c4')

    const result = Bun.spawnSync([process.execPath, CLI, 'bisect', '--good', good, '--json', '--', 'sh', '-c', '! grep -q broken a.txt'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(result.exitCode).toBe(0)

    const parsed = JSON.parse(result.stdout.toString()) as { firstBad: { sha: string, subject: string }, tested: { sha: string, code: number }[] }

    expect(parsed.firstBad.sha).toBe(badSha)
    expect(parsed.firstBad.subject).toBe('c3-bad')
    expect(parsed.tested.length).toBeGreaterThanOrEqual(1)
  })

  test('defaults --good to the latest reachable tag and says which', () => {
    file('a.txt', 'v1\n')
    git('commit', '-q', '-am', 'c1')
    git('tag', 'v1.0.0')
    file('a.txt', 'broken\n')
    git('commit', '-q', '-am', 'c2-bad')

    const result = Bun.spawnSync([process.execPath, CLI, 'bisect', '--', 'sh', '-c', '! grep -q broken a.txt'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toContain('good: v1.0.0')
    expect(result.stdout.toString()).toContain('c2-bad')
  })

  test('skips a tag on the bad commit itself and takes the previous one', () => {
    file('a.txt', 'v1\n')
    git('commit', '-q', '-am', 'c1')
    git('tag', 'v1.0.0')
    file('a.txt', 'broken\n')
    git('commit', '-q', '-am', 'c2-bad')
    file('a.txt', 'broken-still\n')
    git('commit', '-q', '-am', 'c3-release')
    git('tag', 'v2.0.0')

    const result = Bun.spawnSync([process.execPath, CLI, 'bisect', '--', 'sh', '-c', '! grep -q broken a.txt'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toContain('good: v1.0.0')
    expect(result.stdout.toString()).toContain('c2-bad')
  })

  test('fails clearly when there is no tag and no default branch to start from', () => {
    const result = Bun.spawnSync([process.execPath, CLI, 'bisect', '--', 'true'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(result.exitCode).toBe(2)
    expect(result.stderr.toString()).toContain('--good')
  })

  test('--allow-container lifts the container refusal', () => {
    const refused = Bun.spawnSync([process.execPath, CLI, 'bisect', '--good', 'HEAD', '--', 'docker', 'exec', 'x', 'true'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(refused.stderr.toString()).toContain('--allow-container')

    const allowed = Bun.spawnSync([process.execPath, CLI, 'bisect', '--allow-container', '--good', 'HEAD', '--', 'docker', 'exec', 'x', 'true'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })

    expect(allowed.stderr.toString()).not.toContain('mounts the main checkout')
  })
})
