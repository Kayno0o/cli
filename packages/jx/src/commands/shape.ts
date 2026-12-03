import type { ExitRow } from '@kaynooo/cli-kit'
import { jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { inspectShape, renderShape, rootSummary } from '../shape'
import { FORMAT_OPTION, loadStructuredInput } from './shared'

const SHAPE_USAGE = `jx shape [file]: compact structural schema of JSON, JSONC, YAML, TOML, JSONL or CSV

Shows keys, inferred types, optionality, array lengths, distinct counts and short sample values. Values under secret-named keys are masked by default (--no-mask to show them).`

const SHAPE_EXITS: ExitRow[] = [
  [0, 'shape printed'],
  [1, 'input could not be read or parsed'],
  [2, 'a usage error'],
]

export async function shapeCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, SHAPE_USAGE, {
    format: FORMAT_OPTION,
    depth: { type: 'string', short: 'd', description: 'maximum nesting depth to inspect (default 4)' },
    mask: { type: 'boolean', default: true, negative: 'show sample values of secret-named keys unmasked' },
    json: jsonOption('{format, rootType, count?, schema}'),
  }, {
    allowNegative: true,
    exits: SHAPE_EXITS,
    positionals: ['[file]'],
    replaces: 'jq keys/type chains and ad-hoc scripts for inspecting unfamiliar JSON, YAML, JSONL or CSV files',
    examples: [
      'jx shape package.json',
      ['jx shape --depth 2 events.jsonl', 'inspect a large JSONL file at depth 2'],
      ['jx shape users.csv', 'inferred column types, distinct counts and samples'],
      ['jx shape --no-mask config.yaml', 'show secret-named sample values unmasked'],
    ],
  })

  const maxDepth = wholeNumber(values.depth, 'depth', 4, 1)
  const mask = values.mask !== false
  const { format, data } = await loadStructuredInput(positionals[0], values.format)
  const schema = inspectShape(data, { maxDepth, mask })

  if (values.json === true)
    printJson({ format, ...rootSummary(data), schema })
  else
    console.log(renderShape(schema))

  return 0
}
