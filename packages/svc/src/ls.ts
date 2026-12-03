import type { ExitRow } from '@kaynooo/cli-kit'
import type { SystemdExecutor } from './systemd'
import process from 'node:process'
import { fail, isInteractive, jsonOption, note, paint, parse, printHeader, printJson, problem, table } from '@kaynooo/cli-kit'
import { heightFor, pick } from '@kaynooo/cli-kit/picker'
import { compileRegex, formatActiveCell, formatSubCell, resolveScope, SCOPE_OPTIONS } from './helpers'
import { statusCmd } from './status'
import { bunExecutor, listUnits } from './systemd'

const usage = `svc ls [pattern]

Lists systemd services for the user bus (default) or system bus (--system).
Optionally filters units by a case-insensitive regex or substring matching the unit name or description.`

const EXITS: ExitRow[] = [
  [0, 'units listed'],
  [1, 'no unit matched the pattern or systemctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  all: { type: 'boolean', short: 'a', description: 'include inactive and dead units' },
  failed: { type: 'boolean', description: 'show only failed units' },
  type: { type: 'string', short: 't', default: 'service', description: 'unit type to list (service, timer, socket, all)' },
  pick: { type: 'boolean', short: 'p', description: 'open an interactive fuzzy picker on a terminal to inspect a unit' },
  json: jsonOption('[{ unit, load, active, sub, description }]'),
} as const

export async function lsCmd(args: string[], executor: SystemdExecutor = bunExecutor): Promise<number> {
  const { values, positionals } = parse(args, usage, options, {
    positionals: ['[pattern]'],
    exits: EXITS,
    examples: [
      ['svc ls', 'list active user services'],
      ['svc ls --failed', 'list failed user services'],
      ['svc ls nginx --system', 'filter system services matching nginx'],
      ['svc ls --all --json', 'list all user services as JSON'],
    ],
  })

  const [pattern] = positionals
  const regex = compileRegex(pattern, '<pattern>')
  const scope = resolveScope(values)
  const { units, error } = await listUnits(scope, {
    type: values.type,
    all: values.all === true,
    failed: values.failed === true,
  }, executor)

  if (error !== undefined)
    fail(error, 1)

  const filtered = regex === undefined
    ? units
    : units.filter(unit => regex.test(unit.unit) || regex.test(unit.description))

  if (pattern !== undefined && filtered.length === 0) {
    if (values.json === true)
      printJson([])
    else
      problem(`no unit matched ${pattern}`)

    return 1
  }

  if (values.pick === true) {
    if (!isInteractive())
      fail('--pick requires an interactive terminal', 1)

    if (filtered.length === 0) {
      note('no units to pick')

      return 0
    }

    const picked = await pick(
      filtered.map(unit => ({
        hidden: [unit.unit],
        cells: [unit.unit, formatActiveCell(unit.active, unit.sub, process.stderr), unit.sub, unit.description],
      })),
      {
        prompt: `svc (${scope})> `,
        header: 'Enter to inspect unit status',
        searched: 2,
        height: heightFor(filtered.length),
      },
    )

    if (picked === undefined || picked.hidden[0] === undefined)
      return 0

    return statusCmd([picked.hidden[0], scope === 'system' ? '--system' : '--user'], executor)
  }

  if (values.json === true) {
    printJson(filtered)

    return 0
  }

  if (filtered.length === 0) {
    note(values.failed === true ? `no failed ${scope} units` : `no ${scope} units found`)

    return 0
  }

  const colors = paint(process.stdout)

  printHeader('svc ls', `${scope} · ${filtered.length} ${filtered.length === 1 ? 'unit' : 'units'}`)
  console.log(table([
    ['UNIT', 'LOAD', 'ACTIVE', 'SUB', 'DESCRIPTION'],
    ...filtered.map(unit => [
      unit.unit,
      colors.dim(unit.load),
      formatActiveCell(unit.active, unit.sub),
      formatSubCell(unit.active, unit.sub),
      colors.dim(unit.description),
    ]),
  ], { header: true, fit: process.stdout.columns }))

  return 0
}
