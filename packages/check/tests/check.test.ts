import { mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Exit } from '@kaynooo/cli-kit'
import * as errors from '@kaynooo/cli-kit/errors'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, spyOn, test } from 'bun:test'
import { check } from '../src/check'
import { MISE_FILES } from '../src/manifests'
import { discover } from '../src/steps'

const temp = tempDirs()

const RUNTIME = temp('check-runtime-')

process.env.XDG_RUNTIME_DIR = RUNTIME

const repo = (name: string) => new URL(`fixtures/repos/${name}`, import.meta.url).pathname

async function failure(run: Promise<number>): Promise<string> {
  try {
    await run
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }

  return ''
}

describe('discover', () => {
  test('package.json scripts, in step order, through bun run', async () => {
    const steps = await discover(repo('js'))

    expect(steps.map(step => step.command)).toEqual(['bun run check', 'bun run lint', 'bun run test'])
    expect(steps.every(step => step.source === 'package.json')).toBe(true)
  })

  test('a fmt:check or format:check script runs as the fmt step, after lint', async () => {
    const dir = temp('check-fmt-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'test': 'bun test', 'fmt': 'kay fmt', 'fmt:check': 'kay fmt --check', 'lint': 'eslint .' } }))
    expect(await discover(dir)).toEqual([{ name: 'lint', command: 'bun run lint', source: 'package.json' }, { name: 'fmt', command: 'bun run fmt:check', source: 'package.json' }, { name: 'test', command: 'bun run test', source: 'package.json' }])

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'format': 'prettier -w .', 'format:check': 'prettier -c .' } }))
    expect((await discover(dir)).map(step => `${step.name} ${step.command}`)).toEqual(['fmt bun run format:check'])
  })

  test('skips a script that calls this bin by name', async () => {
    expect((await discover(repo('self'))).map(step => step.name)).toEqual(['lint'])
  })

  test.skipIf(Bun.which('just') === null)('a Justfile\'s recipes that need no argument', async () => {
    expect(await discover(repo('just'))).toEqual([{ name: 'lint', command: 'just lint', source: 'Justfile' }, { name: 'test', command: 'just test', source: 'Justfile' }])
  })

  test.skipIf(Bun.which('just') === null)('recipes with @ or parameters are found, those needing an argument or private are not', async () => {
    const dir = temp('check-just-')

    writeFileSync(join(dir, 'Justfile'), '@test:\n  true\n\nlint *args:\n  true\n\ncheck:\n  true\n\n[private]\ntypecheck:\n  true\n')
    expect((await discover(dir)).map(step => step.name)).toEqual(['check', 'lint', 'test'])

    writeFileSync(join(dir, 'Justfile'), 'lint target:\n  true\n\ntest +files:\n  true\n')
    expect(await discover(dir)).toEqual([])
  })

  test('reads GNUmakefile, then makefile, then Makefile, as make does', async () => {
    const dir = temp('check-make-')

    writeFileSync(join(dir, 'Makefile'), 'lint:\n\ttrue\n')
    writeFileSync(join(dir, 'GNUmakefile'), 'test:\n\ttrue\n')
    expect((await discover(dir)).map(step => step.name)).toEqual(['test'])
  })

  test.skipIf(Bun.which('just') === null)('a Justfile or Makefile check wins over a package.json check, the other steps keeping theirs', async () => {
    const dir = temp('check-runner-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'tsc', lint: 'eslint .' } }))
    writeFileSync(join(dir, 'Makefile'), 'check:\n\ttrue\n')
    expect((await discover(dir)).map(step => step.command)).toEqual(['make check', 'bun run lint'])

    writeFileSync(join(dir, 'justfile'), 'check:\n  true\n\nlint:\n  true\n')
    expect((await discover(dir)).map(step => step.command)).toEqual(['just check', 'bun run lint'])
  })

  test('composer.json scripts, even as an array', async () => {
    expect((await discover(repo('composer'))).map(step => step.command)).toEqual(['composer run lint', 'composer run test'])
  })

  test('a Makefile\'s targets', async () => {
    expect(await discover(repo('make'))).toEqual([{ name: 'test', command: 'make test', source: 'Makefile' }])
  })

  test('nothing in a folder without a manifest', async () => {
    expect(await discover(new URL('fixtures', import.meta.url).pathname)).toEqual([])
  })
})

