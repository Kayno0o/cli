import type { CompareReport, DiffReport, HttpReport, RunReport } from './schema'
import type { HistogramBucket, SummaryStats, Unit } from './stats'
import process from 'node:process'
import { bar, formatChange, formatFileSize, header, keyValue, marked, outputMode, printHeader, role, section, sparkline, table, textWidth } from '@kaynooo/cli-kit'
import { bytesUnit, downsample, formatIn, formatMs, formatPTerm, formatPValue, formatSignedPercent, formatTime, histogram, histogramLabels, meanRatio, timeUnit } from './stats'

function renderHistogram(buckets: HistogramBucket[]): string {
  if (buckets.length === 0)
    return ''

  const maxCount = Math.max(1, ...buckets.map(b => b.count))
  const labels = histogramLabels(buckets)
  const labelWidth = Math.max(0, ...labels.map(textWidth))
  const countWidth = Math.max(0, ...buckets.map(b => String(b.count).length))
  const muted = role('label', process.stdout)

  return buckets.map((bucket, index) => {
    const label = labels[index]!
    const paddedLabel = `${' '.repeat(Math.max(0, labelWidth - textWidth(label)))}${label}`
    const paddedCount = String(bucket.count).padStart(countWidth)

    return `  ${muted(paddedLabel)}  ${bar(bucket.count / maxCount, { width: 24 })}  ${paddedCount}`
  }).join('\n')
}

function significanceNote(welch: { pValue: number, significant: boolean } | undefined): string {
  if (welch === undefined)
    return ''

  const status = welch.significant ? 'significant' : 'not significant'

  return ` (${formatPTerm(welch.pValue)}, ${status})`
}

function formatVerdict(verdict: DiffReport['entries'][number]['verdict']): string {
  if (verdict === 'regressed')
    return role('problem', process.stdout)('regressed')

  return verdict === 'improved' ? role('ok', process.stdout)('improved') : role('label', process.stdout)('unchanged')
}

export interface RunRenderOptions {
  // Adds the samples sparkline and the distribution of run times under each block.
  histogram?: boolean
}

const FLOOR_MARGIN = 1.05
const AGENT_HEADER = ['command', 'metric', 'runs', 'mean', 'stddev', 'min', 'max', 'median', 'p95']

// `time` and `memory` rows read like hyperfine's: `mean ± σ  min … max`, all figures of a row in one unit; an agent gets the bare figures apart by tabs.
function metricRows(item: RunReport['benchmarks'][number], agent: boolean): string[][] {
  const muted = role('label', process.stdout)
  const row = (label: string, stats: SummaryStats, unit: Unit): string[] => {
    const [mean, stddev, min, max, median, p95] = [stats.mean, stats.stddev, stats.min, stats.max, stats.median, stats.p95].map(value => formatIn(value, unit))

    return agent
      ? [item.name, label, String(stats.runs), mean!, stddev!, min!, max!, median!, p95!]
      : [label, mean!, muted('±'), stddev!, min!, muted('…'), max!, median!, p95!]
  }
  const rows = [row('time', item.stats, timeUnit(item.stats.mean))]
  const { memory, memoryFloorBytes: floor } = item

  if (memory === undefined || memory.runs === 0)
    return rows

  // bench's own memory keeps growing a little after the floor was taken, hence the margin.
  if (floor !== undefined && memory.max <= floor * FLOOR_MARGIN) {
    const bound = `≤ ${formatIn(floor, bytesUnit(floor))}`

    rows.push(agent ? [item.name, 'memory', String(memory.runs), bound, '-', '-', '-', '-', '-'] : ['memory', bound, '', '', '', '', '', '', ''])
  }
  else {
    rows.push(row('memory', memory, bytesUnit(memory.mean)))
  }

  return rows
}

