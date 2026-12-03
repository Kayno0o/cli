import type { ExitRow } from '@kaynooo/cli-kit'
import type { SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, formatDuration, formatSeconds, formatSize, jsonOption, paint, parse, printHeader, printJson, role, section, wholeNumber } from '@kaynooo/cli-kit'
import { checkUnits, formatActiveCell, resolveScope, SCOPE_OPTIONS, unitCandidates } from './helpers'
import { dedupeErrors } from './parse'
import { bunExecutor, readJournalJson, showUnits } from './systemd'

const usage = `svc status <unit>

Inspects one systemd unit via \`systemctl show\`: state, main PID, memory, CPU time, uptime, unit file path, ExecStart (redacted), restart count, and recent deduplicated journald errors.`

const EXITS: ExitRow[] = [
  [0, 'unit inspected'],
  [1, 'unit not found or systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  since: { type: 'string', default: '1h', description: 'how far back to read recent error lines from journald' },
  lines: { type: 'string', short: 'n', default: '5', description: 'max recent error lines to show' },
  json: jsonOption('{ unit, description, load, active, sub, unitFileState, mainPid, memoryBytes, cpuNsec, activeSince, uptimeSeconds, fragmentPath, execStart, restarts, result, exitCode, tasks, triggeredBy, errors }'),
} as const

function formatCpu(cpuNsec: number | undefined): string | undefined {
  return cpuNsec === undefined ? undefined : formatDuration(cpuNsec / 1_000_000)
}

export async function statusCmd(args: string[], executor: SystemdExecutor = bunExecutor, nowMs = Date.now()): Promise<number> {
  const { values, positionals } = parse(args, usage, options, {
    positionals: ['<unit>'],
    candidates: { '<unit>': async typed => unitCandidates(typed, executor) },
    exits: EXITS,
    examples: [
      ['svc status api', 'inspect user service api'],
      ['svc status nginx --system', 'inspect system service nginx'],
      ['svc status api --json', 'inspect unit details and recent errors as JSON'],
    ],
  })

  const [unit] = positionals

  checkUnits(positionals)

  const scope = resolveScope(values)
  const limit = wholeNumber(values.lines, 'lines', 5, 1)

  const [{ details, error }, { entries }] = await Promise.all([
    showUnits(scope, [unit], executor, nowMs),
    readJournalJson(scope, { units: [unit], since: values.since, errorsOnly: true, tail: 200, redact: true }, executor),
  ])

  if (error !== undefined)
    fail(error, 1)

  const detail = details[0]

  if (detail === undefined || (detail.load === 'not-found' && detail.fragmentPath === undefined))
    fail(`unit not found: ${unit}`, 1)

  const errors = dedupeErrors(entries.map(entry => entry.message), limit)

  if (values.json === true) {
    printJson({ ...detail, scope, errors })

    return 0
  }

  const colors = paint(process.stdout)
  const label = role('label', process.stdout)

  printHeader('svc status', `${detail.unit} · ${scope}`)

  const rows: [string, string][] = [
    ['Unit', detail.description !== '' ? `${colors.bold(detail.unit)} — ${detail.description}` : colors.bold(detail.unit)],
    ['State', `${formatActiveCell(detail.active, detail.sub)} (${detail.sub})${detail.result !== undefined && detail.result !== 'success' ? ` · result: ${role('problem', process.stdout)(detail.result)}` : ''}`],
    ['Loaded', [detail.load, detail.unitFileState].filter(Boolean).join(' · ')],
    ...(detail.mainPid !== undefined ? [['Main PID', String(detail.mainPid)] as [string, string]] : []),
    ...(detail.tasks !== undefined ? [['Tasks', String(detail.tasks)] as [string, string]] : []),
    ...(detail.memoryBytes !== undefined ? [['Memory', formatSize(detail.memoryBytes)] as [string, string]] : []),
    ...(formatCpu(detail.cpuNsec) !== undefined ? [['CPU', formatCpu(detail.cpuNsec)!] as [string, string]] : []),
    ...(detail.activeSince !== undefined
      ? [['Active since', detail.uptimeSeconds !== undefined ? `${detail.activeSince} (${formatSeconds(detail.uptimeSeconds)} up)` : detail.activeSince] as [string, string]]
      : []),
    ...(detail.restarts > 0 ? [['Restarts', role('warn', process.stdout)(String(detail.restarts))] as [string, string]] : [['Restarts', '0'] as [string, string]]),
    ...(detail.exitCode !== undefined && detail.active !== 'active' ? [['Exit code', String(detail.exitCode)] as [string, string]] : []),
    ...(detail.fragmentPath !== undefined ? [['Fragment', colors.dim(detail.fragmentPath)] as [string, string]] : []),
    ...(detail.triggeredBy !== undefined ? [['Triggered by', detail.triggeredBy] as [string, string]] : []),
    ...(detail.execStart !== undefined ? [['ExecStart', detail.execStart] as [string, string]] : []),
  ]

  const width = Math.max(...rows.map(([key]) => key.length))

  for (const [key, value] of rows)
    console.log(`${label(key.padEnd(width))}  ${value}`)

  if (errors.length > 0) {
    console.log('')
    console.log(section('Recent errors', errors.length, process.stdout, process.env, 'problem'))

    for (const err of errors)
      console.log(`  ${role('problem', process.stdout)(err.line)}${err.count > 1 ? colors.dim(` ×${err.count}`) : ''}`)
  }

  return 0
}
