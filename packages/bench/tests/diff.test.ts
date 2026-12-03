import type { DiffReport, RunReport } from '../src/schema'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { diffCmd } from '../src/commands/diff'
import { summarize } from '../src/stats'

const tempDir = tempDirs()

function writeRunFile(path: string, items: { name: string, samples: number[] }[]): void {
  const report: RunReport = {
    kind: 'run',
    timestamp: new Date().toISOString(),
    benchmarks: items.map(({ name, samples }) => ({
      name,
      command: name,
      warmup: 0,
      stats: summarize(samples),
    })),
  }

  writeFileSync(path, JSON.stringify(report, null, 2))
}

async function expectExitCode(fn: () => Promise<number>, code: number): Promise<void> {
  try {
    await fn()

    throw new Error(`expected exit code ${code}, but resolved`)
  }
  catch (error) {
    expect(error).toMatchObject({ code })
  }
}

describe('bench diff', () => {
  test('flags regression and exits 1 when median slows down past threshold', async () => {
    const dir = tempDir('bench-diff-')
    const base = join(dir, 'base.json')
    const curr = join(dir, 'curr.json')

    writeRunFile(base, [
      { name: 'parse', samples: [10, 10.2, 9.8, 10.1] },
      { name: 'render', samples: [20, 20.1, 19.9, 20.2] },
    ])
    writeRunFile(curr, [
      { name: 'parse', samples: [13, 13.2, 12.9, 13.1] },
      { name: 'render', samples: [15, 15.1, 14.9, 15.0] },
    ])

    const { result, out } = await capture(async () => diffCmd(['--threshold', '5', '--json', base, curr]))

    expect(result).toBe(1)

    const report = JSON.parse(out) as DiffReport

    expect(report.kind).toBe('diff')
    expect(report.regressed).toBe(true)
    expect(report.entries).toHaveLength(2)

    const parseEntry = report.entries.find(e => e.name === 'parse')!
    const renderEntry = report.entries.find(e => e.name === 'render')!

    expect(parseEntry.verdict).toBe('regressed')
    expect(parseEntry.delta.medianPct).toBeGreaterThan(25)
    expect(parseEntry.welch?.significant).toBe(true)
    expect(renderEntry.verdict).toBe('improved')
    expect(renderEntry.delta.medianPct).toBeLessThan(-20)
  })

  test('exits 0 when changes stay within threshold and renders table', async () => {
    const dir = tempDir('bench-diff-ok-')
    const base = join(dir, 'base.json')
    const curr = join(dir, 'curr.json')

    writeRunFile(base, [{ name: 'build', samples: [100, 101, 99] }])
    writeRunFile(curr, [{ name: 'build', samples: [102, 103, 101] }])

    const { result, out } = await capture(async () => diffCmd(['--threshold', '5', base, curr]))

    expect(result).toBe(0)
    expect(out).toContain('build')
    expect(out).toContain('unchanged')
    expect(out).toContain('no regressions')
  })

  test('supports comparing saved bench http JSON files', async () => {
    const dir = tempDir('bench-diff-http-')
    const base = join(dir, 'http-base.json')
    const curr = join(dir, 'http-curr.json')

    writeFileSync(base, JSON.stringify({
      kind: 'http',
      method: 'GET',
      url: 'http://localhost/api',
      latency: summarize([10, 11, 9, 10]),
    }))
    writeFileSync(curr, JSON.stringify({
      kind: 'http',
      method: 'GET',
      url: 'http://localhost/api',
      latency: summarize([15, 16, 14, 15]),
    }))

    const { result, out } = await capture(async () => diffCmd(['--json', base, curr]))

    expect(result).toBe(1)

    const report = JSON.parse(out) as DiffReport

    expect(report.entries[0]!.name).toBe('GET http://localhost/api')
    expect(report.entries[0]!.verdict).toBe('regressed')
  })

  test('refuses to pair two single benchmarks with different names', async () => {
    const dir = tempDir('bench-diff-names-')
    const base = join(dir, 'base.json')
    const curr = join(dir, 'curr.json')

    writeRunFile(base, [{ name: 'parse', samples: [10, 11, 9] }])
    writeRunFile(curr, [{ name: 'render', samples: [10, 11, 9] }])

    await expectExitCode(async () => diffCmd(['--json', base, curr]), 2)
  })

  test('exits 2 on missing or invalid JSON files', async () => {
    const dir = tempDir('bench-diff-err-')
    const bad = join(dir, 'bad.json')

    writeFileSync(bad, '{not json')

    await expectExitCode(async () => diffCmd([join(dir, 'missing.json'), bad]), 2)
    await expectExitCode(async () => diffCmd([bad, bad]), 2)
  })
})
