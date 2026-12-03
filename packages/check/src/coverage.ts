import type { HeldSignals } from '@kaynooo/cli-kit'
import type { ToolError } from '@kaynooo/cli-kit/errors'
import type { Outcome, Planned } from './run'
import { basename, join } from 'node:path'
import process from 'node:process'
import { badUsage, exitCodeOf, formatDuration, header, paint, printJson, role, stripAnsi, table } from '@kaynooo/cli-kit'
import { Stack } from '@kaynooo/cli-kit/compose'
import { launch, logDirectory, outcomeJson, refusedStep, runStep, saveResults, slotted } from './run'
import { read } from './steps'

export const DEFAULT_COVERAGE_THRESHOLD = 80

export interface FileCoverage {
  file: string
  lines: number
  functions?: number
  statements?: number
  branches?: number
  uncovered?: string
}

export interface CoverageSummary {
  lines: number
  functions?: number
  statements?: number
  branches?: number
}

export interface CoverageReport {
  format: 'bun' | 'istanbul' | 'pytest'
  overall: CoverageSummary
  files: FileCoverage[]
}

export interface CoverageStepReport {
  name: string
  command: string
  in?: string
  ok: boolean
  testsOk: boolean
  coverageOk: boolean
  ms: number
  log: string
  timedOut?: true
  failed?: string
  errors?: ToolError[]
  unrecognised?: number
  coverage: (CoverageReport & { below: FileCoverage[] }) | null
}

export interface CoverageRunReport {
  threshold: number
  ok: boolean
  steps: CoverageStepReport[]
}

export interface CoverageConfig {
  cwd: string
  steps: Planned[]
  threshold: number
  slotting: boolean
  lock: string | undefined
  timeoutMs: number | undefined
  parallel: boolean
  json: boolean
  quiet: boolean
}

const THRESHOLD_NUMBER = /^\d+(?:\.\d+)?$/
const WRAPPER_PREFIX = /^(?:(?:bunx|npx|pnpm\s+exec|yarn|uv\s+run)\s+)+/
const HAS_COVERAGE_FLAG = /(?:^|\s)(?:--coverage|--cov\b|--collectCoverage|-cover\b)/
const BUN_TEST_RUNNER = /^(?:bun test|\$npm_execpath test)\b/
const VITEST_RUNNER = /^vitest\b/
const VITEST_RUN_SUBCMD = /\brun\b|--run\b/
const JEST_RUNNER = /^jest\b/
const PYTEST_RUNNER = /^pytest\b/

const PIPE_SEPARATOR = /^[-|]+$/
const PERCENT_VALUE = /^(\d+(?:\.\d+)?)%?$/
const HEADER_FILE = /^file$/i
const HEADER_LINES = /^%?\s*lines$/i
const HEADER_FUNCS = /^%?\s*funcs?$/i
const HEADER_STMTS = /^%?\s*stmts?$/i
const HEADER_BRANCH = /^%?\s*branch(?:es)?$/i
const HEADER_UNCOVERED = /^uncovered/i

const PYTEST_HEADER = /^\s*Name\s+Stmts\s+Miss(?:\s+Branch\s+BrPart)?\s+Cover(?:\s+Missing)?\s*$/
const PYTEST_BRANCH_COL = /\bBranch\b/
const PYTEST_SEPARATOR = /^-{3,}\s*$/
const PYTEST_SKIPPED = /^\d+\s+files?\s+skipped\b/i
const PYTEST_COLS = /[ \t]+\d+[ \t]+\d+[ \t]+(\d+(?:\.\d+)?)%(?:[ \t]+(\S.*))?$/
const PYTEST_BRANCH_COLS = /[ \t]+\d+[ \t]+\d+[ \t]+\d+[ \t]+\d+[ \t]+(\d+(?:\.\d+)?)%(?:[ \t]+(\S.*))?$/

// Validates a --coverage threshold percentage (0 to 100 inclusive).
export function parseThreshold(raw: string): number {
  const trimmed = raw.trim()

  if (!THRESHOLD_NUMBER.test(trimmed))
    badUsage(`--coverage takes a percentage between 0 and 100, not ${raw}`)

  const value = Number(trimmed)

  if (!Number.isFinite(value) || value < 0 || value > 100)
    badUsage(`--coverage takes a percentage between 0 and 100, not ${raw}`)

  return value
}

