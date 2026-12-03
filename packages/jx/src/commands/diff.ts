import type { ExitRow } from '@kaynooo/cli-kit'
import { badUsage, jsonOption, parse, printJson } from '@kaynooo/cli-kit'
import { renderDiff, semanticDiff } from '../diff'
import { FORMAT_CHOICES, loadStructuredInput, reading } from './shared'

const DIFF_USAGE = `jx diff <fileA> <fileB>: semantic diff between two structured files

Ignores key order and whitespace, and works across formats (e.g. JSON vs YAML). Exits 0 when semantically equal and 1 when differences exist.`

const DIFF_EXITS: ExitRow[] = [
  [0, 'files are semantically equal'],
  [1, 'files differ or could not be read'],
  [2, 'a usage error'],
]

export async function diffCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DIFF_USAGE, {
    'format-a': { type: 'string', choices: FORMAT_CHOICES, description: 'override format of <fileA>' },
    'format-b': { type: 'string', choices: FORMAT_CHOICES, description: 'override format of <fileB>' },
    'ignore': { type: 'string', short: 'i', multiple: true, description: 'path pattern to ignore (repeatable, e.g. meta.updatedAt or items[*].id)' },
    'json': jsonOption('{equal, changes}'),
  }, {
    exits: DIFF_EXITS,
    positionals: ['<fileA>', '<fileB>'],
    replaces: 'diff <(jq -S . a.json) <(jq -S . b.json) and yq comparisons',
    examples: [
      'jx diff a.json b.json',
      ['jx diff config.json config.yaml', 'compare across formats'],
      ['jx diff -i meta.updatedAt -i "items[*].id" old.json new.json', 'ignore volatile fields'],
    ],
  })

  const fileA = positionals[0]
  const fileB = positionals[1]

  if (fileA === '-' && fileB === '-')
    badUsage('only one of <fileA> and <fileB> can be stdin (-)')

  const [left, right] = await Promise.all([
    loadStructuredInput(fileA, values['format-a']),
    loadStructuredInput(fileB, values['format-b']),
  ])

  const changes = reading(() => semanticDiff(left.data, right.data, { ignore: values.ignore ?? [] }))
  const equal = changes.length === 0

  if (values.json === true)
    printJson({ equal, changes })
  else
    console.log(renderDiff(changes))

  return equal ? 0 : 1
}
