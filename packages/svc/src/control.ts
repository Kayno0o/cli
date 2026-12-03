import type { ExitRow } from '@kaynooo/cli-kit'
import type { LifecycleAction, SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, jsonOption, marked, parse, printJson, printPlanned } from '@kaynooo/cli-kit'
import { activeTone, resolveScope, SCOPE_OPTIONS, unitCandidates } from './helpers'
import { bunExecutor, controlUnits, firstErrorLine, showUnits, systemctlArgs } from './systemd'

const PAST_TENSE: Record<LifecycleAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
  reload: 'reloaded',
}

const EXITS: ExitRow[] = [
  [0, 'action completed or dry-run printed'],
  [1, 'systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  'dry-run': { type: 'boolean', short: 'n', description: 'print what would run without changing unit state' },
  'json': jsonOption('{ action, scope, dryRun, command, units: [{ unit, load, active, sub, mainPid }] }'),
} as const

export async function controlCmd(action: LifecycleAction, args: string[], executor: SystemdExecutor = bunExecutor): Promise<number> {
  const usage = `svc ${action} <unit...>

Runs \`systemctl ${action}\` for one or more systemd units on the user bus (default) or system bus (--system) and reports their post-action state.`

  const { values, positionals } = parse(args, usage, options, {
    positionals: ['<unit>...'],
    candidates: { '<unit>...': async typed => unitCandidates(typed, executor) },
    exits: EXITS,
    examples: [
      [`svc ${action} api`, `${action} user unit api`],
      [`svc ${action} api worker --dry-run`, `preview the systemctl command without running it`],
      [`svc ${action} nginx --system --json`, `${action} system unit nginx and print post-action state as JSON`],
    ],
  })

  const units = positionals
  const scope = resolveScope(values)
  const command = systemctlArgs(scope, [action, ...units])

  if (values['dry-run'] === true) {
    if (values.json === true)
      printJson({ action, scope, dryRun: true, command, units: units.map(unit => ({ unit })) })
    else
      printPlanned(`${action} ${units.join(', ')}`, command.join(' '))

    return 0
  }

  const result = await controlUnits(scope, action, units, executor)

  if (result.exitCode !== 0)
    fail(firstErrorLine(result.stderr, `systemctl ${action} exited ${result.exitCode}`), 1)

  const { details } = await showUnits(scope, units, executor)
  const summaries = details.length > 0
    ? details.map(detail => ({
      unit: detail.unit,
      load: detail.load,
      active: detail.active,
      sub: detail.sub,
      mainPid: detail.mainPid,
    }))
    : units.map(unit => ({
      unit,
      load: '',
      active: '',
      sub: '',
      mainPid: undefined,
    }))

  if (values.json === true) {
    printJson({ action, scope, dryRun: false, command, units: summaries })

    return 0
  }

  for (const item of summaries) {
    const tone = activeTone(item.active, item.sub)
    let mark: 'ok' | 'warn' | 'problem' = 'ok'

    if (tone === 'problem')
      mark = 'problem'
    else if (tone === 'warn')
      mark = 'warn'

    const state = item.active !== ''
      ? `${item.active}${item.sub !== '' ? ` (${item.sub})` : ''}${item.mainPid !== undefined ? `, pid ${item.mainPid}` : ''}`
      : undefined

    console.log(marked(mark, `${PAST_TENSE[action]} ${item.unit}`, process.stdout, state))
  }

  return 0
}
