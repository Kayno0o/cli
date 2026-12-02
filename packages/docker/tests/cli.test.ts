import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'

const DC = new URL('../src/dc-cli.ts', import.meta.url).pathname

function runDc(args: string[], options: { cwd?: string, env?: Record<string, string | undefined> } = {}) {
  const proc = Bun.spawnSync([process.execPath, DC, ...args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env === undefined ? process.env : { ...process.env, ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
}

describe('dc unified cli', () => {
  test('prints version with --version and -v', () => {
    expect(runDc(['--version'])).toEqual({ code: 0, out: `${version}\n`, err: '' })
    expect(runDc(['-v'])).toEqual({ code: 0, out: `${version}\n`, err: '' })
  })

  test('prints styled help, KIT_HELP=json, and --plain output', () => {
    const help = runDc(['--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('list')
    expect(help.out).toContain('health')
    expect(help.out).toContain('logs')
    expect(help.out).toContain('env')
    expect(help.out).toContain('stats')
    expect(help.out).toContain('shell')
    expect(help.out).toContain('exec')
    expect(help.out).toContain('port')
    expect(help.out).toContain('ports')
    expect(help.out).not.toContain('formerly dlog')
    expect(help.out).not.toContain('formerly stack port')

    const jsonHelp = runDc(['--help'], { env: { KIT_HELP: 'json' } })

    expect(jsonHelp.code).toBe(0)
    expect(() => JSON.parse(jsonHelp.out) as unknown).not.toThrow()

    const plain = runDc(['--plain', 'port', 'hello'])

    expect(plain).toEqual({ code: 0, out: '13483\n', err: '' })
  })

  test('prints subcommand styled help for every command including shell, exec, and ls alias', () => {
    expect(runDc(['health', '--help']).out).toContain('dc health [service...]')
    expect(runDc(['logs', '--help']).out).toContain('dc logs [service...]')
    expect(runDc(['env', '--help']).out).toContain('dc env <service>')
    expect(runDc(['stats', '--help']).out).toContain('dc stats [service...]')
    expect(runDc(['port', '--help']).out).toContain('dc port <name>')
    expect(runDc(['ports', '--help']).out).toContain('dc ports [--json]')
    expect(runDc(['list', '--help']).out).toContain('dc list [service] [action]')
    expect(runDc(['ls', '--help']).out).toContain('dc list [service] [action]')

    const shellHelp = runDc(['shell', '--help'])

    expect(shellHelp.code).toBe(0)
    expect(shellHelp.out).toContain('dc shell [service]')
    expect(shellHelp.out).toContain('Usage:')
    expect(shellHelp.out).toContain('Options:')

    const execHelp = runDc(['exec', '--help'])

    expect(execHelp.code).toBe(0)
    expect(execHelp.out).toContain('dc exec [compose exec options] <service> <cmd...>')
    expect(execHelp.out).toContain('Usage:')
    expect(execHelp.out).toContain('Options:')
  })

  test('prints completions scripts and __complete candidates', () => {
    const fish = runDc(['--completions', 'fish'])

    expect(fish.code).toBe(0)
    expect(fish.out).toContain('__complete')

    const bash = runDc(['--completions', 'bash'])

    expect(bash.code).toBe(0)
    expect(bash.out).toContain('__complete')

    const completions = runDc(['__complete', ''])

    expect(completions.code).toBe(0)
    expect(completions.out).toContain('health\t')
    expect(completions.out).toContain('env\t')
    expect(completions.out).toContain('stats\t')
    expect(completions.out).toContain('shell\t')
    expect(completions.out).toContain('up\t')
  })

  test('routes compose passthrough commands to docker compose on the nearest stack', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-pass-'))
    const bin = join(dir, 'bin')
    const stub = join(bin, 'docker')

    try {
      mkdirSync(bin)
      mkdirSync(join(dir, '.git'))
      writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n')
      writeFileSync(stub, '#!/bin/sh\necho "DOCKER_STUB:$*"\n')
      chmodSync(stub, 0o755)

      const ran = runDc(['up', '-d', 'api'], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } })

      expect(ran.code).toBe(0)
      expect(ran.out.trim()).toBe('DOCKER_STUB:compose up -d api')

      const execRan = runDc(['exec', '-T', 'api', 'sh', '-c', 'echo hi'], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } })

      expect(execRan.code).toBe(0)
      expect(execRan.out.trim()).toBe('DOCKER_STUB:compose exec -T api sh -c echo hi')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('redacts secrets on both stdout and stderr via --masked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-mask-'))
    const secret = 'zq81vkw0pLm'

    try {
      writeFileSync(join(dir, '.env'), `DB_PASSWORD=${secret}\n`)

      const ran = runDc(['--masked', 'sh', '-c', `echo "out ${secret} ok"; echo "err ${secret} fail" >&2`], { cwd: dir })

      expect(ran.code).toBe(0)
      expect(ran.out).toContain('out')
      expect(ran.out).not.toContain(secret)
      expect(ran.err).toContain('err')
      expect(ran.err).not.toContain(secret)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
