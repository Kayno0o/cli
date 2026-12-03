import type { ExitRow } from '@kaynooo/cli-kit'
import type { DiffEntry, DiffReport } from '../schema'
import type { SummaryStats } from '../stats'
import { fail, jsonOption, parse, printJson } from '@kaynooo/cli-kit'
import { renderDiffReport } from '../render'
import { deltaPercent, welchTTest } from '../stats'
import { parsePercent } from './shared'

const DIFF_USAGE = 'bench diff [options] <baseline.json> <current.json>: compare two saved bench JSON files and flag regressions'

const DIFF_EXITS: ExitRow[] = [
  [0, 'no regressions above --threshold'],
  [1, 'one or more benchmarks regressed past --threshold'],
  [2, 'a usage error, missing file, or invalid JSON'],
]

const DIFF_OPTIONS = {
  threshold: { type: 'string', short: 't', description: 'median slowdown percentage that counts as a regression (default 5)' },
  json: jsonOption('{kind, baselineFile, currentFile, thresholdPct, regressed, entries, unmatchedBaseline, unmatchedCurrent}'),
} as const

interface NormalizedBenchmark {
  name: string
  stats: Pick<SummaryStats, 'median' | 'mean' | 'p95' | 'runs'> & { samples?: number[] }
}

function isStatsLike(value: unknown): value is NormalizedBenchmark['stats'] {
  if (typeof value !== 'object' || value === null)
    return false

  const record = value as Record<string, unknown>

  return typeof record.median === 'number'
    && typeof record.mean === 'number'
    && typeof record.p95 === 'number'
    && typeof record.runs === 'number'
}

function extractBenchmarks(path: string, raw: unknown): NormalizedBenchmark[] {
  if (typeof raw !== 'object' || raw === null)
    fail(`${path}: expected a JSON object`)

  const obj = raw as Record<string, unknown>

  if (obj.kind === 'run' || Array.isArray(obj.benchmarks)) {
    const list = obj.benchmarks

    if (!Array.isArray(list) || list.length === 0)
      fail(`${path}: benchmarks array is empty`)

    return list.map((item, index) => {
      if (typeof item !== 'object' || item === null)
        fail(`${path}: benchmarks[${index}] is not an object`)

      const entry = item as Record<string, unknown>

      if (typeof entry.name !== 'string' || !isStatsLike(entry.stats))
        fail(`${path}: benchmarks[${index}] is missing name or stats`)

      return { name: entry.name, stats: entry.stats }
    })
  }

  if (obj.kind === 'http' && isStatsLike(obj.latency)) {
    const method = typeof obj.method === 'string' ? obj.method : 'HTTP'
    const url = typeof obj.url === 'string' ? obj.url : 'target'

    return [{ name: `${method} ${url}`, stats: obj.latency }]
  }

  if (obj.kind === 'compare' && typeof obj.head === 'object' && obj.head !== null) {
    const head = obj.head as Record<string, unknown>

    if (isStatsLike(head.stats)) {
      const name = typeof obj.command === 'string' ? obj.command : 'compare'

      return [{ name, stats: head.stats }]
    }
  }

  if (isStatsLike(obj.stats)) {
    const name = typeof obj.name === 'string' ? obj.name : path

    return [{ name, stats: obj.stats }]
  }

  fail(`${path}: unrecognized bench JSON format`)
}

async function loadBenchFile(path: string): Promise<NormalizedBenchmark[]> {
  const file = Bun.file(path)

  if (!await file.exists())
    fail(`no file ${path}`)

  let parsed: unknown

  try {
    parsed = JSON.parse(await file.text())
  }
  catch (error) {
    fail(`${path}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }

  return extractBenchmarks(path, parsed)
}

function verdictOf(medianPct: number, thresholdPct: number): DiffEntry['verdict'] {
  if (medianPct > thresholdPct)
    return 'regressed'

  return medianPct < -thresholdPct ? 'improved' : 'unchanged'
}

export async function diffCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DIFF_USAGE, DIFF_OPTIONS, {
    positionals: ['<baseline.json>', '<current.json>'],
    exits: DIFF_EXITS,
    examples: [
      ['bench diff baseline.json current.json', 'compare two saved runs with default 5% threshold'],
      ['bench diff --threshold 10 baseline.json current.json --json', 'check for >10% slowdown and print JSON'],
    ],
  })

  const [baselineFile, currentFile] = positionals
  const thresholdPct = parsePercent(values.threshold, 'threshold', 5)!
  const baseList = await loadBenchFile(baselineFile)
  const currList = await loadBenchFile(currentFile)

  const pairs: { name: string, base: NormalizedBenchmark, curr: NormalizedBenchmark }[] = []
  const unmatchedBaseline: string[] = []
  const unmatchedCurrent: string[] = []

  if (baseList.length === 1 && currList.length === 1) {
    const b = baseList[0]!
    const c = currList[0]!
    const name = b.name === c.name ? b.name : `${b.name} vs ${c.name}`

    pairs.push({ name, base: b, curr: c })
  }
  else {
    const currByName = new Map(currList.map(item => [item.name, item]))
    const matchedCurr = new Set<string>()

    for (const b of baseList) {
      const c = currByName.get(b.name)

      if (c === undefined) {
        unmatchedBaseline.push(b.name)

        continue
      }

      matchedCurr.add(c.name)
      pairs.push({ name: b.name, base: b, curr: c })
    }

    for (const c of currList) {
      if (!matchedCurr.has(c.name))
        unmatchedCurrent.push(c.name)
    }
  }

  if (pairs.length === 0)
    fail('no matching benchmark names between baseline and current files')

  const entries: DiffEntry[] = pairs.map(({ name, base, curr }) => {
    const medianPct = deltaPercent(base.stats.median, curr.stats.median)
    const meanPct = deltaPercent(base.stats.mean, curr.stats.mean)
    const p95Pct = deltaPercent(base.stats.p95, curr.stats.p95)
    const baseSamples = Array.isArray(base.stats.samples) ? base.stats.samples : undefined
    const currSamples = Array.isArray(curr.stats.samples) ? curr.stats.samples : undefined
    const welch = baseSamples !== undefined && currSamples !== undefined && baseSamples.length >= 2 && currSamples.length >= 2
      ? welchTTest(baseSamples, currSamples)
      : undefined
    const verdict = verdictOf(medianPct, thresholdPct)

    return {
      name,
      baseline: {
        median: base.stats.median,
        mean: base.stats.mean,
        p95: base.stats.p95,
        runs: base.stats.runs,
      },
      current: {
        median: curr.stats.median,
        mean: curr.stats.mean,
        p95: curr.stats.p95,
        runs: curr.stats.runs,
      },
      delta: {
        medianPct,
        meanPct,
        p95Pct,
      },
      ...(welch === undefined ? {} : { welch }),
      verdict,
    }
  })

  const regressed = entries.some(entry => entry.verdict === 'regressed')
  const report: DiffReport = {
    kind: 'diff',
    baselineFile,
    currentFile,
    thresholdPct,
    regressed,
    entries,
    unmatchedBaseline,
    unmatchedCurrent,
  }

  if (values.json === true)
    printJson(report)
  else
    renderDiffReport(report)

  return regressed ? 1 : 0
}
