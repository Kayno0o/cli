import type { Description } from '@kaynooo/cli-kit'
import type { RunReport } from '../src/schema'
import { onTerminal } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname

function exec(args: string[], env: Record<string, string | undefined> = {}): { code: number, out: string, err: string } {
  const proc = Bun.spawnSync([process.execPath, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1', ...env },
  })

  return {
    code: proc.exitCode ?? 1,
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
    expect(res.out).toContain('median')
  })
})

describe('bench run output', () => {
  const quick = ['-n', '3', '-w', '0']

  test('prints a compact time and memory block, with no sparkline and no distribution', () => {
    const res = exec([...quick, '--', 'sleep 0.02'], { KIT_MODE: 'pipe' })
    const lines = res.out.trimEnd().split('\n')

    expect(res.code).toBe(0)
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe('sleep 0.02 · 3 runs')
    expect(lines[1]).toContain('mean')
    expect(lines[1]).toContain('σ')
    expect(lines[2]).toMatch(/^time\s+\d+\.\d ms\s+±\s+\d+\.\d ms\s+\d+\.\d ms\s+…\s+\d+\.\d ms/)
    expect(lines[3]).toMatch(/^memory\s+≤ \d+\.\d MiB$/)
    expect(res.out).not.toContain('Samples')
    expect(res.out).not.toContain('Distribution')
  })

  test.skipIf(Bun.which('python3') === null)('prints the memory of a command larger than the launcher as a figure', () => {
    const res = exec([...quick, '--', 'bun -e 1'], { KIT_MODE: 'pipe' })

    expect(res.out.trimEnd().split('\n')[3]).toMatch(/^memory\s+\d+\.\d MiB\s+±\s+\d+\.\d MiB\s+\d+\.\d MiB\s+…\s+\d+\.\d MiB/)
  })

  test('prints plain tab-separated rows for an agent, with no separator glyphs', () => {
    const res = exec([...quick, '--', 'true'], { KIT_MODE: 'agent' })
    const rows = res.out.trimEnd().split('\n').map(line => line.split('\t'))

    expect(rows).toHaveLength(3)
    expect(rows[0]).toEqual(['command', 'metric', 'runs', 'mean', 'stddev', 'min', 'max', 'median', 'p95'])
    expect(rows[1]!.slice(0, 3)).toEqual(['true', 'time', '3'])
    expect(rows[2]!.slice(0, 3)).toEqual(['true', 'memory', '3'])
    expect(new Set(rows.map(row => row.length)).size).toBe(1)
    expect(res.out).not.toContain('±')
  })

  test('shows the distribution and a sparkline that fits the width only behind --histogram', () => {
    const res = exec(['-n', '150', '-w', '0', '--histogram', '--', 'true'], { KIT_MODE: 'pipe' })
    const widest = Math.max(...res.out.split('\n').map(line => Bun.stringWidth(line)))

    expect(res.out).toContain('Samples')
    expect(res.out).toContain('Distribution')
    expect(widest).toBeLessThanOrEqual(80)
  })

  test('ends several commands with a fastest-first summary', () => {
    const res = exec(['-n', '5', '-w', '0', '--cmd', 'sleep 0.3', '--cmd', 'sleep 0.01'], { KIT_MODE: 'pipe' })

    expect(res.out).toMatch(/Summary\n {2}sleep 0\.01 ran \d+\.\d\d ± \d+\.\d\d times faster than sleep 0\.3 \(p[<=]\d\.\d+, significant\)/)
    expect(res.out).not.toContain('p=<')
  })

  test('prints nothing on stderr off a terminal', () => {
    expect(exec([...quick, '--', 'true'], { KIT_MODE: 'pipe' }).err).toBe('')
  })

  test('shows the run count while a command is timed on a terminal', async () => {
    const env: Record<string, string | undefined> = { ...process.env, KIT_MODE: 'terminal', KAYNOOO_CLI_NO_USAGE: '1' }

    delete env.NO_COLOR

    await onTerminal([process.execPath, CLI, '-n', '60', '-w', '0', '--', 'sleep 0.05'], async (run) => {
      await run.until('/60')
      expect(await run.screen()).toContain('/60')
      expect(await run.exited).toBe(0)
    }, { env })
  }, 15_000)
})
