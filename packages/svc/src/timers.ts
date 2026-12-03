import type { ExitRow } from '@kaynooo/cli-kit'
import type { SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, jsonOption, note, paint, parse, printHeader, printJson, role, table } from '@kaynooo/cli-kit'
import { resolveScope, SCOPE_OPTIONS } from './helpers'
import { bunExecutor, listTimers } from './systemd'

const usage = `svc timers

Lists systemd timers for the user bus (default) or system bus (--system) with NEXT, LEFT, LAST, PASSED, UNIT, and ACTIVATES columns.`

const EXITS: ExitRow[] = [
  [0, 'timers listed'],
  [1, 'systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  all: { type: 'boolean', short: 'a', negative: 'show only active timers', description: 'include inactive timers (default)' },
  json: jsonOption('[{ unit, activates, next, left, last, passed, nextTimestampUs, lastTimestampUs }]'),
} as const

export async function timersCmd(args: string[], executor: SystemdExecutor = bunExecutor, nowMs = Date.now()): Promise<number> {
  const { values } = parse(args, usage, options, {
    allowNegative: true,
    exits: EXITS,
    examples: [
      ['svc timers', 'list all user systemd timers'],
      ['svc timers --system', 'list all system systemd timers'],
      ['svc timers --no-all --json', 'list active user timers as JSON'],
    ],
  })

  const scope = resolveScope(values)
  const includeAll = values.all !== false
  const { timers, error } = await listTimers(scope, includeAll, executor, nowMs)

  if (error !== undefined)
    fail(error, 1)

  if (values.json === true) {
    printJson(timers)

    return 0
  }

  if (timers.length === 0) {
    note(`no ${scope} timers found`)

    return 0
  }

  const colors = paint(process.stdout)

  printHeader('svc timers', `${scope} · ${timers.length} ${timers.length === 1 ? 'timer' : 'timers'}`)
  console.log(table([
    ['NEXT', 'LEFT', 'LAST', 'PASSED', 'UNIT', 'ACTIVATES'],
    ...timers.map(timer => [
      timer.next === '-' ? colors.dim('-') : timer.next,
      timer.left === '-' ? colors.dim('-') : role('ok', process.stdout)(timer.left),
      timer.last === '-' ? colors.dim('-') : colors.dim(timer.last),
      timer.passed === '-' ? colors.dim('-') : colors.dim(timer.passed),
      timer.unit,
      colors.dim(timer.activates),
    ]),
  ], { header: true, fit: process.stdout.columns }))

  return 0
}
