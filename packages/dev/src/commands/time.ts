import type { ExitRow } from '@kaynooo/cli-kit'
import { jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { evaluateCron } from '../cron'
import { convert } from '../ts'
import { printRows, reading, textInput, ZONE_OPTION, zoneOf } from './shared'

const TS_USAGE = `dev ts [value]: a time as local and UTC dates, whatever it is written as

The value is epoch seconds or milliseconds (told apart by size: from 1e11 up it is milliseconds), an ISO date or date-time (read in the local zone when it gives none), or a duration such as 90m or 2h30m, shown with the date that far from now. Without a value it is now; "-" reads the value on stdin.`

const TS_EXITS: ExitRow[] = [[0, 'it converted the value'], [1, 'it is none of those'], [2, 'a usage error']]

const TS_OPTIONS = {
  zone: ZONE_OPTION,
  json: jsonOption('{kind, ms, seconds, local, utc, relative} or, for a duration, {kind, ms, seconds, human, fromNow}'),
} as const

export async function ts(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, TS_USAGE, TS_OPTIONS, {
    exits: TS_EXITS,
    positionals: ['[value]'],
    replaces: 'date -d @<seconds> and date -u, and doing the milliseconds division by hand',
    examples: ['dev ts 1700000000', ['dev ts 2h30m', 'the date 2h30m from now'], ['dev ts 2024-05-06T08:09:10Z --zone Europe/Paris', 'that instant in Paris']],
  })
  const zone = zoneOf(values.zone)
  const value = positionals[0] === '-' ? await textInput(undefined, 'the value') : positionals[0]
  const converted = reading(() => convert(value, { timeZone: zone }))

  if (values.json === true) {
    printJson(converted)

    return 0
  }

  if (converted.kind === 'duration') {
    printRows([['human', converted.human], ['seconds', String(converted.seconds)], ['ms', String(converted.ms)], ['from now', `${converted.fromNow.local}  ${converted.fromNow.utc}`]])

    return 0
  }

  printRows([['local', converted.local], ['utc', converted.utc], ['seconds', String(converted.seconds)], ['ms', String(converted.ms)], ['relative', converted.relative]])

  return 0
}

const CRON_USAGE = `dev cron <expression> [-n <count>] [--zone <iana>]: explains a 5-field cron schedule (or @macro) and lists its next run times`

const CRON_EXITS: ExitRow[] = [[0, 'it explained the schedule'], [1, 'the cron expression is invalid'], [2, 'a usage error']]

export function cron(args: string[]): number {
  const { values, positionals } = parse(args, CRON_USAGE, {
    n: { type: 'string', short: 'n', description: 'how many upcoming runs to show (default 5)' },
    zone: ZONE_OPTION,
    json: jsonOption('{expression, normalized, description, next: [{iso, local, utc}]}'),
  }, {
    exits: CRON_EXITS,
    positionals: ['<expression>'],
    replaces: 'opening crontab.guru to check a schedule',
    examples: ['dev cron "*/15 * * * *"', ['dev cron "30 9 * * 1-5" --zone Europe/Paris', 'weekdays at 09:30 Paris time'], 'dev cron @daily'],
  })
  const count = wholeNumber(values.n, 'n', 5)
  const zone = zoneOf(values.zone)
  const schedule = reading(() => evaluateCron(positionals[0], count, Date.now(), zone))

  if (values.json === true) {
    printJson(schedule)

    return 0
  }

  const rows: [string, string][] = [
    ['schedule', schedule.description],
    ...schedule.normalized === schedule.expression ? [] : [['expanded', schedule.normalized] as [string, string]],
    ...schedule.next.map((run, index): [string, string] => [index === 0 ? 'next' : '', `${run.local}  (${run.utc})`]),
  ]

  printRows(rows)

  return 0
}
