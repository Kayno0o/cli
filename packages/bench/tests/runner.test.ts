import { afterAll, describe, expect, test } from 'bun:test'
import { closeLauncher, launcherKind } from '../src/launcher'
import { benchmarkCommand, buildCommandSpec, calibrateShell, executeRun, splitWords } from '../src/runner'

afterAll(closeLauncher)

describe('buildCommandSpec', () => {
  test('runs every command through the shell, whatever characters it holds', () => {
    expect(buildCommandSpec('true', true).argv).toEqual(['sh', '-c', 'true'])
    expect(buildCommandSpec('true;', true).argv).toEqual(['sh', '-c', 'true;'])
    expect(buildCommandSpec(['true'], true).argv).toEqual(['sh', '-c', 'true'])
  })

  test('quotes each word of an argv so the shell hands them back unchanged', () => {
    const spec = buildCommandSpec(['printf', '%s|', 'a b', 'it\'s'], true)

    expect(spec.argv).toEqual(['sh', '-c', 'printf \'%s|\' \'a b\' \'it\'\\\'\'s\''])
    expect(spec.name).toBe('printf %s| a b it\'s')
  })

  test('runs every command directly without a shell, splitting a string like a shell would', () => {
    expect(buildCommandSpec('true', false).argv).toEqual(['true'])
    expect(buildCommandSpec('echo "a b" c\\ d \'e f\'', false).argv).toEqual(['echo', 'a b', 'c d', 'e f'])
    expect(buildCommandSpec(['printf', '%s|', 'a b'], false).argv).toEqual(['printf', '%s|', 'a b'])
  })
})

describe('splitWords', () => {
  test('keeps quoted spaces and rejects an unclosed quote', () => {
    expect(splitWords('  a   "b  c"  ')).toEqual(['a', 'b  c'])
    expect(() => splitWords('a "b')).toThrow('unclosed quote')
  })
})

describe('shell overhead', () => {
  test('subtracts the shell spawn time from a run and never goes below zero', async () => {
    const spec = { ...buildCommandSpec('true', true), overheadMs: 1e9 }
    const run = await executeRun(spec)

    expect(run.durationMs).toBe(0)
    expect(run.maxRssBytes).toBeGreaterThan(0)
  })

  test.skipIf(Bun.which('python3') === null)('reads the peak memory of the command itself, not of the process that started it', async () => {
    const run = await executeRun(buildCommandSpec('sleep 0.01', false))

    expect(launcherKind()).toBe('python')
    expect(run.maxRssBytes).toBeGreaterThan(0)
    expect(run.maxRssBytes).toBeLessThan(16 * 1024 * 1024)
  })

  test('measures the shell spawn time as a finite non-negative duration, and the memory floor a spawn starts from', async () => {
    const { overheadMs, floorBytes } = await calibrateShell(3)

    expect(Number.isFinite(overheadMs)).toBe(true)
    expect(overheadMs).toBeGreaterThanOrEqual(0)
    expect(floorBytes).toBeGreaterThan(0)
  })
})

describe('benchmarkCommand progress', () => {
  test('spends --min-time on the wall clock, so runs shorter than the shell spawn still add up', async () => {
    const spec = { ...buildCommandSpec('true', true), overheadMs: 1e9 }
    const { stats } = await benchmarkCommand(spec, { runs: 1, warmup: 0, minTimeMs: 20 })

    expect(stats.runs).toBeGreaterThanOrEqual(1)
    expect(stats.max).toBe(0)
  })

  test('reports each warmup run then each timed run, with the total known up to --runs', async () => {
    const events: string[] = []
    const spec = buildCommandSpec('true', true)
    const result = await benchmarkCommand(spec, {
      runs: 3,
      warmup: 2,
      onProgress: ({ phase, done, total }) => events.push(`${phase} ${done}/${total ?? '?'}`),
    })

    expect(events).toEqual(['warmup 1/2', 'warmup 2/2', 'run 1/3', 'run 2/3', 'run 3/3'])
    expect(result.stats.runs).toBe(3)
    expect(result.memory.runs).toBe(3)
    expect(result.memory.min).toBeGreaterThan(0)
  })
})