async function scriptText(dir: string, name: string): Promise<string | undefined> {
  const text = await read(dir, 'package.json')

  if (text === undefined)
    return undefined

  try {
    const value = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts?.[name]

    return typeof value === 'string' ? value : undefined
  }
  catch {
    return undefined
  }
}

function appendFlags(command: string, flags: string, isScript: boolean): string {
  if (!isScript)
    return `${command} ${flags}`

  return command.includes(' -- ') ? `${command} ${flags}` : `${command} -- ${flags}`
}

// Augments a recognized test step command with its coverage flag when it does not already pass one.
export async function withCoverageCommand(step: { name: string, command: string, source: string }, dir: string): Promise<{ command: string, note?: string }> {
  const isScript = step.source === 'package.json'
  const script = isScript ? (await scriptText(dir, step.name))?.trim() : undefined
  const effective = script ?? step.command.trim()

  if (HAS_COVERAGE_FLAG.test(effective) || HAS_COVERAGE_FLAG.test(step.command))
    return { command: step.command }

  const unwrapped = effective.replace(WRAPPER_PREFIX, '')

  if (BUN_TEST_RUNNER.test(unwrapped))
    return { command: appendFlags(step.command, '--coverage', isScript), note: 'coverage' }

  if (VITEST_RUNNER.test(unwrapped)) {
    const flags = VITEST_RUN_SUBCMD.test(unwrapped) ? '--coverage' : '--run --coverage'

    return { command: appendFlags(step.command, flags, isScript), note: 'coverage' }
  }

  if (JEST_RUNNER.test(unwrapped))
    return { command: appendFlags(step.command, '--coverage', isScript), note: 'coverage' }

  if (PYTEST_RUNNER.test(unwrapped))
    return { command: appendFlags(step.command, '--cov', isScript), note: 'coverage' }

  return { command: step.command }
}

function parsePercent(cell: string | undefined): number | undefined {
  if (cell === undefined)
    return undefined

  const match = PERCENT_VALUE.exec(cell.trim())

  return match === null ? undefined : Number(match[1])
}

interface RawPipeRow {
  indent: number
  name: string
  lines: number
  functions?: number
  statements?: number
  branches?: number
  uncovered?: string
}