function printMetrics(items: RunReport['benchmarks'], agent: boolean): void {
  const rows = items.flatMap(item => metricRows(item, agent))
  const header = agent ? AGENT_HEADER : ['', 'mean', '±', 'σ', 'min', '…', 'max', 'median', 'p95']

  console.log(table([header, ...rows], { header: true, align: agent ? ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right'] : ['left', 'right', 'left', 'right', 'right', 'left', 'right', 'right', 'right'] }))
}

function printSamples(item: RunReport['benchmarks'][number], title: string): void {
  const stats = item.stats

  if (stats.samples.length < 2)
    return

  console.log('')

  if (outputMode(process.stdout) !== 'agent') {
    const width = Math.max(10, (process.stdout.columns ?? 80) - 4)

    console.log(section(`Samples${title}`, stats.runs))
    console.log(`  ${sparkline(downsample(stats.samples, width))}`)
    console.log('')
  }

  console.log(section(`Distribution${title}`, stats.runs))
  console.log(renderHistogram(histogram(stats.samples, 6)))
}

function printSummary(items: RunReport['benchmarks'], agent: boolean): void {
  const [fastest, ...others] = items

  if (fastest === undefined || others.length === 0)
    return

  console.log('')

  // A fastest command whose mean fell to zero after the shell's spawn time was taken off has no ratio to speak of.
  const measurable = fastest.stats.mean > 0

  if (agent) {
    console.log(table([
      ['summary', 'faster', 'slower', 'ratio', 'stddev', 'p'],
      ...others.map((item) => {
        const ratio = meanRatio(fastest.stats, item.stats)

        return ['summary', fastest.name, item.name, measurable ? ratio.value.toFixed(2) : '-', measurable ? ratio.stddev.toFixed(2) : '-', item.welch === undefined ? '-' : formatPValue(item.welch.pValue)]
      }),
    ]))

    return
  }

  console.log(section('Summary', undefined))

  for (const item of others) {
    const ratio = meanRatio(fastest.stats, item.stats)
    const how = measurable ? `${ratio.value.toFixed(2)} ± ${ratio.stddev.toFixed(2)} times faster than` : 'faster than'

    console.log(`  ${role('ok', process.stdout)(fastest.name)} ran ${how} ${item.name}${significanceNote(item.welch)}`)
  }
}

export function renderRunReport(report: RunReport, { histogram: withHistogram = false }: RunRenderOptions = {}): void {
  const agent = outputMode(process.stdout) === 'agent'
  const items = report.benchmarks
  const [only] = items

  if (only === undefined)
    return

  if (items.length === 1) {
    const context = `${only.name} · ${only.stats.runs} runs`

    if (!agent)
      console.log(header('bench', context, process.stdout) || context)

    printMetrics(items, agent)

    if (withHistogram)
      printSamples(only, '')
  }
  else {
    printHeader('bench', `${items.length} commands`)

    if (agent) {
      printMetrics(items, true)
    }
    else {
      for (const item of items) {
        console.log('')
        console.log(section(`${item.name} · ${item.stats.runs} runs`, undefined))
        printMetrics([item], false)
      }
    }

    if (withHistogram) {
      for (const item of items)
        printSamples(item, ` · ${item.name}`)
    }
  }

  printSummary(items, agent)
}

export function renderCompareReport(report: CompareReport): void {
  printHeader('bench compare', report.command)

  const baseLabel = `${report.base.ref} (${report.base.sha.slice(0, 7)})`
  const headLabel = report.head.sha === undefined ? report.head.ref : `${report.head.ref} (${report.head.sha.slice(0, 7)})`
  const sigText = report.welch.significant ? 'significant' : 'not significant'

  console.log(keyValue([
    ['Command', report.command],
    ['Base', baseLabel],
    ['Head', headLabel],
    ['Runs', `${report.base.stats.runs} per side`],
    ['Welch t-test', `${formatPTerm(report.welch.pValue)} (t=${report.welch.t.toFixed(2)}, df=${report.welch.df.toFixed(1)}, ${sigText})`],
  ]))

  console.log('')

  const rows: string[][] = [
    ['Metric', 'Base', 'Head', 'Delta'],
    ['Median (p50)', formatMs(report.base.stats.median), formatMs(report.head.stats.median), formatChange(report.base.stats.median, report.head.stats.median, { better: 'lower' })],
    ['Mean', formatMs(report.base.stats.mean), formatMs(report.head.stats.mean), formatChange(report.base.stats.mean, report.head.stats.mean, { better: 'lower' })],
    ['Min', formatMs(report.base.stats.min), formatMs(report.head.stats.min), formatChange(report.base.stats.min, report.head.stats.min, { better: 'lower' })],
    ['P95', formatMs(report.base.stats.p95), formatMs(report.head.stats.p95), formatChange(report.base.stats.p95, report.head.stats.p95, { better: 'lower' })],
    ['P99', formatMs(report.base.stats.p99), formatMs(report.head.stats.p99), formatChange(report.base.stats.p99, report.head.stats.p99, { better: 'lower' })],
    ['Max', formatMs(report.base.stats.max), formatMs(report.head.stats.max), formatChange(report.base.stats.max, report.head.stats.max, { better: 'lower' })],
    ['Stddev', formatMs(report.base.stats.stddev), formatMs(report.head.stats.stddev), formatChange(report.base.stats.stddev, report.head.stats.stddev, { better: 'lower' })],
  ]

  console.log(table(rows, { header: true, align: ['left', 'right', 'right', 'right'] }))

  console.log('')

  const pct = report.delta.medianPct
  const signed = formatSignedPercent(pct)
  const direction = pct < 0 ? 'faster' : 'slower'

  if (report.regressed) {
    const thresholdNote = report.thresholdPct === undefined ? '' : `, exceeds ${report.thresholdPct}% threshold`

    console.log(marked('problem', `regression: ${signed} ${direction} (${formatPTerm(report.welch.pValue)}, significant${thresholdNote})`, process.stdout))
  }
  else if (report.welch.significant && pct < 0) {
    console.log(marked('ok', `${signed} faster (${formatPTerm(report.welch.pValue)}, significant)`, process.stdout))
  }
  else if (report.welch.significant && pct > 0) {
    console.log(marked('warn', `${signed} slower (${formatPTerm(report.welch.pValue)}, significant)`, process.stdout))
  }
  else {
    console.log(marked('note', `no significant change (${signed}, ${formatPTerm(report.welch.pValue)})`, process.stdout))
  }
}

export function renderHttpReport(report: HttpReport): void {
  printHeader('bench http', `${report.method} ${report.url}`)

  const statusSummary = Object.entries(report.statusCodes)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([code, count]) => `${code}: ${count}`)
    .join(', ')

  console.log(keyValue([
    ['Target', `${report.method} ${report.url}`],
    ['Requests', `${report.total} (${report.concurrency} concurrent)`],
    ['Duration', formatTime(report.durationMs)],
    ['Throughput', `${report.requestsPerSec.toFixed(1)} req/s`],
    ['Status codes', statusSummary === '' ? 'none' : statusSummary],
    ['Errors', `${report.failed} failed (${report.errorRate.toFixed(1)}%), ${report.networkErrors} network`],
    ['Transfer', formatFileSize(report.bytesRead)],
  ]))

  if (report.latency.runs > 0) {
    console.log('')
    console.log(section('Latency', undefined))
    console.log(table([
      ['Min', 'P50', 'Mean', 'P95', 'P99', 'Max', 'Stddev'],
      [
        formatMs(report.latency.min),
        formatMs(report.latency.median),
        formatMs(report.latency.mean),
        formatMs(report.latency.p95),
        formatMs(report.latency.p99),
        formatMs(report.latency.max),
        formatMs(report.latency.stddev),
      ],
    ], {
      header: true,
      align: ['right', 'right', 'right', 'right', 'right', 'right', 'right'],
    }))

    const buckets = histogram(report.latency.samples, 8)

    console.log('')
    console.log(section('Distribution', report.latency.runs))
    console.log(renderHistogram(buckets))
  }

  const errorEntries = Object.entries(report.errors)

  if (errorEntries.length > 0) {
    console.log('')
    console.log(section('Network errors', report.networkErrors, process.stdout, process.env, 'problem'))

    for (const [message, count] of errorEntries)
      console.log(`  ${count}x  ${message}`)
  }
}

export function renderDiffReport(report: DiffReport): void {
  printHeader('bench diff', `${report.baselineFile} → ${report.currentFile}`)

  const hasWelch = report.entries.some(entry => entry.welch !== undefined)
  const header = ['Benchmark', 'Base Median', 'Curr Median', 'Median Δ', 'Base P95', 'Curr P95', 'P95 Δ', ...(hasWelch ? ['p-value'] : []), 'Verdict']
  const rows: string[][] = [
    header,
    ...report.entries.map((entry) => {
      const verdictText = formatVerdict(entry.verdict)

      const pCell = entry.welch === undefined
        ? '-'
        : `${formatPValue(entry.welch.pValue)}${entry.welch.significant ? ' *' : ''}`

      return [
        entry.name,
        formatMs(entry.baseline.median),
        formatMs(entry.current.median),
        formatChange(entry.baseline.median, entry.current.median, { better: 'lower' }),
        formatMs(entry.baseline.p95),
        formatMs(entry.current.p95),
        formatChange(entry.baseline.p95, entry.current.p95, { better: 'lower' }),
        ...(hasWelch ? [pCell] : []),
        verdictText,
      ]
    }),
  ]

  console.log(table(rows, {
    header: true,
    align: ['left', 'right', 'right', 'right', 'right', 'right', 'right', ...(hasWelch ? ['right' as const] : []), 'left'],
  }))

  if (report.unmatchedBaseline.length > 0)
    console.log(`\n${marked('note', `only in baseline: ${report.unmatchedBaseline.join(', ')}`, process.stdout)}`)

  if (report.unmatchedCurrent.length > 0)
    console.log(`\n${marked('note', `only in current: ${report.unmatchedCurrent.join(', ')}`, process.stdout)}`)

  console.log('')

  const regressedCount = report.entries.filter(entry => entry.verdict === 'regressed').length
  const improvedCount = report.entries.filter(entry => entry.verdict === 'improved').length

  if (report.regressed)
    console.log(marked('problem', `${regressedCount} regression${regressedCount === 1 ? '' : 's'} above ${report.thresholdPct}% threshold`, process.stdout))
  else
    console.log(marked('ok', `no regressions above ${report.thresholdPct}% threshold (${improvedCount} improved)`, process.stdout))
}
