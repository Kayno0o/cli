import type { HeldSignals } from '@kaynooo/cli-kit'
import type { Outcome, Planned } from './run'
import { basename, join } from 'node:path'
import process from 'node:process'
import { exitCodeOf, formatDuration, header, paint, printJson, role } from '@kaynooo/cli-kit'
import { Stack } from '@kaynooo/cli-kit/compose'
import { launch, logDirectory, refusedStep, runStep, saveResults, slotted } from './run'

export type FlakyStatus = 'stable' | 'flaky' | 'failing'

export interface FlakyDurations {
  min: number
  median: number
  max: number
}

export interface FlakyRunEntry {
  run: number
  ok: boolean
  ms: number
  log: string
  timedOut?: true
}

export interface FlakyStepReport {
  name: string
  command: string
  in?: string
  runs: number
  passed: number
  failed: number
  status: FlakyStatus
  ok: boolean
  durations: FlakyDurations
  results: FlakyRunEntry[]
}

export interface FlakyReport {
  runs: number
  ok: boolean
  steps: FlakyStepReport[]
}

export interface FlakyConfig {
  cwd: string
  steps: Planned[]
  runs: number
  slotting: boolean
  lock: string | undefined
  timeoutMs: number | undefined
  parallel: boolean
  json: boolean
  quiet: boolean
}

// Min, median, and max over a list of durations in milliseconds.
export function durationStats(durations: readonly number[]): FlakyDurations {
  if (durations.length === 0)
    return { min: 0, median: 0, max: 0 }

  const sorted = durations.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2

  return { min: sorted[0]!, median, max: sorted.at(-1)! }
}

export function classifyFlaky(passed: number, total: number): FlakyStatus {
  if (passed === total)
    return 'stable'

  return passed === 0 ? 'failing' : 'flaky'
}

export function formatFlakyDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(Math.max(0, ms))}ms` : formatDuration(ms)
}

export function formatFlakyLine(report: FlakyStepReport, width: number): string {
  const colors = paint(process.stdout)
  const { min, median, max } = report.durations
  const stats = colors.dim(`min ${formatFlakyDuration(min)} · median ${formatFlakyDuration(median)} · max ${formatFlakyDuration(max)}`)

  let badge: string
  let verdict: string

  if (report.status === 'stable') {
    badge = colors.bold(colors.green('ok   '))
    verdict = colors.green(`${report.passed}/${report.runs} passed — stable`)
  }
  else if (report.status === 'flaky') {
    badge = colors.bold(colors.yellow('FLAKY'))
    verdict = colors.bold(colors.yellow(`${report.passed}/${report.runs} passed — FLAKY`))
  }
  else {
    badge = colors.bold(colors.red('FAIL '))
    verdict = colors.red(`${report.passed}/${report.runs} passed — failing`)
  }

  return `${badge} ${report.name.padEnd(width)}  ${verdict}  ${stats}`
}

export function flakySummaryLine(steps: readonly FlakyStepReport[]): string {
  const colors = paint(process.stdout)
  const stable = steps.filter(step => step.status === 'stable').length
  const flaky = steps.filter(step => step.status === 'flaky').length
  const failing = steps.filter(step => step.status === 'failing').length
  const parts = [
    ...stable > 0 ? [colors.green(`${stable} stable`)] : [],
    ...flaky > 0 ? [colors.yellow(`${flaky} flaky`)] : [],
    ...failing > 0 ? [colors.red(`${failing} failing`)] : [],
  ]

  return parts.join(colors.dim(' · '))
}

// Runs each selected step `runs` times to detect flakiness and report pass rates and duration stats.
export async function runFlaky(config: FlakyConfig, held: HeldSignals): Promise<number> {
  const { cwd, steps, runs, slotting, lock, timeoutMs, parallel, json, quiet } = config
  const directory = await logDirectory(cwd)
  const stack = new Stack()
  const width = Math.max(...steps.map(step => step.label.length))
  const heading = json || quiet ? '' : header('check', `${basename(cwd)} · flaky ×${runs} · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`, process.stdout)

  if (heading !== '')
    console.log(heading)

  const executeStep = async (step: Planned, signals: HeldSignals): Promise<FlakyStepReport> => {
    const down = step.placement === undefined ? undefined : await stack.problem(step.placement)
    const command = slotting ? slotted(launch(step), lock) : launch(step)
    const results: FlakyRunEntry[] = []

    for (let attempt = 1; attempt <= runs; attempt++) {
      if (signals.signal !== undefined)
        break

      const logFile = join(directory, `${step.label.replaceAll('/', '-')}-run${attempt}.log`)
      const outcome: Outcome = down === undefined
        ? await runStep(command, step.dir, logFile, { ...(timeoutMs === undefined ? {} : { timeoutMs }), held: signals })
        : await refusedStep(down, logFile)

      results.push({
        run: attempt,
        ok: outcome.ok,
        ms: outcome.ms,
        log: logFile,
        ...(outcome.timedOut === true ? { timedOut: true as const } : {}),
      })
    }

    const passed = results.filter(entry => entry.ok).length
    const total = results.length
    const failed = total - passed
    const status = classifyFlaky(passed, total)

    return {
      name: step.label,
      command: step.command,
      ...(step.placement === undefined ? {} : { in: step.placement.service }),
      runs: total,
      passed,
      failed,
      status,
      ok: failed === 0 && total === runs,
      durations: durationStats(results.map(entry => entry.ms)),
      results,
    }
  }

  const reports: FlakyStepReport[] = []
  const printStep = (report: FlakyStepReport) => {
    reports.push(report)

    if (json || (quiet && report.ok))
      return

    console.log(formatFlakyLine(report, width))

    const failedEntries = report.results.filter(entry => !entry.ok)

    if (failedEntries.length > 0) {
      const colors = paint(process.stdout)
      const path = role('path', process.stdout)
      const ids = failedEntries.map(entry => `#${entry.run}`).join(', ')

      console.log(`  ${colors.dim(`failed runs: ${ids}`)}  ${path(failedEntries[0]!.log)}`)
    }
  }

  if (parallel && steps.length > 1) {
    const children = new Set<Parameters<HeldSignals['forward']>[0]>()
    const shared: HeldSignals = {
      get signal() {
        return held.signal
      },
      forward: child => children.add(child),
      release: held.release,
    }

    held.forward({
      kill: (signal) => {
        for (const child of children)
          child.kill(signal)
      },
    })

    const tasks = steps.map(async step => executeStep(step, shared))

    for (const task of tasks)
      printStep(await task)
  }
  else {
    for (const step of steps) {
      printStep(await executeStep(step, held))

      if (held.signal !== undefined)
        break
    }
  }

  await saveResults(cwd, directory, reports.map(({ name, ok }) => ({ name, ok })))

  const allOk = reports.every(report => report.ok)
  const anyTimedOut = reports.some(report => report.results.some(entry => entry.timedOut === true))

  if (json) {
    const payload: FlakyReport = { runs, ok: allOk, steps: reports }

    printJson(payload)
  }
  else if (heading !== '' || (quiet && !allOk)) {
    console.log(flakySummaryLine(reports))
  }

  if (held.signal !== undefined)
    return exitCodeOf(null, held.signal)

  if (anyTimedOut)
    return 2

  return allOk ? 0 : 1
}
