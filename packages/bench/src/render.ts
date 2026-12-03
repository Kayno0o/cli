import type { CompareReport, DiffReport, HttpReport, RunReport } from './schema'
import type { HistogramBucket } from './stats'
import process from 'node:process'
import { bar, formatChange, formatDuration, formatFileSize, keyValue, marked, printHeader, role, section, sparkline, table, textWidth } from '@kaynooo/cli-kit'
import { formatMs, formatPValue, formatSignedPercent, histogram } from './stats'

function renderHistogram(buckets: HistogramBucket[]): string {
  if (buckets.length === 0)
    return ''

  const maxCount = Math.max(1, ...buckets.map(b => b.count))
  const labels = buckets.map(b => `${formatMs(b.from)} - ${formatMs(b.to)}`)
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

  return ` (p=${formatPValue(welch.pValue)}, ${status})`
}

function formatVerdict(verdict: DiffReport['entries'][number]['verdict']): string {
  if (verdict === 'regressed')
    return role('problem', process.stdout)('regressed')

  return verdict === 'improved' ? role('ok', process.stdout)('improved') : role('label', process.stdout)('unchanged')
}

export function renderRunReport(report: RunReport): void {
  if (report.benchmarks.length === 1) {
    const [only] = report.benchmarks

    if (only === undefined)
      return

    const { stats } = only

    printHeader('bench', only.name)
    console.log(keyValue([
      ['Command', only.command],
      ['Runs', `${stats.runs}${only.warmup > 0 ? ` (${only.warmup} warmup)` : ''}`],
      ['Mean', `${formatMs(stats.mean)} ± ${formatMs(stats.stddev)}`],
      ['Median', formatMs(stats.median)],
      ['Min / Max', `${formatMs(stats.min)} / ${formatMs(stats.max)}`],
      ['P95 / P99', `${formatMs(stats.p95)} / ${formatMs(stats.p99)}`],
      ['Samples', sparkline(stats.samples)],
    ]))

    if (stats.samples.length > 1) {
      const buckets = histogram(stats.samples, 6)

      console.log('')
      console.log(section('Distribution', stats.runs))
      console.log(renderHistogram(buckets))
    }

    return
  }

  printHeader('bench', `${report.benchmarks.length} commands`)

  const rows: string[][] = [
    ['#', 'Command', 'Median', 'Mean ± σ', 'Min', 'P95', 'Max', 'Relative', 'p-value'],
    ...report.benchmarks.map((item, index) => {
      const ratio = index === 0 ? 'fastest' : `${(item.ratio ?? 1).toFixed(2)}x slower`
      const pText = index === 0 || item.welch === undefined
        ? '-'
        : `${formatPValue(item.welch.pValue)}${item.welch.significant ? ' *' : ''}`

      return [
        String(index + 1),
        item.name,
        formatMs(item.stats.median),
        `${formatMs(item.stats.mean)} ± ${formatMs(item.stats.stddev)}`,
        formatMs(item.stats.min),
        formatMs(item.stats.p95),
        formatMs(item.stats.max),
        index === 0 ? role('ok', process.stdout)(ratio) : ratio,
        pText,
      ]
    }),
  ]

  console.log(table(rows, {
    header: true,
    align: ['right', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
  }))

  console.log('')
  console.log(section('Samples', undefined))

  const sparkRows = report.benchmarks.map(item => [item.name, sparkline(item.stats.samples)])

  console.log(table(sparkRows))

  const fastest = report.benchmarks[0]
  const runnerUp = report.benchmarks[1]

  if (fastest !== undefined && runnerUp !== undefined) {
    const ratio = runnerUp.ratio ?? 1
    const sig = significanceNote(runnerUp.welch)

    console.log('')
    console.log(marked('ok', `${fastest.name} ran ${ratio.toFixed(2)}x faster than ${runnerUp.name}${sig}`, process.stdout))
  }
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
    ['Welch t-test', `p=${formatPValue(report.welch.pValue)} (t=${report.welch.t.toFixed(2)}, df=${report.welch.df.toFixed(1)}, ${sigText})`],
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

    console.log(marked('problem', `regression: ${signed} ${direction} (p=${formatPValue(report.welch.pValue)}, significant${thresholdNote})`, process.stdout))
  }
  else if (report.welch.significant && pct < 0) {
    console.log(marked('ok', `${signed} faster (p=${formatPValue(report.welch.pValue)}, significant)`, process.stdout))
  }
  else if (report.welch.significant && pct > 0) {
    console.log(marked('warn', `${signed} slower (p=${formatPValue(report.welch.pValue)}, significant)`, process.stdout))
  }
  else {
    console.log(marked('note', `no significant change (${signed}, p=${formatPValue(report.welch.pValue)})`, process.stdout))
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
    ['Duration', formatDuration(report.durationMs)],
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
