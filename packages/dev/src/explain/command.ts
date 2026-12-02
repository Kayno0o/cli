import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, jsonOption, parse, printJson } from '@kaynooo/cli-kit'
import { shellQuote } from '@kaynooo/cli-kit/shell'
import { analyze } from './analyze'
import { render } from './render'

const USAGE = `dev explain [options] <command line>: explains a shell command line, each option matched to what its man page says

Pass a bare command directly (dev explain tar -xzvf a.tgz), quote a pipeline (dev explain 'tar -xzf a.tgz | head'), put it after --, or pipe it on stdin.
Unwraps sudo, env, out, slot and similar wrappers automatically, handles git global flags before subcommands, and caches parsed man pages.
A command is looked up in the man pages on this machine; one with no man page is listed with its words unexplained, unless --run-help reads its options from '<command> --help' (or KIT_HELP=json for @kaynooo/cli tools), which runs the command (a program found on PATH only, 3 seconds), so use it for commands you trust.`

const EXITS: ExitRow[] = [[0, 'it explained the line'], [2, 'a usage error']]

const OPTIONS = {
  'run-help': { type: 'boolean', description: 'for a command with no man page, run `<command> --help` and read its options (runs the command)' },
  'json': jsonOption('{line, commands: [{name, page, source, summary, wrappers?, notes, redirects, substitutions, next}]}'),
} as const

const OWN_BOOL_FLAGS = new Set(['--run-help', '--json', '--plain', '-h', '--help', '--help=json'])
const OWN_VALUE_FLAGS = new Set(['--color'])

// Allows bare commands like `dev explain tar -xzf a.tgz` or `dev explain curl -v` without a leading `--`, while keeping own flags before the command and rejecting unknown leading flags (`dev explain --bogus`) via `parse`.
function normalizeArgs(args: string[]): string[] {
  let firstPositional = -1

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!

    // An explicit `--` before any positional already separates flags from the command.
    if (token === '--')
      return args

    if (token.startsWith('-') && token !== '-') {
      if (OWN_BOOL_FLAGS.has(token))
        continue

      if (OWN_VALUE_FLAGS.has(token)) {
        i++

        continue
      }

      const eq = token.indexOf('=')

      if (eq !== -1 && OWN_VALUE_FLAGS.has(token.slice(0, eq)))
        continue

      return args
    }

    firstPositional = i

    break
  }

  return firstPositional === -1 ? args : [...args.slice(0, firstPositional), '--', ...args.slice(firstPositional)]
}

export async function explain(args: string[]): Promise<number> {
  const normalized = normalizeArgs(args)
  const { values, positionals, rest } = parse(normalized, USAGE, OPTIONS, { rest: true, exits: EXITS, replaces: 'explainshell in a browser, reading man pages for each flag', examples: ['dev explain tar -xzvf a.tgz -C /tmp', 'dev explain \'tar -xzvf a.tgz | head\'', 'dev explain git -C /repo commit -am fix'] })
  const typed = rest !== undefined && rest.length > 0
    ? [...positionals.map(String), ...(rest.length === 1 && positionals.length === 0 && !args.includes('--') ? rest : rest.map(shellQuote))].join(' ')
    : positionals.map(String).join(' ')
  const line = typed === '' && !process.stdin.isTTY ? (await Bun.stdin.text()).trim() : typed

  if (line === '')
    badUsage('give the command line to explain, directly, quoted or after --')

  const result = analyze(line, { runHelp: values['run-help'] === true })

  if (values.json === true)
    printJson(result)
  else
    console.log(render(result, process.stdout).join('\n'))

  return 0
}