// Parses Bun test and Vitest / V8 / Istanbul / Jest pipe-delimited coverage tables.
function parsePipeTable(lines: readonly string[]): CoverageReport | undefined {
  for (let i = 0; i < lines.length - 1; i++) {
    const headerLine = lines[i] ?? ''

    if (!headerLine.includes('|'))
      continue

    const nextLine = (lines[i + 1] ?? '').trim()

    if (!PIPE_SEPARATOR.test(nextLine) || !nextLine.includes('|') || !nextLine.includes('---'))
      continue

    const headers = headerLine.split('|').map(cell => cell.trim())
    const fileIdx = headers.findIndex(cell => HEADER_FILE.test(cell))
    const linesIdx = headers.findIndex(cell => HEADER_LINES.test(cell))

    if (fileIdx === -1 || linesIdx === -1)
      continue

    const funcsIdx = headers.findIndex(cell => HEADER_FUNCS.test(cell))
    const stmtsIdx = headers.findIndex(cell => HEADER_STMTS.test(cell))
    const branchIdx = headers.findIndex(cell => HEADER_BRANCH.test(cell))
    const uncoveredIdx = headers.findIndex(cell => HEADER_UNCOVERED.test(cell))
    const format: 'bun' | 'istanbul' = stmtsIdx !== -1 || branchIdx !== -1 ? 'istanbul' : 'bun'
    const rawRows: RawPipeRow[] = []

    for (let j = i + 2; j < lines.length; j++) {
      const line = lines[j] ?? ''
      const trimmed = line.trim()

      if (trimmed === '' || (PIPE_SEPARATOR.test(trimmed) && trimmed.includes('|') && trimmed.includes('---')))
        break

      if (!line.includes('|'))
        break

      const cells = line.split('|')
      const rawFile = cells[fileIdx] ?? ''
      const name = rawFile.trim()
      const linePct = parsePercent(cells[linesIdx])

      if (name === '' || linePct === undefined)
        continue

      const indent = rawFile.length - rawFile.trimStart().length
      const funcs = funcsIdx === -1 ? undefined : parsePercent(cells[funcsIdx])
      const stmts = stmtsIdx === -1 ? undefined : parsePercent(cells[stmtsIdx])
      const branch = branchIdx === -1 ? undefined : parsePercent(cells[branchIdx])
      const uncovered = uncoveredIdx === -1 ? undefined : (cells[uncoveredIdx] ?? '').trim()

      rawRows.push({
        indent,
        name,
        lines: linePct,
        ...(funcs === undefined ? {} : { functions: funcs }),
        ...(stmts === undefined ? {} : { statements: stmts }),
        ...(branch === undefined ? {} : { branches: branch }),
        ...(uncovered === undefined || uncovered === '' ? {} : { uncovered }),
      })
    }

    if (rawRows.length === 0)
      continue

    const allIdx = rawRows.findIndex(row => row.name.toLowerCase() === 'all files')
    const allRow = allIdx === -1 ? undefined : rawRows[allIdx]
    const body = rawRows.filter((_row, index) => index !== allIdx)
    const files: FileCoverage[] = []
    let currentDir: string | undefined

    for (let k = 0; k < body.length; k++) {
      const row = body[k]!
      const next = body[k + 1]

      // Istanbul/Vitest prints directory group headers at indent 1 directly above indent 2 file rows.
      if (row.indent === 1 && next !== undefined && next.indent > row.indent) {
        currentDir = row.name

        continue
      }

      if (row.indent <= 1)
        currentDir = undefined

      const filePath = row.indent >= 2 && currentDir !== undefined ? `${currentDir}/${row.name}` : row.name

      files.push({
        file: filePath,
        lines: row.lines,
        ...(row.functions === undefined ? {} : { functions: row.functions }),
        ...(row.statements === undefined ? {} : { statements: row.statements }),
        ...(row.branches === undefined ? {} : { branches: row.branches }),
        ...(row.uncovered === undefined ? {} : { uncovered: row.uncovered }),
      })
    }

    let overall: CoverageSummary

    if (allRow !== undefined) {
      overall = {
        lines: allRow.lines,
        ...(allRow.functions === undefined ? {} : { functions: allRow.functions }),
        ...(allRow.statements === undefined ? {} : { statements: allRow.statements }),
        ...(allRow.branches === undefined ? {} : { branches: allRow.branches }),
      }
    }
    else {
      overall = {
        lines: files.length === 0 ? 0 : Math.round((files.reduce((sum, file) => sum + file.lines, 0) / files.length) * 100) / 100,
      }
    }

    return { format, overall, files }
  }

  return undefined
}

// Parses pytest-cov terminal coverage tables (with or without Branch/BrPart and Missing columns).
function parsePytestTable(lines: readonly string[]): CoverageReport | undefined {
  for (let i = 0; i < lines.length - 1; i++) {
    const headerLine = lines[i] ?? ''

    if (!PYTEST_HEADER.test(headerLine))
      continue

    if (!PYTEST_SEPARATOR.test((lines[i + 1] ?? '').trim()))
      continue

    const hasBranch = PYTEST_BRANCH_COL.test(headerLine)
    const colsPattern = hasBranch ? PYTEST_BRANCH_COLS : PYTEST_COLS
    const files: FileCoverage[] = []
    let overall: CoverageSummary | undefined

    for (let j = i + 2; j < lines.length; j++) {
      const trimmed = (lines[j] ?? '').trim()

      if (trimmed === '')
        break

      if (PYTEST_SEPARATOR.test(trimmed) || PYTEST_SKIPPED.test(trimmed))
        continue

      const match = colsPattern.exec(trimmed)

      if (match === null)
        break

      const name = trimmed.slice(0, match.index).trim()

      if (name === '')
        break

      const cover = Number(match[1])
      const missing = (match[2] ?? '').trim()

      if (name === 'TOTAL') {
        overall = { lines: cover }

        break
      }

      files.push({
        file: name,
        lines: cover,
        ...(missing === '' ? {} : { uncovered: missing }),
      })
    }

    if (overall !== undefined)
      return { format: 'pytest', overall, files }

    if (files.length > 0) {
      const avg = Math.round((files.reduce((sum, file) => sum + file.lines, 0) / files.length) * 100) / 100

      return { format: 'pytest', overall: { lines: avg }, files }
    }
  }

  return undefined
}