describe('check', () => {
  test('--list prints the steps without running them', async () => {
    const { result, out } = await capture(async () => check(['--list'], repo('composer')))

    expect(result).toBe(0)
    expect(out).toContain('lint  composer run lint  composer.json')
  })

  test('one line per passing step, the failure of a failing one, and a failing exit code', async () => {
    const { result, out } = await capture(async () => check([], repo('js')))
    const lines = out.split('\n')

    expect(result).toBe(1)

    expect(lines[0]).toMatch(/^ok {4}check {2}\d+\.\ds {2}\S+check\.log$/)
    expect(lines[1]).toMatch(/^FAIL {2}lint {3}\d+\.\ds {2}bun run lint {2}\S+lint\.log$/)
    expect(lines[2]).toBe('  src/a.ts:1:7: bad (TS2322)')
    expect(lines[3]).toStartWith('ok    test')
  })

  test('--json prints each step\'s outcome, structured errors and what failed under a failing one', async () => {
    const { result, out } = await capture(async () => check(['--json'], repo('js')))
    const outcomes = JSON.parse(out) as { name: string, ok: boolean, log: string, failed?: string, errors?: { file: string, rule?: string }[] }[]

    expect(result).toBe(1)
    expect(outcomes.map(outcome => [outcome.name, outcome.ok, outcome.failed])).toEqual([['check', true, undefined], ['lint', false, 'src/a.ts:1:7: bad (TS2322)'], ['test', true, undefined]])
    expect(outcomes[1]?.errors).toEqual([expect.objectContaining({ file: 'src/a.ts', line: 1, column: 7, rule: 'TS2322', message: 'bad' })])
    expect(outcomes[0]?.log).toEndWith('check.log')
    expect((JSON.parse((await capture(async () => check(['--list', '--json'], repo('just')))).out) as { name: string }[]).map(step => step.name)).toEqual(['lint', 'test'])
  })

  test('saves each step\'s full output to the file it prints', async () => {
    const { out } = await capture(async () => check(['--only', 'check'], repo('js')))
    const path = out.slice(0, out.indexOf('\n')).split('  ').at(-1) ?? ''

    expect(await Bun.file(path).text()).toContain('types fine')
  })

  test('--only picks steps and exits 0 when they pass', async () => {
    const { result, out } = await capture(async () => check(['--only', 'check,test'], repo('js')))

    expect(result).toBe(0)
    expect(out.trimEnd().split('\n')).toHaveLength(2)
  })

  test('--quiet prints nothing for passing steps and nothing at all when all pass', async () => {
    const failing = await capture(async () => check(['--quiet'], repo('js')))

    expect(failing.result).toBe(1)
    expect(failing.out).not.toContain('ok ')
    expect(failing.out).toContain('FAIL  lint')
    expect(failing.out).toContain('1 failed')

    const passing = await capture(async () => check(['-q', '--only', 'check,test'], repo('js')))

    expect(passing.result).toBe(0)
    expect(passing.out).toBe('')
  })

  test('--slot runs each step through the slot bin, and runs unqueued with a warning when there is none', async () => {
    const bin = temp('check-slot-')
    const calls = join(bin, 'calls')
    const path = process.env.PATH

    writeFileSync(join(bin, 'slot'), `#!/bin/sh\necho "$@" >> ${calls}\nshift\nexec "$@"\n`, { mode: 0o755 })

    try {
      process.env.PATH = `${bin}:${path}`

      const { result } = await capture(async () => check(['--slot', '--only', 'check,test'], repo('js')))

      expect(result).toBe(0)
      expect((await Bun.file(calls).text()).trim().split('\n')).toEqual(['-- sh -c bun run check', '-- sh -c bun run test'])

      const bare = temp('check-slot-missing-')

      symlinkSync(process.execPath, join(bare, 'bun'))
      process.env.PATH = `${bare}:/usr/bin:/bin`

      const missing = await capture(async () => check(['--slot', '--only', 'check'], repo('js')))

      expect(missing.result).toBe(0)
      expect(missing.err).toContain('slot bin not found, running unqueued: bun install -g @kaynooo/cli-wait')
      expect(await failure(check(['--lock', 'db', '--only', 'check'], repo('js')))).toContain('--lock needs the slot bin')
    }
    finally {
      process.env.PATH = path
    }
  })

  test('steps go through slot by default when the bin is there, and --no-slot skips it', async () => {
    const bin = temp('check-slot-default-')
    const calls = join(bin, 'calls')
    const path = process.env.PATH

    writeFileSync(join(bin, 'slot'), `#!/bin/sh\necho "$@" >> ${calls}\nshift\nexec "$@"\n`, { mode: 0o755 })

    try {
      process.env.PATH = `${bin}:${path}`

      expect((await capture(async () => check(['--only', 'check,test'], repo('js')))).result).toBe(0)
      expect((await Bun.file(calls).text()).trim().split('\n')).toEqual(['-- sh -c bun run check', '-- sh -c bun run test'])

      writeFileSync(calls, '')
      expect((await capture(async () => check(['--no-slot', '--only', 'check'], repo('js')))).result).toBe(0)
      expect(await Bun.file(calls).text()).toBe('')
      expect(await failure(check(['--slot', '--no-slot'], repo('js')))).toContain('exclude each other')

      const bare = temp('check-no-slot-bin-')

      symlinkSync(process.execPath, join(bare, 'bun'))
      process.env.PATH = `${bare}:/usr/bin:/bin`
      expect((await capture(async () => check(['--only', 'check'], repo('js')))).result).toBe(0)
    }
    finally {
      process.env.PATH = path
    }
  })

  test('--parallel runs the steps at once and prints them in step order', async () => {
    const dir = temp('check-parallel-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'sleep 1.5; echo slow', lint: 'echo bad; exit 1', test: 'sleep 1.5; echo also slow' } }))

    const started = Date.now()
    const { result, out } = await capture(async () => check(['--parallel'], dir))

    expect(Date.now() - started).toBeLessThan(2800)
    expect(result).toBe(1)
    expect(out.indexOf('check')).toBeLessThan(out.indexOf('FAIL  lint'))
    expect(out.indexOf('FAIL  lint')).toBeLessThan(out.indexOf('test', out.indexOf('FAIL  lint')))
    expect(await failure(check(['--fix', '--parallel'], dir))).toContain('--parallel does not apply to --fix')
  })

  test('--only with a step the repo lacks fails with the steps found', async () => {
    expect(await failure(check(['--only', 'test,nope'], repo('make')))).toContain('no nope step here, found test')
  })

  test('--timeout is validated before --list', async () => {
    expect(await failure(check(['--list', '--timeout', 'bad'], repo('js')))).toContain('--timeout')
  })

  test('a malformed package.json fails with an Exit, not a stack', async () => {
    const dir = temp('check-broken-')

    writeFileSync(join(dir, 'package.json'), '{ nope')

    try {
      await check(['--list'], dir)
    }
    catch (error) {
      expect(error).toBeInstanceOf(Exit)
    }
  })

  test('--only with no step name left fails instead of passing silently', async () => {
    expect(await failure(check(['--only', ''], repo('js')))).toContain('--only names no step')
    expect(await failure(check(['--only', ','], repo('js')))).toContain('--only names no step')
  })

  test('--timeout ends a step and what it started, and exits 2', async () => {
    const dir = temp('check-timeout-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'sleep 30 & wait' } }))

    const started = Date.now()
    const { result, out } = await capture(async () => check(['--timeout', '1s'], dir))

    expect(result).toBe(2)
    expect(out).toContain('TIME  test')
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  test('keeps the logs in a private folder of the user\'s own, one per run', async () => {
    const { out } = await capture(async () => check(['--only', 'check'], repo('js')))
    const path = out.slice(0, out.indexOf('\n')).split('  ').at(-1) ?? ''

    expect(path.startsWith(RUNTIME)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
  })

  test('a folder without steps fails', async () => {
    expect(await failure(check([], new URL('fixtures', import.meta.url).pathname))).toContain('no check, typecheck, lint, fmt, test step')
  })
})

describe('check --fix', () => {
  test('--only names fixers, and the step-only options are refused', async () => {
    const dir = temp('check-fix-only-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'lint:fix': 'true' } }))
    expect(await failure(check(['--fix', '--only', 'lint'], dir))).toContain('no lint fixer here, found lint:fix')
    expect(await failure(check(['--fix', '--changed'], dir))).toContain('--changed')
    expect(await failure(check(['--fix', '--failed'], dir))).toContain('--failed')
  })
})

describe('check --failed', () => {
  test('re-runs only the steps that failed in the last run', async () => {
    await capture(async () => check([], repo('js')))

    const { result, out } = await capture(async () => check(['--failed'], repo('js')))

    expect(result).toBe(1)
    expect(out).toContain('FAIL  lint')
    expect(out).not.toContain('ok    check')
    expect(out).not.toContain('ok    test')
  })

  test('still knows what failed after a partial run that passed', async () => {
    await capture(async () => check([], repo('js')))
    await capture(async () => check(['--only', 'test'], repo('js')))

    const { out } = await capture(async () => check(['--failed'], repo('js')))

    expect(out).toContain('FAIL  lint')
  })

  test('fails with usage when no run failed', async () => {
    const dir = temp('check-failed-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'true' } }))
    expect(await failure(check(['--failed'], dir))).toContain('no failed step in the last run')
    await capture(async () => check([], dir))
    expect(await failure(check(['--failed'], dir))).toContain('no failed step in the last run')
  })
})

describe('check multi-runner, workspaces, config, fail-fast, retry', () => {
  test('detects lockfile package manager (pnpm/yarn/npm), Deno, Taskfile, Go, Rust, Python', async () => {
    const pnpm = temp('check-pnpm-')

    writeFileSync(join(pnpm, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(join(pnpm, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint', test: 'vitest run' } }))
    expect((await discover(pnpm)).map(step => step.command)).toEqual(['pnpm run lint', 'pnpm run test'])

    const goDir = temp('check-go-')

    writeFileSync(join(goDir, 'go.mod'), 'module example.com/app\n')
    expect((await discover(goDir)).map(step => [step.name, step.command])).toEqual([['lint', 'go vet ./...'], ['test', 'go test ./...']])

    const rustDir = temp('check-rust-')

    writeFileSync(join(rustDir, 'Cargo.toml'), '[package]\nname = "app"\n')
    expect((await discover(rustDir)).map(step => step.name)).toEqual(['check', 'lint', 'fmt', 'test'])

    const pyDir = temp('check-py-')

    writeFileSync(join(pyDir, 'uv.lock'), '')
    writeFileSync(join(pyDir, 'pyproject.toml'), '[tool.ruff]\n[tool.pytest.ini_options]\n')
    expect((await discover(pyDir)).map(step => [step.name, step.command])).toEqual([
      ['lint', 'uv run ruff check .'],
      ['fmt', 'uv run ruff format --check .'],
      ['test', 'uv run pytest'],
    ])

    const denoDir = temp('check-deno-')

    writeFileSync(join(denoDir, 'deno.json'), JSON.stringify({ tasks: { check: 'deno check', test: 'deno test' } }))
    expect((await discover(denoDir)).map(step => step.command)).toEqual(['deno task check', 'deno task test'])
  })

  test('discovers monorepo workspaces and accepts positional workspace targets', async () => {
    const root = temp('check-ws-')

    writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(root, 'packages/alpha'), { recursive: true })
    mkdirSync(join(root, 'packages/beta'), { recursive: true })
    writeFileSync(join(root, 'packages/alpha/package.json'), JSON.stringify({ name: '@demo/alpha', scripts: { lint: 'true' } }))
    writeFileSync(join(root, 'packages/beta/package.json'), JSON.stringify({ name: '@demo/beta', scripts: { test: 'true' } }))

    const all = JSON.parse((await capture(async () => check(['--list', '--json'], root))).out) as { name: string }[]

    expect(all.map(step => step.name)).toEqual(['packages/alpha/lint', 'packages/beta/test'])

    const one = JSON.parse((await capture(async () => check(['alpha', '--list', '--json'], root))).out) as { name: string }[]

    expect(one.map(step => step.name)).toEqual(['packages/alpha/lint'])
  })

  test('.checkrc.json overrides and disables steps', async () => {
    const dir = temp('check-rc-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'false', test: 'true' } }))
    writeFileSync(join(dir, '.checkrc.json'), JSON.stringify({ steps: { lint: null, custom: 'echo ok' } }))

    const steps = await discover(dir)

    expect(steps.map(step => [step.name, step.command])).toEqual([['test', 'bun run test'], ['custom', 'echo ok']])
  })

  test('--fail-fast stops after the first failure, and --retry retries a flaky step', async () => {
    const dir = temp('check-ff-')
    const counter = join(dir, 'count')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: {
        check: 'exit 1',
        lint: 'echo lint-ran',
        test: `if [ -f ${counter} ]; then exit 0; else touch ${counter}; exit 1; fi`,
      },
    }))

    const ff = await capture(async () => check(['--no-slot', '-x', '--only', 'check,lint'], dir))

    expect(ff.result).toBe(1)
    expect(ff.out).toContain('FAIL  check')
    expect(ff.out).not.toContain('lint')

    const retried = await capture(async () => check(['--no-slot', '--retry', '1', '--only', 'test'], dir))

    expect(retried.result).toBe(0)
    expect(retried.out).toContain('ok    test')
  })

  test('Makefile discovery follows includes and ignores variable assignments and define blocks', async () => {
    const dir = temp('check-make-inc-')

    mkdirSync(join(dir, 'mk'), { recursive: true })
    writeFileSync(join(dir, 'Makefile'), [
      'IMAGE = registry:5000/app',
      'define HELP',
      'check: not a target',
      'endef',
      '-include mk/*.mk missing.mk',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'mk/ci.mk'), 'lint:\n\ttrue\n\ntest:\n\ttrue\n')

    const steps = await discover(dir)

    expect(steps.map(step => [step.name, step.command])).toEqual([['lint', 'make lint'], ['test', 'make test']])
    expect(MISE_FILES).toHaveLength(10)
    expect(MISE_FILES).toContain('.mise-tasks')
    expect(MISE_FILES).toContain('.config/mise')
  })

  test('--no-parallel overrides parallel: true in .checkrc.json and conflicts with --parallel', async () => {
    const dir = temp('check-no-parallel-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'sleep 0.3; echo first', test: 'sleep 0.3; echo second' } }))
    writeFileSync(join(dir, '.checkrc.json'), JSON.stringify({ parallel: true }))

    const started = Date.now()
    const { result } = await capture(async () => check(['--no-slot', '--no-parallel'], dir))

    expect(result).toBe(0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(550)
    expect(await failure(check(['--parallel', '--no-parallel'], dir))).toContain('exclude each other')
    expect(await failure(check(['--fix', '--no-parallel'], dir))).toContain('--no-parallel does not apply to --fix')
    expect(await failure(check(['--fix', '--no-slot'], dir))).toContain('--no-slot does not apply to --fix')
  })

  test('parseErrors is called only once per failing step', async () => {
    const spy = spyOn(errors, 'parseErrors')

    try {
      const { result } = await capture(async () => check(['--no-slot', '--only', 'lint'], repo('js')))

      expect(result).toBe(1)
      expect(spy).toHaveBeenCalledTimes(1)
    }
    finally {
      spy.mockRestore()
    }
  })

  test('--watch --json emits NDJSON without prose watching line', async () => {
    const dir = temp('check-watch-json-')
    const cli = new URL('../src/cli.ts', import.meta.url).pathname

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'echo ok' } }))
    writeFileSync(join(dir, 'index.ts'), 'export const v = 1\n')

    const proc = Bun.spawn([process.execPath, cli, '--watch', '--json', '--no-slot'], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME, NO_COLOR: '1' },
    })

    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const lines: string[] = []
    let onLine: (() => void) | undefined

    const pump = (async () => {
      for (;;) {
        const next = await reader.read()

        if (next.done)
          break

        buffer += decoder.decode(next.value, { stream: true })

        for (;;) {
          const nl = buffer.indexOf('\n')

          if (nl === -1)
            break

          const line = buffer.slice(0, nl).trim()

          buffer = buffer.slice(nl + 1)

          if (line !== '') {
            lines.push(line)
            onLine?.()
          }
        }
      }
    })()

    const waitForLines = async (count: number) => {
      while (lines.length < count) {
        await new Promise<void>((resolve) => {
          onLine = resolve
        })
      }
    }

    try {
      await waitForLines(1)
      // Give fs.watch a moment to attach after the initial run finishes.
      await Bun.sleep(100)
      writeFileSync(join(dir, 'index.ts'), 'export const v = 2\n')
      await waitForLines(2)
    }
    finally {
      proc.kill('SIGTERM')
      await proc.exited
      await pump
      reader.releaseLock()
    }

    expect(lines.length).toBeGreaterThanOrEqual(2)

    for (const line of lines) {
      expect(line).not.toContain('watching for changes')

      const parsed = JSON.parse(line) as { name: string, ok: boolean }[]

      expect(parsed).toHaveLength(1)
      expect(parsed[0]?.name).toBe('check')
      expect(parsed[0]?.ok).toBe(true)
    }
  })
})
