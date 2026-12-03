import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { fail, jsonOption, marked, parse, planned, printJson } from '@kaynooo/cli-kit'
import { renderDiff } from '../diff'
import { stringifyData } from '../formats'
import { applyDel, applySet, parseAssignment, writeAtomic } from '../patch'
import { FORMAT_OPTION, loadEditableFile, reading } from './shared'

const SET_USAGE = `jx set <file> <path>=<value>...: atomically set one or more paths in a JSON, YAML or TOML file

Values are parsed as JSON literals (true, 42, ["a"], {"k":"v"}) or plain strings; pass --string to force string values. Writes atomically via temp file + rename.`

const SET_EXITS: ExitRow[] = [
  [0, 'file updated (or previewed with --dry-run/--diff)'],
  [1, 'file could not be read, parsed or written'],
  [2, 'a usage error'],
]

export async function setCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, SET_USAGE, {
    'format': FORMAT_OPTION,
    'string': { type: 'boolean', short: 's', description: 'store values as strings without parsing JSON literals' },
    'dry-run': { type: 'boolean', description: 'preview changes without writing the file' },
    'diff': { type: 'boolean', description: 'show path-level diff without writing the file' },
    'compact': { type: 'boolean', short: 'c', description: 'single-line JSON output when writing JSON' },
    'json': jsonOption('{file, format, dryRun, changes}'),
  }, {
    exits: SET_EXITS,
    positionals: ['<file>', '<path=value>...'],
    replaces: 'jq ... > tmp && mv tmp file and python scripts to patch config files',
    examples: [
      'jx set package.json version=1.2.3',
      ['jx set config.yaml server.port=8080 debug=true', 'set multiple typed fields at once'],
      ['jx set --string config.json pin=0123', 'force a string value'],
      ['jx set --diff config.toml retries=5', 'preview changes without writing'],
    ],
  })

  const [file, ...rawAssignments] = positionals
  const assignments = reading(() => rawAssignments.map(expr => parseAssignment(expr, values.string === true)))
  const { format, data } = await loadEditableFile(file, values.format)
  const { next, changes } = reading(() => applySet(data, assignments))
  const serialized = reading(() => `${stringifyData(format, next, values.compact === true)}\n`)
  const dryRun = values['dry-run'] === true || values.diff === true

  if (!dryRun) {
    try {
      await writeAtomic(file, serialized)
    }
    catch (error) {
      fail(`could not write ${file}: ${error instanceof Error ? error.message : String(error)}`, 1)
    }
  }

  if (values.json === true) {
    printJson({ file, format, dryRun, changes })
  }
  else if (values.diff === true) {
    console.log(renderDiff(changes))
  }
  else if (values['dry-run'] === true) {
    console.log(planned(`update ${file}`, `(${changes.length} ${changes.length === 1 ? 'change' : 'changes'})`))
    console.log(renderDiff(changes))
  }
  else {
    console.log(marked('ok', `updated ${file}`, process.stdout, `(${changes.length} ${changes.length === 1 ? 'change' : 'changes'})`))
  }

  return 0
}

const DEL_USAGE = `jx del <file> <path>...: atomically delete one or more paths from a JSON, YAML or TOML file

Removes object keys or array elements at the given paths and writes the file atomically via temp file + rename.`

const DEL_EXITS: ExitRow[] = [
  [0, 'file updated (or previewed with --dry-run/--diff)'],
  [1, 'file could not be read, path not found or write failed'],
  [2, 'a usage error'],
]

export async function delCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DEL_USAGE, {
    'format': FORMAT_OPTION,
    'dry-run': { type: 'boolean', description: 'preview deletions without writing the file' },
    'diff': { type: 'boolean', description: 'show path-level diff without writing the file' },
    'compact': { type: 'boolean', short: 'c', description: 'single-line JSON output when writing JSON' },
    'json': jsonOption('{file, format, dryRun, changes}'),
  }, {
    exits: DEL_EXITS,
    positionals: ['<file>', '<path>...'],
    replaces: 'jq "del(.a.b)" > tmp && mv tmp file and python scripts to remove keys',
    examples: [
      'jx del package.json scripts.legacy',
      ['jx del config.yaml debug features[0]', 'delete multiple paths atomically'],
      ['jx del --dry-run config.toml obsolete', 'preview deletion without writing'],
    ],
  })

  const [file, ...paths] = positionals
  const { format, data } = await loadEditableFile(file, values.format)
  const { next, changes } = reading(() => applyDel(data, paths))
  const serialized = reading(() => `${stringifyData(format, next, values.compact === true)}\n`)
  const dryRun = values['dry-run'] === true || values.diff === true

  if (!dryRun) {
    try {
      await writeAtomic(file, serialized)
    }
    catch (error) {
      fail(`could not write ${file}: ${error instanceof Error ? error.message : String(error)}`, 1)
    }
  }

  if (values.json === true) {
    printJson({ file, format, dryRun, changes })
  }
  else if (values.diff === true) {
    console.log(renderDiff(changes))
  }
  else if (values['dry-run'] === true) {
    console.log(planned(`update ${file}`, `(${changes.length} ${changes.length === 1 ? 'change' : 'changes'})`))
    console.log(renderDiff(changes))
  }
  else {
    console.log(marked('ok', `updated ${file}`, process.stdout, `(${changes.length} ${changes.length === 1 ? 'change' : 'changes'})`))
  }

  return 0
}
