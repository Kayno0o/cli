import type { RunReport } from '../src/schema'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { runCmd } from '../src/commands/run'

const tempDir = tempDirs()

async function expectExitCode(fn: () => Promise<number>, code: number): Promise<void> {
  try {
    await fn()

    throw new Error(`expected exit code ${code}, but resolved`)
  }
  catch (error) {
    expect(error).toMatchObject({ code })
  }
}

describe('bench run', () => {
  test('benchmarks a single command and prints summary with --json', async () => {
    const { result, out } = await capture(async () => runCmd(['-n', '3', '-w', '1', '--json', '--', 'true']))

    expect(result).toBe(0)

    const report = JSON.parse(out) as RunReport

    expect(report.kind).toBe('run')
    expect(report.benchmarks).toHaveLength(1)
    expect(report.benchmarks[0]!.command).toBe('true')
    expect(report.benchmarks[0]!.warmup).toBe(1)
    expect(report.benchmarks[0]!.stats.runs).toBe(3)
    expect(report.benchmarks[0]!.stats.samples).toHaveLength(3)
    expect(report.benchmarks[0]!.stats.min).toBeGreaterThanOrEqual(0)
    expect(report.benchmarks[0]!.stats.max).toBeGreaterThanOrEqual(report.benchmarks[0]!.stats.min)
  })

  test('records peak memory and the execution mode of every benchmark, next to the existing fields', async () => {
    const { out } = await capture(async () => runCmd(['-n', '3', '-w', '0', '--json', '--cmd', 'true', '--cmd', 'true;']))
    const report = JSON.parse(out) as RunReport

    for (const benchmark of report.benchmarks) {
      expect(benchmark.shell?.mode).toBe('shell')
      expect(benchmark.shell?.overheadMs).toBeGreaterThanOrEqual(0)
      expect(benchmark.memory?.runs).toBe(3)
      expect(benchmark.memory?.min).toBeGreaterThan(0)
    }

    expect(report.benchmarks[0]!.shell?.overheadMs).toBe(report.benchmarks[1]!.shell?.overheadMs)
  })

  test('--no-shell runs commands directly with no overhead to subtract', async () => {
    const { out } = await capture(async () => runCmd(['-n', '2', '-w', '0', '--no-shell', '--json', '--cmd', 'echo "a b"']))
    const [only] = (JSON.parse(out) as RunReport).benchmarks

    expect(only!.shell).toEqual({ mode: 'none', overheadMs: 0 })
  })

  test('--shell keeps the quoting of an argv: a word with a space stays one word', async () => {
    const dir = tempDir('bench-quote-')

    await capture(async () => runCmd(['-n', '1', '-w', '0', '--shell', '--json', '--', 'touch', join(dir, 'a b')]))

    expect(existsSync(join(dir, 'a b'))).toBe(true)
    expect(existsSync(join(dir, 'a'))).toBe(false)
  })

  test('rejects --shell together with --no-shell', async () => {
    await expectExitCode(async () => runCmd(['--shell', '--no-shell', '--', 'true']), 2)
  })

  test('compares multiple --cmd commands side-by-side and ranks fastest first', async () => {
    const { result, out } = await capture(async () => runCmd([
      '-n',
      '3',
      '-w',
      '0',
      '--cmd',
      'sleep 0.04',
      '--cmd',
      'sleep 0.01',
      '--json',
    ]))

    expect(result).toBe(0)

    const report = JSON.parse(out) as RunReport

    expect(report.benchmarks).toHaveLength(2)
    expect(report.benchmarks[0]!.name).toBe('sleep 0.01')
    expect(report.benchmarks[0]!.ratio).toBe(1)
    expect(report.benchmarks[1]!.name).toBe('sleep 0.04')
    expect(report.benchmarks[1]!.ratio).toBeGreaterThan(2)
    expect(report.benchmarks[1]!.welch).toBeDefined()
    expect(report.benchmarks[1]!.welch!.significant).toBe(true)
  })

  test('renders multi-command comparison table and verdict', async () => {
    const { result, out } = await capture(async () => runCmd([
      '-n',
      '3',
      '-w',
      '0',
      '--cmd',
      'sleep 0.02',
      '--cmd',
      'true',
    ]))

    expect(result).toBe(0)
    expect(out).toContain('faster than')
  })

  test('runs --prepare before every warmup and timed run and supports --shell', async () => {
    const dir = tempDir('bench-prepare-')
    const counterFile = join(dir, 'count.txt')
    const { result, out } = await capture(async () => runCmd([
      '-n',
      '3',
      '-w',
      '1',
      '--prepare',
      `echo x >> "${counterFile}"`,
      '--shell',
      '--json',
      '--',
      'true && true',
    ]))

    expect(result).toBe(0)
    expect((JSON.parse(out) as RunReport).benchmarks[0]!.stats.runs).toBe(3)
    expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(4)
  })

  test('respects --min-time by adding extra runs', async () => {
    const { result, out } = await capture(async () => runCmd([
      '-n',
      '1',
      '-w',
      '0',
      '--min-time',
      '40ms',
      '--json',
      '--',
      'sleep 0.015',
    ]))

    expect(result).toBe(0)

    const report = JSON.parse(out) as RunReport

    expect(report.benchmarks[0]!.stats.runs).toBeGreaterThanOrEqual(2)
  })

  test('writes JSON results with --save', async () => {
    const dir = tempDir('bench-save-')
    const file = join(dir, 'nested', 'result.json')
    const { result } = await capture(async () => runCmd(['-n', '3', '-w', '0', '--save', file, '--', 'true']))

    expect(result).toBe(0)
    expect(existsSync(file)).toBe(true)

    const saved = JSON.parse(readFileSync(file, 'utf8')) as RunReport

    expect(saved.kind).toBe('run')
    expect(saved.benchmarks[0]!.stats.runs).toBe(3)
  })

  test('fails with exit 1 when benchmarked command exits non-zero', async () => {
    await expectExitCode(async () => runCmd(['-n', '2', '-w', '0', '--', 'false']), 1)
  })

  test('fails with exit 2 on invalid usage', async () => {
    await expectExitCode(async () => runCmd(['-n', '3']), 2)
    await expectExitCode(async () => runCmd(['--cmd', 'true', '--', 'true']), 2)
    await expectExitCode(async () => runCmd(['-n', '0', '--', 'true']), 2)
  })
})