// Parses a coverage summary table from bun test, vitest/v8/istanbul/jest, or pytest-cov output.
export function parseCoverage(output: string): CoverageReport | undefined {
  const lines = stripAnsi(output).split('\n')

  return parsePipeTable(lines) ?? parsePytestTable(lines)
}

export function isBelowThreshold(metrics: { lines: number, functions?: number }, threshold: number): boolean {
  return metrics.lines < threshold || (metrics.functions !== undefined && metrics.functions < threshold)
}

export function evaluateCoverage(report: CoverageReport, threshold: number): { ok: boolean, below: FileCoverage[] } {
  const below = report.files.filter(file => isBelowThreshold(file, threshold))
  const overallOk = !isBelowThreshold(report.overall, threshold)

  return { ok: overallOk && below.length === 0, below }
}

function formatPct(value: number): string {
  return `${value.toFixed(1)}%`
}

// Formats the compact coverage block shown under a step: overall summary alone when passing, or a table of only the files below threshold.
export function formatCoverageDetails(report: CoverageReport, threshold: number, below: readonly FileCoverage[]): string {
  const colors = paint(process.stdout)
  const overallParts = [
    `${formatPct(report.overall.lines)} lines`,
    ...report.overall.functions === undefined ? [] : [`${formatPct(report.overall.functions)} funcs`],
  ]
  const overallText = overallParts.join(' · ')
  const fileCount = `${report.files.length} ${report.files.length === 1 ? 'file' : 'files'}`
  const overallLow = isBelowThreshold(report.overall, threshold)

  if (!overallLow && below.length === 0)
    return `  ${colors.dim('coverage')}  ${colors.green(overallText)} ${colors.dim(`(threshold ${threshold}%, ${fileCount} — all above threshold)`)}`

  const reason = below.length === 0 ? 'below threshold' : `${below.length} of ${fileCount} below`
  const lead = `  ${colors.dim('coverage')}  ${colors.red(overallText)} ${colors.dim(`(threshold ${threshold}%, ${reason})`)}`

  if (below.length === 0)
    return lead

  const showFuncs = below.some(file => file.functions !== undefined)
  const showUncovered = below.some(file => file.uncovered !== undefined && file.uncovered !== '')
  const headerRow = ['File', 'Lines', ...showFuncs ? ['Funcs'] : [], ...showUncovered ? ['Uncovered'] : []]
  const align: ('left' | 'right')[] = ['left', 'right', ...showFuncs ? ['right' as const] : [], ...showUncovered ? ['left' as const] : []]
  const formatCell = (value: number | undefined) => {
    if (value === undefined)
      return '-'

    return value < threshold ? colors.red(formatPct(value)) : formatPct(value)
  }
  const rows = below.map(file => [
    file.file,
    formatCell(file.lines),
    ...showFuncs ? [formatCell(file.functions)] : [],
    ...showUncovered ? [colors.dim(file.uncovered ?? '')] : [],
  ])
  const rendered = table([headerRow, ...rows], { header: true, align })

  return `${lead}\n${rendered.split('\n').map(line => `  ${line}`.trimEnd()).join('\n')}`
}

