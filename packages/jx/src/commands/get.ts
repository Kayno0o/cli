import type { ExitRow } from '@kaynooo/cli-kit'
import { fail, isTemporal, jsonOption, parse, printJson, rawBigint } from '@kaynooo/cli-kit'
import { parsePath, queryPath } from '../path'
import { FORMAT_OPTION, loadStructuredInput, reading } from './shared'

const GET_USAGE = `jx get <path> [file]: query values from JSON, JSONC, YAML, TOML, JSONL or CSV

Supports dot/bracket paths (.a.b, a.b[0].c), wildcards (items[*].name), slices (items[0:3]), and filters (items[?status==error].msg). Use '.' for the root.`

const GET_EXITS: ExitRow[] = [
  [0, 'value found and printed'],
  [1, 'input could not be read or path not found'],
  [2, 'a usage error'],
]

function formatRawItem(item: unknown): string {
  if (typeof item === 'string')
    return item

  return item === null || typeof item === 'number' || typeof item === 'boolean' || typeof item === 'bigint' ? String(item) : JSON.stringify(item, rawBigint)
}

function formatRaw(value: unknown, compact: boolean): string {
  if (typeof value === 'string')
    return value

  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || isTemporal(value))
    return String(value)

  if (value instanceof Date)
    return value.toISOString()

  if (Array.isArray(value))
    return value.map(formatRawItem).join('\n')

  return JSON.stringify(value, rawBigint, compact ? undefined : 2)
}

export async function getCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, GET_USAGE, {
    format: FORMAT_OPTION,
    raw: { type: 'boolean', short: 'r', description: 'print strings unquoted and arrays one item per line' },
    compact: { type: 'boolean', short: 'c', description: 'single-line JSON output' },
    json: jsonOption('the matched JSON value'),
  }, {
    exits: GET_EXITS,
    positionals: ['<path>', '[file]'],
    replaces: 'jq, yq and python -c "import json..." for reading fields out of structured files',
    examples: [
      'jx get .version package.json',
      ['jx get "items[*].name" data.yaml', 'extract a field from every array element'],
      ['jx get "items[?status==error].msg" logs.jsonl', 'filter records and pick a field'],
      ['cat data.json | jx get -r .user.email', 'unquoted output from stdin'],
    ],
  })

  const pathExpr = positionals[0]
  const file = positionals[1]
  const segments = reading(() => parsePath(pathExpr))
  const { data } = await loadStructuredInput(file, values.format)
  const result = queryPath(data, segments)

  if (!result.found)
    return fail(`path not found: ${pathExpr}`, 1)

  if (values.json === true)
    printJson(result.value)
  else if (values.raw === true)
    console.log(formatRaw(result.value, values.compact === true))
  else
    console.log(JSON.stringify(result.value, rawBigint, values.compact === true ? undefined : 2))

  return 0
}
