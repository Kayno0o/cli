import type { ExitRow } from '@kaynooo/cli-kit'
import type { LifecycleAction, SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, jsonOption, marked, parse, printJson, printPlanned } from '@kaynooo/cli-kit'
import { activeTone, checkUnits, resolveScope, SCOPE_OPTIONS, unitCandidates } from './helpers'
import { bunExecutor, controlArgs, firstErrorLine, showUnits } from './systemd'

const PAST_TENSE: Record<LifecycleAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
  reload: 'reloaded',
  enable: 'enabled',
  disable: 'disabled',
}

const NOW_VERB: Partial<Record<LifecycleAction, string>> = {
  enable: 'start',
  disable: 'stop',
}

const EXITS: ExitRow[] = [
  [0, 'action completed or dry-run printed'],
  [1, 'systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  'dry-run': { type: 'boolean', short: 'n', description: 'print what would run without changing unit state' },
  'json': jsonOption('{ action, scope, dryRun, command, units: [{ unit, load, active, sub, mainPid, unitFileState }] }'),
} as const

const nowOption = {
  now: { type: 'boolean', description: 'also start the unit on enable, or stop it on disable' },
} as const

export async function controlCmd(action: LifecycleAction, args: string[], executor: SystemdExecutor = bunExecutor): Promise<number> {
  const nowVerb = NOW_VERB[action]
  const usage = `svc ${action} <unit...>

Runs \`systemctl ${action}\` for one or more systemd units on the user bus (default) or system bus (--system) and reports their post-action state.${nowVerb === undefined ? '' : ` With --now it also ${nowVerb}s them.`} Units are named one by one: a glob is refused.`

  const { values, positionals } = parse(args, usage, nowVerb === undefined ? options : { ...options, ...nowOption }, {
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

  checkUnits(units, { glob: false })

  const scope = resolveScope(values)
  const command = controlArgs(scope, action, units, 'now' in values && values.now === true)

  if (values['dry-run'] === true) {
    if (values.json === true)
      printJson({ action, scope, dryRun: true, command, units: units.map(unit => ({ unit })) })
    else
      printPlanned(`${action} ${units.join(', ')}`, command.join(' '))

    return 0
  }

  const result = await executor.run(command)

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
      unitFileState: detail.unitFileState,
    }))
    : units.map(unit => ({
      unit,
      load: '',
      active: '',
      sub: '',
      mainPid: undefined,
      unitFileState: '',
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

    const running = item.active !== ''
      ? `${item.active}${item.sub !== '' ? ` (${item.sub})` : ''}${item.mainPid !== undefined ? `, pid ${item.mainPid}` : ''}`
      : undefined
    const state = nowVerb !== undefined && item.unitFileState !== '' ? [item.unitFileState, running].filter(part => part !== undefined).join(', ') : running

    console.log(marked(mark, `${PAST_TENSE[action]} ${item.unit}`, process.stdout, state))
  }

  return 0
}
