import type { Description } from '@kaynooo/cli-kit'
import process from 'node:process'
import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const COMMANDS = ['ls', 'health', 'status', 'logs', 'timers', 'start', 'stop', 'restart', 'reload'] as const
const ALLOWED_EXITS = new Set([0, 1, 2, 124, 125, 126, 127])

function run(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1', ...extraEnv },
  })

  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  }
}

test('svc prints its version', () => {
  const res = run(['--version'])

  expect(res.code).toBe(0)
  expect(res.out.trim()).toBe(version)
})

test('svc describes itself for KIT_HELP=json', () => {
  const res = run(['--help'], { KIT_HELP: 'json' })

  expect(res.code).toBe(0)
  const described = JSON.parse(res.out) as Description

  expect(described.summary).not.toBe('')
  expect(described.replaces ?? '').not.toBe('')
  expect(described.examples.length).toBeGreaterThanOrEqual(2)
  expect(described.examples.every(({ line }) => line.includes('svc'))).toBe(true)
})

test('svc answers __complete cleanly', () => {
  const res = run(['__complete', ''])

  expect(res.code).toBe(0)
  expect(res.err).toBe('')
  expect(res.out).toContain('ls')
  expect(res.out).toContain('health')
  expect(res.out).toContain('status')
  expect(res.out).toContain('logs')
  expect(res.out).toContain('timers')
  expect(res.out).toContain('restart')
})

describe.each(COMMANDS)('svc %s', (command) => {
  test('answers --help with exit 0 and declares valid exit codes', () => {
    const res = run([command, '--help'])

    expect(res.code).toBe(0)
    expect(res.out).toContain(`svc ${command}`)
    expect(res.out).toMatch(/^(?:Exits(?::| )|Exit codes:)/m)

    const exitsSection = (/^(?:Exits(?::| )|Exit codes: ).*(?:\n.+)*/m).exec(res.out)?.[0] ?? ''
    const codes = [...exitsSection.matchAll(/(?<![\w-])(\d{1,3})(?= [a-z]|,| {2})/g)].map(match => Number(match[1]))

    expect(codes.length).toBeGreaterThan(0)
    expect(codes.every(code => ALLOWED_EXITS.has(code))).toBe(true)
    expect(codes).toContain(2)
  })

  test('answers an unknown option with exit 2', () => {
    const res = run([command, '--no-such-option-for-svc-test'])

    expect(res.code).toBe(2)
  })
})

describe('usage validation and dry-run end-to-end', () => {
  test('rejects conflicting --user and --system flags with exit 2', () => {
    const res = run(['ls', '--user', '--system'])

    expect(res.code).toBe(2)
    expect(res.err).toContain('cannot be used with')
  })

  test('rejects conflicting --follow and --json on svc logs with exit 2', () => {
    const res = run(['logs', 'api', '--follow', '--json'])

    expect(res.code).toBe(2)
  })

  test('rejects invalid regex on ls and logs with exit 2', () => {
    expect(run(['ls', '[unclosed']).code).toBe(2)
    expect(run(['logs', 'api', '--grep', '[unclosed']).code).toBe(2)
  })

  test('executes svc restart --dry-run without touching host systemd', () => {
    const res = run(['restart', 'demo.service', '--dry-run', '--json'])

    expect(res.code).toBe(0)
    const parsed = JSON.parse(res.out) as { action: string, dryRun: boolean, command: string[] }

    expect(parsed.action).toBe('restart')
    expect(parsed.dryRun).toBe(true)
    expect(parsed.command).toEqual(['systemctl', '--user', '--no-pager', 'restart', '--', 'demo.service'])
  })
})
