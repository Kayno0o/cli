import type { RunReport } from '../src/schema'
import process from 'node:process'
import { capture } from '@kaynooo/cli-kit/test'
import { afterEach, describe, expect, test } from 'bun:test'
import { renderRunReport } from '../src/render'
import { summarize } from '../src/stats'

const MIB = 1024 * 1024
const modeBefore = process.env.KIT_MODE

afterEach(() => {
  if (modeBefore === undefined)
    delete process.env.KIT_MODE
  else
    process.env.KIT_MODE = modeBefore
})

function report(memoryMiB: number[]): RunReport {
  return {
    kind: 'run',
    timestamp: '2026-01-01T00:00:00.000Z',
    benchmarks: [{
      name: 'app',
      command: 'app',
      warmup: 0,
      stats: summarize([3.2, 3.9, 4.6]),
      memory: summarize(memoryMiB.map(value => value * MIB)),
      memoryFloorBytes: 50 * MIB,
    }],
  }
}

describe('renderRunReport memory row', () => {
  test('shows mean ± σ and min … max once the peak rises above what a bare child reads', async () => {
    process.env.KIT_MODE = 'pipe'

    const { out } = await capture(() => renderRunReport(report([60, 62, 64])))

    expect(out).toMatch(/time\s+3\.9 ms\s+±\s+0\.7 ms\s+3\.2 ms\s+…\s+4\.6 ms/)
    expect(out).toMatch(/memory\s+62\.0 MiB\s+±\s+2\.0 MiB\s+60\.0 MiB\s+…\s+64\.0 MiB/)
  })

  test('shows an upper bound instead of a figure when the peak never rose above that floor', async () => {
    process.env.KIT_MODE = 'pipe'

    const { out } = await capture(() => renderRunReport(report([50, 50, 50])))

    expect(out).toContain('memory  ≤ 50.0 MiB')
    expect(out).not.toContain('±  0.0 MiB')
  })

  test('gives no ratio against a command that ran faster than the shell spawn time', async () => {
    process.env.KIT_MODE = 'pipe'

    const instant = report([60, 62, 64]).benchmarks[0]!
    const slow = { ...instant, name: 'slow', stats: summarize([30, 31, 32]) }
    const { out } = await capture(() => renderRunReport({ kind: 'run', timestamp: '', benchmarks: [{ ...instant, name: 'instant', stats: summarize([0, 0, 0]) }, slow] }))

    expect(out).toContain('instant ran faster than slow')
    expect(out).not.toContain('times faster')
  })

  test('draws the sparkline and distribution only when asked', async () => {
    process.env.KIT_MODE = 'pipe'

    const without = await capture(() => renderRunReport(report([60, 62, 64])))
    const withHistogram = await capture(() => renderRunReport(report([60, 62, 64]), { histogram: true }))

    expect(without.out).not.toContain('Distribution')
    expect(withHistogram.out).toContain('Distribution')
  })
})
