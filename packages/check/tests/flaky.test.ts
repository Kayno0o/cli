import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Exit } from '@kaynooo/cli-kit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { check } from '../src/check'
import { classifyFlaky, durationStats, formatFlakyDuration } from '../src/flaky'

const temp = tempDirs()
const RUNTIME = temp('flaky-runtime-')

process.env.XDG_RUNTIME_DIR = RUNTIME

async function exitOf(run: Promise<number>): Promise<{ code: number, message: string }> {
  try {
    const code = await run

    return { code, message: '' }
  }
  catch (error) {
    if (error instanceof Exit)
      return { code: error.code, message: error.message }

    throw error
  }
}

describe('flaky helpers', () => {
  test('durationStats computes min, median, and max for odd, even, unsorted, and empty arrays', () => {
    expect(durationStats([])).toEqual({ min: 0, median: 0, max: 0 })
    expect(durationStats([42])).toEqual({ min: 42, median: 42, max: 42 })
    expect(durationStats([300, 100, 200])).toEqual({ min: 100, median: 200, max: 300 })
    expect(durationStats([400, 100, 300, 200])).toEqual({ min: 100, median: 250, max: 400 })
  })

  test('classifyFlaky distinguishes stable, flaky, and failing', () => {
    expect(classifyFlaky(5, 5)).toBe('stable')
    expect(classifyFlaky(3, 5)).toBe('flaky')
    expect(classifyFlaky(1, 5)).toBe('flaky')
    expect(classifyFlaky(0, 5)).toBe('failing')
  })

  test('formatFlakyDuration formats sub-second in ms and longer durations in seconds', () => {
    expect(formatFlakyDuration(45)).toBe('45ms')
    expect(formatFlakyDuration(999)).toBe('999ms')
    expect(formatFlakyDuration(1500)).toBe('1.5s')
  })
})

describe('check --flaky', () => {
  test('reports stable when every run passes and exits 0', async () => {
    const dir = temp('flaky-stable-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok' } }))

    const { result, out } = await capture(async () => check(['--no-slot', '--only', 'test', '--flaky', '3'], dir))

    expect(result).toBe(0)
    expect(out).toContain('3/3 passed — stable')
    expect(out).toContain('min ')
    expect(out).toContain('median ')
    expect(out).toContain('max ')
  })

  test('detects intermittent failures as FLAKY and exits 1', async () => {
    const dir = temp('flaky-mixed-')
    const counter = join(dir, 'count')

    // Passes on runs 1 and 3, fails on runs 2 and 4.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: {
        test: `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${counter}; if [ $((n % 2)) -eq 1 ]; then exit 0; else echo boom >&2; exit 1; fi`,
      },
    }))

    const { result, out } = await capture(async () => check(['--no-slot', '--only', 'test', '--flaky', '4'], dir))

    expect(result).toBe(1)
    expect(out).toContain('FLAKY')
    expect(out).toContain('2/4 passed — FLAKY')
    expect(out).toContain('failed runs: #2, #4')
  })

  test('reports failing when every run fails and exits 1', async () => {
    const dir = temp('flaky-fail-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }))

    const { result, out } = await capture(async () => check(['--no-slot', '--only', 'test', '--flaky', '3'], dir))

    expect(result).toBe(1)
    expect(out).toContain('0/3 passed — failing')
    expect(out).toContain('failed runs: #1, #2, #3')
  })

  test('emits structured JSON with pass counts, status, durations, and per-run results', async () => {
    const dir = temp('flaky-json-')
    const counter = join(dir, 'count')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: {
        lint: 'echo clean',
        test: `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${counter}; [ $n -ne 2 ]`,
      },
    }))

    const { result, out } = await capture(async () => check(['--no-slot', '--flaky', '3', '--json'], dir))
    const parsed = JSON.parse(out) as {
      runs: number
      ok: boolean
      steps: {
        name: string
        runs: number
        passed: number
        failed: number
        status: string
        ok: boolean
        durations: { min: number, median: number, max: number }
        results: { run: number, ok: boolean, ms: number, log: string }[]
      }[]
    }

    expect(result).toBe(1)
    expect(parsed.runs).toBe(3)
    expect(parsed.ok).toBe(false)
    expect(parsed.steps).toHaveLength(2)

    const [lint, testStep] = parsed.steps

    expect(lint?.name).toBe('lint')
    expect(lint?.status).toBe('stable')
    expect(lint?.passed).toBe(3)
    expect(lint?.failed).toBe(0)
    expect(lint?.ok).toBe(true)
    expect(lint?.results).toHaveLength(3)
    expect(lint?.durations.min).toBeLessThanOrEqual(lint!.durations.median)
    expect(lint?.durations.median).toBeLessThanOrEqual(lint!.durations.max)

    expect(testStep?.name).toBe('test')
    expect(testStep?.status).toBe('flaky')
    expect(testStep?.passed).toBe(2)
    expect(testStep?.failed).toBe(1)
    expect(testStep?.ok).toBe(false)
    expect(testStep?.results.map(r => r.ok)).toEqual([true, false, true])
    expect(testStep?.results[1]?.log).toEndWith('test-run2.log')
  })

  test('--quiet hides stable steps and prints nothing when all runs pass', async () => {
    const dir = temp('flaky-quiet-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'true' } }))

    const { result, out } = await capture(async () => check(['--no-slot', '--flaky', '2', '--quiet'], dir))

    expect(result).toBe(0)
    expect(out).toBe('')
  })

  test('validates <n> and rejects invalid values and conflicting flags with exit 2', async () => {
    const dir = temp('flaky-invalid-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'true' } }))

    for (const bad of ['0', '1', '-3', 'abc', '2.5']) {
      const res = await exitOf(check(['--flaky', bad], dir))

      expect(res.code).toBe(2)
      expect(res.message).toContain('--flaky')
    }

    expect((await exitOf(check(['--fix', '--flaky', '3'], dir))).code).toBe(2)
    expect((await exitOf(check(['--flaky', '3', '--watch'], dir))).code).toBe(2)
    expect((await exitOf(check(['--flaky', '3', '--retry', '1'], dir))).code).toBe(2)
    expect((await exitOf(check(['--flaky', '3', '--coverage'], dir))).code).toBe(2)
  })
})
