import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { duration, formatDuration, jsonOption, parse, printHeader, printJson, readUsage, section, summarizeUsage, table, usagePath } from '@kaynooo/cli-kit'

const STATS_USAGE = `cli stats [--since 7d] [--mode <terminal|agent|ci|pipe>] [--json]: how often each bin ran, and the usage errors by the option it did not know

Every bin records each run in ~/.local/state/kaynooo-cli/usage.jsonl: the bin, its command, the flag names it saw (never a value or an argument), the exit code, how long it took, its output mode and the unknown option of a usage error.
The commands whose 90th percentile took a second or more are listed slowest first; failed counts exits other than 0 and 2. Set \`KAYNOOO_CLI_NO_USAGE=1\` to stop recording; \`guard\` never records.`

const SLOW_MS = 1000
const STATS_EXITS: ExitRow[] = [[0, 'it printed the summary'], [2, 'a usage error']]

const STATS_OPTIONS = {
  since: { type: 'string', description: 'only the runs this recent (7d, 12h)' },
  mode: { type: 'string', choices: ['terminal', 'agent', 'ci', 'pipe'] as const, description: 'only the runs in this output mode' },
  json: jsonOption('{runs, bins: [{bin, runs, failed, usageErrors}], commands: [{bin, command, runs, failed, usageErrors}], usageErrors: [{bin, command?, unknown, count}], durations: [{bin, command?, runs, median, p90}] in ms, slowest p90 first}'),
} as const

export async function stats(args: string[], path = usagePath()): Promise<number> {
  const { values } = parse(args, STATS_USAGE, STATS_OPTIONS, { positionals: [], exits: STATS_EXITS, examples: ['cli stats', ['cli stats --since 7d', 'the last week'], ['cli stats --mode agent', 'only runs from coding agents']] })
  const window = values.since === undefined ? undefined : duration(values.since, 'since', 0, 'h')
  const summary = summarizeUsage(await readUsage(path, window === undefined ? 0 : Date.now() - window, values.mode))

  if (values.json === true) {
    printJson(summary)

    return 0
  }

  if (summary.runs === 0) {
    console.log('no run recorded')

    return 0
  }

  printHeader('cli', `stats · ${summary.runs} runs`)
  console.log(`${summary.runs} runs\n\n${table(summary.bins.map(each => [each.bin, String(each.runs), `${each.failed} failed`, `${each.usageErrors} usage errors`]))}`)

  const busy = summary.commands.filter(each => each.failed + each.usageErrors > 0).toSorted((a, b) => b.failed + b.usageErrors - (a.failed + a.usageErrors)).slice(0, 15)

  if (busy.length > 0)
    console.log(`\n${section('commands with failures or usage errors', busy.length, process.stdout)}\n${table(busy.map(each => [`${each.bin} ${each.command}`, String(each.runs), `${each.failed} failed`, `${each.usageErrors} usage errors`]))}`)

  if (summary.usageErrors.length > 0)
    console.log(`\n${section('unknown options', summary.usageErrors.length, process.stdout)}\n${table(summary.usageErrors.map(each => [`${each.bin}${each.command === undefined ? '' : ` ${each.command}`}`, each.unknown, `${each.count}x`]))}`)

  const slow = summary.durations.filter(each => each.p90 >= SLOW_MS).slice(0, 15)

  if (slow.length > 0)
    console.log(`\n${section('slowest commands', slow.length, process.stdout)}\n${table(slow.map(each => [`${each.bin}${each.command === undefined ? '' : ` ${each.command}`}`, `${each.runs} timed`, `median ${formatDuration(each.median)}`, `p90 ${formatDuration(each.p90)}`]))}`)

  return 0
}
