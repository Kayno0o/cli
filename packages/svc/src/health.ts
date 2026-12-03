import type { ExitRow } from '@kaynooo/cli-kit'
import type { ErrorLine, JournalEntry, UnitDetail } from './parse'
import type { Scope, SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, jsonOption, ok, paint, parse, printHeader, printJson, role, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { checkUnits, formatActiveCell, resolveScope, SCOPE_OPTIONS, unitCandidates } from './helpers'
import { dedupeErrors } from './parse'
import { bunExecutor, listUnits, normalizeUnit, readJournalJson, showUnits, unitMatches } from './systemd'

const usage = `svc health [unit...]

One-shot systemd health summary: checks for failed or degraded units, flags units with restarts, and shows deduplicated recent journald errors (secrets redacted).`

const EXITS: ExitRow[] = [
  [0, 'every inspected unit is healthy'],
  [1, 'one or more units are failed or degraded, a named unit was not found, or systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  since: { type: 'string', default: '1h', description: 'how far back to read journald error entries (e.g. 15m, 1h, today)' },
  lines: { type: 'string', short: 'n', default: '5', description: 'max deduplicated error lines shown per unit' },
  quiet: { type: 'boolean', short: 'q', description: 'print only failed, degraded, restarted, or erroring units' },
  json: jsonOption('{ scope, healthy, summary: { total, active, failed, degraded, restarted }, units: [{ unit, load, active, sub, healthy, failed, degraded, restarts, errors }] }'),
} as const

export interface UnitHealthReport {
  unit: string
  load: string
  active: string
  sub: string
  healthy: boolean
  failed: boolean
  degraded: boolean
  restarts: number
  errors: ErrorLine[]
}

export interface HealthSummary {
  scope: Scope
  healthy: boolean
  summary: {
    total: number
    active: number
    failed: number
    degraded: number
    restarted: number
  }
  units: UnitHealthReport[]
  journalError: string | undefined
}

const DEGRADED_ACTIVE = new Set(['activating', 'deactivating', 'reloading', 'maintenance'])
const DEGRADED_SUB = new Set(['auto-restart', 'start-pre', 'stop-sigterm', 'stop-sigkill'])
const DEGRADED_LOAD = new Set(['error', 'bad-setting'])

// A unit that stopped on a failure but was not left in the failed state (Restart= gave up, or it was reset) still failed.
export function isUnitFailed(detail: Pick<UnitDetail, 'active' | 'sub' | 'result'>): boolean {
  return detail.active === 'failed' || detail.sub === 'failed' || (detail.active === 'inactive' && detail.result !== undefined && detail.result !== 'success')
}

// A unit asked for by name and stopped is down, unless a timer or socket starts it and it sits idle between runs.
export function isUnitDegraded(detail: Pick<UnitDetail, 'load' | 'active' | 'sub' | 'result' | 'triggeredBy'>, named = false): boolean {
  if (isUnitFailed(detail))
    return false

  return DEGRADED_ACTIVE.has(detail.active)
    || DEGRADED_SUB.has(detail.sub)
    || DEGRADED_LOAD.has(detail.load)
    || (named && detail.active === 'inactive' && detail.triggeredBy === undefined)
}

export function buildHealthReport(
  scope: Scope,
  details: readonly UnitDetail[],
  journalEntries: readonly JournalEntry[],
  limit: number,
  journalError?: string,
  named = false,
): HealthSummary {
  const byUnit = new Map<string, string[]>()

  for (const entry of journalEntries) {
    if (entry.unit === '' || entry.message.trim() === '')
      continue

    const list = byUnit.get(entry.unit)

    if (list === undefined)
      byUnit.set(entry.unit, [entry.message])
    else
      list.push(entry.message)
  }

  const units: UnitHealthReport[] = details.map((detail) => {
    const failed = isUnitFailed(detail)
    const degraded = isUnitDegraded(detail, named)
    const errors = dedupeErrors(byUnit.get(detail.unit) ?? [], limit)

    return {
      unit: detail.unit,
      load: detail.load,
      active: detail.active,
      sub: detail.sub,
      healthy: !failed && !degraded,
      failed,
      degraded,
      restarts: detail.restarts,
      errors,
    }
  })

  // Surface failed, then degraded, then restarted/erroring units first.
  units.sort((a, b) => {
    const rank = (item: UnitHealthReport) => {
      if (item.failed)
        return 0

      if (item.degraded)
        return 1

      return item.errors.length > 0 || item.restarts > 0 ? 2 : 3
    }

    return rank(a) - rank(b) || a.unit.localeCompare(b.unit)
  })

  const failedCount = units.filter(unit => unit.failed).length
  const degradedCount = units.filter(unit => unit.degraded).length
  const activeCount = units.filter(unit => unit.active === 'active').length
  const restartedCount = units.filter(unit => unit.restarts > 0).length

  return {
    scope,
    healthy: failedCount === 0 && degradedCount === 0,
    summary: {
      total: units.length,
      active: activeCount,
      failed: failedCount,
      degraded: degradedCount,
      restarted: restartedCount,
    },
    units,
    journalError,
  }
}

function renderReport(report: HealthSummary, quiet: boolean): void {
  const colors = paint(process.stdout)
  const { total, active, failed, degraded, restarted } = report.summary
  const parts = [
    report.scope,
    `${active}/${total} active`,
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(degraded > 0 ? [`${degraded} degraded`] : []),
    ...(restarted > 0 ? [`${restarted} restarted`] : []),
  ]

  printHeader('svc health', parts.join(' · '))

  const shown = quiet
    ? report.units.filter(unit => !unit.healthy || unit.restarts > 0 || unit.errors.length > 0)
    : report.units

  if (shown.length === 0) {
    if (!quiet)
      ok(`no ${report.scope} services found`)

    return
  }

  for (const unit of shown) {
    const state = `${formatActiveCell(unit.active, unit.sub)} ${colors.dim(`(${unit.sub})`)}`
    const restartBadge = unit.restarts > 0 ? ` ${role('warn', process.stdout)(`restarts:${unit.restarts}`)}` : ''

    console.log(`${unit.unit.padEnd(32)} ${state}${restartBadge}`)

    for (const err of unit.errors)
      console.log(`  ${role('problem', process.stdout)(err.line)}${err.count > 1 ? colors.dim(` ×${err.count}`) : ''}`)
  }

  if (report.journalError !== undefined)
    writeErr(colors.dim(`journald note: ${report.journalError}`))
}

export async function healthCmd(args: string[], executor: SystemdExecutor = bunExecutor, nowMs = Date.now()): Promise<number> {
  const { values, positionals } = parse(args, usage, options, {
    positionals: ['[unit...]'],
    candidates: { '[unit...]': async typed => unitCandidates(typed, executor) },
    exits: EXITS,
    examples: [
      ['svc health', 'check all active and failed user services'],
      ['svc health api worker --since 15m', 'check specific services over the last 15 minutes'],
      ['svc health --system --json', 'system services health report as JSON'],
    ],
  })

  const scope = resolveScope(values)
  const limit = wholeNumber(values.lines, 'lines', 5, 1)
  const requested = positionals

  checkUnits(requested)

  let targetNames: string[]

  if (requested.length === 0) {
    const { units, error } = await listUnits(scope, { type: 'service' }, executor)

    if (error !== undefined)
      fail(error, 1)

    targetNames = units.map(unit => unit.unit)
  }
  else {
    const { units } = await listUnits(scope, { type: 'service', all: true }, executor)

    targetNames = requested.map((query) => {
      const matched = units.find(unit => unitMatches(unit.unit, query))

      return matched?.unit ?? normalizeUnit(query)
    })
  }

  const [{ details, error: showError }, { entries, error: journalError }] = await Promise.all([
    showUnits(scope, targetNames, executor, nowMs),
    targetNames.length === 0
      ? Promise.resolve({ entries: [] as JournalEntry[], error: undefined })
      : readJournalJson(scope, {
        units: requested.length > 0 ? targetNames : undefined,
        since: values.since,
        errorsOnly: true,
        tail: 500,
        redact: true,
      }, executor),
  ])

  if (showError !== undefined)
    fail(showError, 1)

  if (requested.length > 0) {
    const missing = details.filter(detail => detail.load === 'not-found' && detail.fragmentPath === undefined)

    if (missing.length > 0)
      fail(`unit not found: ${missing.map(detail => detail.unit).join(', ')}`, 1)
  }

  const report = buildHealthReport(scope, details, entries, limit, journalError, requested.length > 0)

  if (values.json === true) {
    printJson(report)
  }
  else {
    renderReport(report, values.quiet === true)

    const unhealthy = report.units.filter(unit => !unit.healthy)

    if (unhealthy.length > 0)
      writeErr(paint(process.stderr).dim(`${unhealthy.length} of ${report.units.length} units unhealthy: ${unhealthy.map(unit => unit.unit).join(', ')}`))
  }

  return report.healthy ? 0 : 1
}
