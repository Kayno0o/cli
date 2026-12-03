import type { Description } from '@kaynooo/cli-kit'
import type { RunReport } from '../src/schema'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname

function exec(args: string[], env: Record<string, string | undefined> = {}): { code: number, out: string, err: string } {
  const proc = Bun.spawnSync([process.execPath, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1', ...env },
  })

  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  }
}

describe('bench CLI contract', () => {
  test('top-level --help and KIT_HELP=json describe bench properly', () => {
    const help = exec(['--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('run')
    expect(help.out).toContain('compare')
    expect(help.out).toContain('http')
    expect(help.out).toContain('diff')

    const jsonHelp = exec(['--help'], { KIT_HELP: 'json' })

    expect(jsonHelp.code).toBe(0)

    const described = JSON.parse(jsonHelp.out) as Description

    expect(described.summary).not.toBe('')
    expect(described.replaces ?? '').not.toBe('')
    expect(described.examples.length).toBeGreaterThanOrEqual(2)
    expect(described.examples.every(example => example.line.includes('bench'))).toBe(true)
  })

  test('every subcommand answers --help with 0 and unknown options with 2', () => {
    for (const sub of ['run', 'compare', 'http', 'diff']) {
      const help = exec([sub, '--help'])

      expect(help.code).toBe(0)
      expect(help.out).toContain('Exit codes:')

      const unknown = exec([sub, '--no-such-flag'])

      expect(unknown.code).toBe(2)
    }
  })

  test('defaultCommand routes `bench -n 2 -w 0 -- true` to run', () => {
    const res = exec(['-n', '2', '-w', '0', '--json', '--', 'true'])

    expect(res.code).toBe(0)

    const parsed = JSON.parse(res.out) as RunReport

    expect(parsed.kind).toBe('run')
    expect(parsed.benchmarks[0]!.stats.runs).toBe(2)
  })

  test('defaultCommand routes `bench -- true` to run', () => {
    const res = exec(['--', 'true'])

    expect(res.code).toBe(0)
    expect(res.out).toContain('Median')
  })
})
