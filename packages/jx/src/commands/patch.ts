import type { ExitRow } from '@kaynooo/cli-kit'
import type { EditableFormat } from '../formats'
import type { Patched } from '../patch'
import process from 'node:process'
import { fail, jsonOption, marked, parse, planned, printJson, writeAtomic } from '@kaynooo/cli-kit'
import { renderDiff } from '../diff'
import { applyDel, applySet, assertStorable, parseAssignment, renderPatched } from '../patch'
import { FORMAT_OPTION, loadEditableFile, reading } from './shared'

const SET_USAGE = `jx set <file> <path>=<value>...: atomically set one or more paths in a JSON, YAML or TOML file

Values are parsed as JSON literals (true, 42, ["a"], {"k":"v"}) or plain strings; pass --string to force string values. Writes atomically via temp file + rename, keeping the file's mode and writing through a symlink. Comments survive in JSON, JSONC and YAML; a TOML file with comments is refused.`

const SET_EXITS: ExitRow[] = [
  [0, 'file updated (or previewed with --dry-run/--diff)'],
  [1, 'file could not be read, parsed or written'],
  [2, 'a usage error'],
]

interface Saving {
  file: string
  format: EditableFormat
  text: string
  data: unknown
  patched: Patched
  compact: boolean
  dryRun: boolean
  diff: boolean
  json: boolean
}

function countChanges(count: number): string {
  return `(${count} ${count === 1 ? 'change' : 'changes'})`
}

// Writes the patched file (unless previewing) and prints what changed; a patch that changes nothing leaves the file alone.
async function save({ file, format, text, data, patched, compact, dryRun, diff, json }: Saving): Promise<number> {
  const { changes } = patched

  if (changes.length > 0) {
    const serialized = reading(() => renderPatched(format, text, data, patched, compact))

    if (!dryRun) {
      try {
        await writeAtomic(file, serialized)
      }
      catch (error) {
        fail(`could not write ${file}: ${error instanceof Error ? error.message : String(error)}`, 1)
      }
    }
  }

  if (json) {
    printJson({ file, format, dryRun, changes })
  }
  else if (diff) {
    console.log(renderDiff(changes))
  }
  else if (dryRun) {
    console.log(planned(`update ${file}`, countChanges(changes.length)))
    console.log(renderDiff(changes))
  }
  else if (changes.length === 0) {
    console.log(marked('ok', `no changes to ${file}`, process.stdout))
  }
  else {
    console.log(marked('ok', `updated ${file}`, process.stdout, countChanges(changes.length)))
  }

  return 0
}

export async function setCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, SET_USAGE, {
    'format': FORMAT_OPTION,
    'string': { type: 'boolean', short: 's', description: 'store values as strings without parsing JSON literals' },
    'dry-run': { type: 'boolean', description: 'preview changes without writing the file' },
    'diff': { type: 'boolean', description: 'show path-level diff without writing the file' },
    'compact': { type: 'boolean', short: 'c', description: 'rewrite JSON on a single line instead of patching it in place' },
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
  const { format, data, text } = await loadEditableFile(file, values.format)

  reading(() => assertStorable(format, assignments))

  return save({
    file,
    format,
    text,
    data,
    patched: reading(() => applySet(data, assignments)),
    compact: values.compact === true,
    dryRun: values['dry-run'] === true || values.diff === true,
    diff: values.diff === true,
    json: values.json === true,
  })
}

const DEL_USAGE = `jx del <file> <path>...: atomically delete one or more paths from a JSON, YAML or TOML file

Removes object keys or array elements at the given paths and writes the file atomically via temp file + rename. Comments survive in JSON, JSONC and YAML; a TOML file with comments is refused.`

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
    'compact': { type: 'boolean', short: 'c', description: 'rewrite JSON on a single line instead of patching it in place' },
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
  const { format, data, text } = await loadEditableFile(file, values.format)

  return save({
    file,
    format,
    text,
    data,
    patched: reading(() => applyDel(data, paths)),
    compact: values.compact === true,
    dryRun: values['dry-run'] === true || values.diff === true,
    diff: values.diff === true,
    json: values.json === true,
  })
}