// Runs the selected test step(s) with coverage and checks overall and per-file percentages against `threshold`.
export async function runCoverage(config: CoverageConfig, held: HeldSignals): Promise<number> {
  const { cwd, steps, threshold, slotting, lock, timeoutMs, parallel, json, quiet } = config
  const directory = await logDirectory(cwd)
  const stack = new Stack()
  const width = Math.max(...steps.map(step => step.label.length))
  const heading = json || quiet ? '' : header('check', `${basename(cwd)} · coverage >= ${threshold}% · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`, process.stdout)

  if (heading !== '')
    console.log(heading)

  const execute = async (step: Planned, signals: HeldSignals) => {
    const down = step.placement === undefined ? undefined : await stack.problem(step.placement)
    const command = slotting ? slotted(launch(step), lock) : launch(step)
    const logFile = join(directory, `${step.label.replaceAll('/', '-')}.log`)
    const outcome: Outcome = down === undefined
      ? await runStep(command, step.dir, logFile, { ...(timeoutMs === undefined ? {} : { timeoutMs }), held: signals })
      : await refusedStep(down, logFile)

    return { step, logFile, outcome }
  }

  const reports: CoverageStepReport[] = []
  const reportStep = ({ step, logFile, outcome }: Awaited<ReturnType<typeof execute>>) => {
    const base = outcomeJson(step.label, step.command, logFile, outcome, step.placement?.service, step.dir)
    const parsed = parseCoverage(outcome.output)
    const evaluated = parsed === undefined ? undefined : evaluateCoverage(parsed, threshold)
    const coverageOk = evaluated !== undefined && evaluated.ok
    const ok = outcome.ok && coverageOk
    const entry: CoverageStepReport = {
      name: base.name,
      command: base.command,
      ...(base.in === undefined ? {} : { in: base.in }),
      ok,
      testsOk: outcome.ok,
      coverageOk,
      ms: base.ms,
      log: base.log,
      ...(base.timedOut === true ? { timedOut: true as const } : {}),
      ...(base.failed === undefined ? {} : { failed: base.failed }),
      ...(base.errors === undefined ? {} : { errors: base.errors }),
      ...(base.unrecognised === undefined ? {} : { unrecognised: base.unrecognised }),
      coverage: parsed === undefined || evaluated === undefined ? null : { ...parsed, below: evaluated.below },
    }

    reports.push(entry)

    if (json || (quiet && ok))
      return

    const colors = paint(process.stdout)
    const path = role('path', process.stdout)
    const took = colors.dim(formatDuration(outcome.ms))
    const notes = [step.note, step.placement === undefined ? undefined : `in ${step.placement.service}`].filter((each): each is string => each !== undefined)
    const described = notes.length === 0 ? step.command : `${step.command} (${notes.join(', ')})`

    if (ok) {
      console.log(`${colors.bold(colors.green('ok   '))} ${step.label.padEnd(width)}  ${took}  ${path(logFile)}`)
    }
    else {
      const label = outcome.timedOut === true ? colors.bold(colors.yellow('TIME ')) : colors.bold(colors.red('FAIL '))

      console.log(`${label} ${step.label.padEnd(width)}  ${took}  ${colors.dim(described)}  ${path(logFile)}`)

      if (outcome.timedOut === true)
        console.log(colors.yellow(`  timed out after ${formatDuration(outcome.ms)}, the step and what it started were ended`))

      if (!outcome.ok && base.failed !== undefined)
        console.log(base.failed.split('\n').map(line => `  ${line}`.trimEnd()).join('\n'))
    }

    if (parsed !== undefined && evaluated !== undefined)
      console.log(formatCoverageDetails(parsed, threshold, evaluated.below))
    else if (outcome.ok)
      console.log(`  ${colors.red('no coverage report found in output')}`)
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

    const tasks = steps.map(async step => execute(step, shared))

    for (const task of tasks)
      reportStep(await task)
  }
  else {
    for (const step of steps) {
      reportStep(await execute(step, held))

      if (held.signal !== undefined)
        break
    }
  }

  await saveResults(cwd, directory, reports.map(({ name, ok }) => ({ name, ok })))

  const allOk = reports.every(report => report.ok)
  const anyTimedOut = reports.some(report => report.timedOut === true)

  if (json) {
    const payload: CoverageRunReport = { threshold, ok: allOk, steps: reports }

    printJson(payload)
  }

  if (held.signal !== undefined)
    return exitCodeOf(null, held.signal)

  if (anyTimedOut)
    return 2

  return allOk ? 0 : 1
}
