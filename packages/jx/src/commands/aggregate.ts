import type { ExitRow } from '@kaynooo/cli-kit'
import { jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { groupRecords, renderGroup, renderStats, statsRecords } from '../aggregate'
import { FORMAT_OPTION, loadStructuredInput, reading } from './shared'

const DEFAULT_TOP = 50

const GROUP_USAGE = `jx group <field> [file]: count and rank occurrences by field in JSON arrays, JSONL or CSV

Prints sorted counts, percentages and horizontal bars. Use --where to filter records before grouping and --top to keep only the top N buckets.`

const GROUP_EXITS: ExitRow[] = [
  [0, 'groups printed'],
  [1, 'input could not be read or parsed'],
  [2, 'a usage error'],
]

export async function groupCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, GROUP_USAGE, {
    format: FORMAT_OPTION,
    top: { type: 'string', short: 'n', description: `show only the top N groups (default ${DEFAULT_TOP} in the text output, all in --json)` },
    where: { type: 'string', short: 'w', description: 'filter records before grouping (e.g. status>=400 && env==prod)' },
    json: jsonOption('{field, total, unique, groups, otherGroups, otherCount}'),
  }, {
    exits: GROUP_EXITS,
    positionals: ['<field>', '[file]'],
    replaces: 'jq ... | sort | uniq -c | sort -rn and awk frequency tables on structured logs and CSVs',
    examples: [
      'jx group level logs.jsonl',
      ['jx group --top 10 --where "status>=500" route access.jsonl', 'top 10 failing routes'],
      ['jx group country users.csv', 'count CSV rows by column'],
    ],
  })

  const field = positionals[0]
  const fallbackTop = values.json === true ? undefined : DEFAULT_TOP
  const top = values.top === undefined ? fallbackTop : wholeNumber(values.top, 'top', 10, 1)
  const { data } = await loadStructuredInput(positionals[1], values.format)
  const result = reading(() => groupRecords(data, field, {
    ...(values.where === undefined ? {} : { where: values.where }),
    ...(top === undefined ? {} : { top }),
  }))

  if (values.json === true)
    printJson(result)
  else
    console.log(renderGroup(result))

  return 0
}

const STATS_USAGE = `jx stats <field> [file]: numeric statistics and distribution sparkline for JSON arrays, JSONL or CSV

Computes count, min, p50, p95, p99, max, mean, sum and a histogram sparkline for a numeric field.`

const STATS_EXITS: ExitRow[] = [
  [0, 'statistics printed'],
  [1, 'input could not be read or no numeric values found'],
  [2, 'a usage error'],
]

export async function statsCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, STATS_USAGE, {
    format: FORMAT_OPTION,
    where: { type: 'string', short: 'w', description: 'filter records before computing statistics (e.g. status==200)' },
    json: jsonOption('{field, count, skipped, min, p50, p95, p99, max, mean, sum, histogram}'),
  }, {
    exits: STATS_EXITS,
    positionals: ['<field>', '[file]'],
    replaces: 'awk and python one-liners for min/max/mean/percentiles on JSONL logs and CSV files',
    examples: [
      'jx stats latency_ms logs.jsonl',
      ['jx stats --where "status==200" duration requests.csv', 'latency distribution for 200 responses'],
      ['cat metrics.jsonl | jx stats --json value', 'machine-readable numeric summary from stdin'],
    ],
  })

  const field = positionals[0]
  const { data } = await loadStructuredInput(positionals[1], values.format)
  const result = reading(() => statsRecords(data, field, {
    ...(values.where === undefined ? {} : { where: values.where }),
  }))

  if (values.json === true)
    printJson(result)
  else
    console.log(renderStats(result))

  return 0
}
