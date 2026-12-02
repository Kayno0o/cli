import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { version } from '../package.json'

const J = new URL('../src/j-cli.ts', import.meta.url).pathname
let root = ''
let cache = ''

function j(...args: string[]) {
  return jWith(args)
}

function jWith(args: string[], options: { cwd?: string, env?: Record<string, string | undefined> } = {}) {
  const proc = Bun.spawnSync([process.execPath, J, ...args], {
    cwd: options.cwd ?? root,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env: { ...process.env, NO_COLOR: '1', XDG_CACHE_HOME: cache, ...options.env },
  })

  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'j-cli-'))
  cache = mkdtempSync(join(tmpdir(), 'j-cache-'))
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, 'Makefile'), 'greet: ## Say hi\n\t@echo hi $(WHO)\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { echo: 'echo from-package', greet: 'echo package' } }))
  writeFileSync(join(root, 'bun.lock'), '')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(cache, { recursive: true, force: true })
})

describe('j', () => {
  test('prints its version and its usage', () => {
    expect(j('--version').out.trim()).toBe(version)
    expect(j('--help').out).toContain('j [name] [args...]')
  })

  test('lists what can run without a terminal, and as JSON', () => {
    const listing = j()

    expect(listing.code).toBe(0)
    expect(listing.out).toContain('Say hi')
    expect((JSON.parse(j('--json').out) as { id: string }[]).map(entry => entry.id)).toEqual(['make:greet', 'bun:echo', 'bun:greet'])
  })

  test('runs a name with its arguments, and the last one again', () => {
    expect(j('echo', 'more').out).toBe('from-package more\n')
    expect(j('-').out).toBe('from-package more\n')
  })

  test('refuses a name several runners share without a terminal, and an unknown one', () => {
    expect(j('greet')).toMatchObject({ code: 1 })
    expect(j('greet').err).toContain('make:greet, bun:greet')
    expect(j('bun:greet').out).toBe('package\n')
    expect(j('ech').err).toContain('did you mean echo?')
  })

  test('prints --names, --list and --emit', () => {
    expect(j('--names').out).toBe('greet\tmake, bun\nmake:greet\tSay hi\nbun:greet\tbun\necho\tbun\n')
    expect(JSON.parse(j('--list').out)).toEqual([
      { label: 'bun greet', hint: '', typed: 'bun:greet', preview: ['--show', 'package', '.', 'greet'], editsTyped: true },
      { label: 'bun echo', hint: '', typed: 'echo', preview: ['--show', 'package', '.', 'echo'], editsTyped: true },
      { label: 'make greet', hint: 'Say hi', typed: 'make:greet', preview: ['--show', 'make', '.', 'greet'], editsTyped: true },
    ])
    expect(j('--emit', 'bun:echo', 'x').out).toBe('run\necho\nbun:echo\n=bun\n=run\n=echo\n+x\n')
    expect(j('--emit').code).toBe(1)
  })

  test('completes the names found here, and the last run again', () => {
    expect(j('__complete', '').out).toBe('greet\tmake, bun\nmake:greet\tSay hi\nbun:greet\tbun\necho\tbun\n-\tthe last one again, with its arguments\n')
  })

  test('shows the body of a target', () => {
    expect(j('--show', 'make', '.', 'greet').out).toContain('$ make greet')
  })

  test('--list does not leak raw term-pick protocol to humans, agents, or --json, while keeping piped term-pick intact', () => {
    const human = jWith(['--list'], { env: { KIT_MODE: 'terminal' } })

    expect(human.code).toBe(0)
    expect(human.out).toContain('Say hi')
    expect(human.out).not.toContain('"editsTyped"')

    const agent = jWith(['--list'], { env: { KIT_MODE: 'agent' } })

    expect(agent.code).toBe(0)
    expect(agent.out).toContain('Say hi')
    expect(agent.out).not.toContain('"editsTyped"')

    const shortList = j('-l')

    expect(shortList.code).toBe(0)
    expect(shortList.out).toContain('Say hi')
    expect(shortList.out).not.toContain('"editsTyped"')

    const asJson = j('--list', '--json')

    expect(asJson.code).toBe(0)
    expect((JSON.parse(asJson.out) as { id: string }[]).map(entry => entry.id)).toEqual(['make:greet', 'bun:echo', 'bun:greet'])
  })

  test('j - honors --in, --host, --plain and trailing args after -', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'j-last-flags-'))
    const bin = mkdtempSync(join(tmpdir(), 'j-fake-docker-'))
    const calls = join(bin, 'calls')

    try {
      mkdirSync(join(dir, '.git'))
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { echo: 'echo ran' } }))
      writeFileSync(join(dir, 'bun.lock'), '')
      writeFileSync(join(dir, 'compose.yml'), 'services:\n  app:\n    image: oven/bun:1\n    volumes:\n      - .:/app\n  other:\n    image: oven/bun:1\n    volumes:\n      - .:/app\n')
      writeFileSync(join(bin, 'docker'), [
        '#!/bin/sh',
        `echo "$*" >> ${calls}`,
        'if [ "$2" = ps ]; then printf "app\\nother\\n"; exit 0; fi',
        'if [ "$2" != exec ]; then exit 1; fi',
        'shift 2',
        'while true; do',
        '  case "$1" in',
        '    -T) shift;;',
        '    -w) shift 2;;',
        '    -e) shift 2;;',
        '    *) break;;',
        '  esac',
        'done',
        'shift',
        `cd ${dir}`,
        'exec "$@"',
        '',
      ].join('\n'))
      chmodSync(join(bin, 'docker'), 0o755)
      writeFileSync(calls, '')

      const env = { PATH: `${bin}:${process.env.PATH}` }

      expect(jWith(['--host', 'echo', 'one'], { cwd: dir, env }).out).toBe('ran one\n')
      expect(await Bun.file(calls).text()).toBe('')

      const inApp = jWith(['-', '--in', 'app', 'two'], { cwd: dir, env })

      expect(inApp.code).toBe(0)
      expect(inApp.out).toBe('ran one two\n')
      expect(await Bun.file(calls).text()).toContain('compose exec -T -w /app -e NO_COLOR=1 -e FORCE_COLOR=0 app bun run echo one two')

      const leadingIn = jWith(['--in', 'other', '-'], { cwd: dir, env })

      expect(leadingIn.code).toBe(0)
      expect(await Bun.file(calls).text()).toContain('other bun run echo one')

      const hostAgain = jWith(['-', '--host', '--plain'], { cwd: dir, env })

      expect(hostAgain.code).toBe(0)
      expect(hostAgain.out).toBe('ran one two\n')

      const literal = jWith(['-', '--host', '--', '--in', 'app'], { cwd: dir, env })

      expect(literal.code).toBe(0)
      expect(literal.out).toBe('ran one two --in app\n')

      const unknownService = jWith(['-', '--in', 'nope'], { cwd: dir, env })

      expect(unknownService.code).not.toBe(0)
      expect(unknownService.err).toContain('no such service')

      const conflict = jWith(['-', '--in', 'app', '--host'], { cwd: dir, env })

      expect(conflict.code).not.toBe(0)
      expect(conflict.err).toContain('exclude each other')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
