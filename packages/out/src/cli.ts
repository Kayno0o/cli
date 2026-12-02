#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, completion, copyOption, duration, isStdinPiped, jsonOption, parse, printJson, runCli, wholeNumber } from '@kaynooo/cli-kit'
import { errs } from './errs'
import { FOLD_LINES } from './fold'
import { readPiped, run } from './run'
import { grepLog, printLast, printList, showLog } from './saved'
import { readEntries, renderSummary, statsPath, summarize } from './stats'

const RUN_USAGE = `out [-n <lines>] [--fold] -- <command> [args...]
<command> | out [-n <lines>]

Runs the command and shortens its output when it is long, exiting with its code, or shortens output piped on stdin.
On a human terminal, commands stream live with ANSI preserved unless --fold is passed; in agent, CI or pipe mode long output is folded and recognised build/test errors are surfaced first.`

const RUN_EXITS: ExitRow[] = [
  [0, 'the command succeeded, or piped input was shortened'],
  ['its own', 'the exit code of a command that failed'],
  [126, 'the command cannot be run (not executable)'],
  [127, 'the command cannot be started'],
  [2, 'a usage error'],
]

const RUN_OPTIONS = {
  lines: { type: 'string', short: 'n', description: 'longest output left untouched (default 150)' },
  fold: { type: 'boolean', description: 'fold long output even on a human terminal' },
  was: { type: 'string', multiple: true, description: 'a tail, head or grep stage out stands in for, so the stats count against what it would have printed (repeatable, in pipeline order)' },
} as const

const LOGS_USAGE = `out logs [--json]

Lists saved logs across out, check and errs, newest first.`

const LAST_USAGE = `out last [--copy]

Prints the path of the most recent saved log across out, check and errs.`

const GREP_USAGE = `out grep [-i] [-C <n>] [--log <name>] [--json] <regex>

Prints lines of a saved log matching a regular expression, with 1-indexed line numbers.`

const SHOW_USAGE = `out show [--log <name>] [--json] <from-to>

Prints a 1-indexed line or range (<line> or <from>-<to>) from a saved log.`

const STATS_USAGE = `out stats [--since <dur>] [--json]

Prints the runs recorded and estimated tokens saved.`

async function logsCmd(args: string[]): Promise<number> {
  const parsed = parse(args, LOGS_USAGE, {
    json: jsonOption('[{source, path, size, mtimeMs}]'),
  }, {
    positionals: [],
    exits: [[0, 'listed saved logs'], [1, 'no saved log'], [2, 'a usage error']],
    examples: ['out logs', 'out ls --json'],
  })

  return printList(parsed.values.json === true)
}

async function lastCmd(args: string[]): Promise<number> {
  const parsed = parse(args, LAST_USAGE, {
    copy: copyOption('the path printed'),
  }, {
    positionals: [],
    exits: [[0, 'printed the latest saved log path'], [2, 'no saved log or a usage error']],
    examples: ['out last', 'out last --copy'],
  })

  return printLast(parsed.values.copy === true)
}

async function grepCmd(args: string[]): Promise<number> {
  const parsed = parse(args, GREP_USAGE, {
    'ignore-case': { type: 'boolean', short: 'i', description: 'match case-insensitively' },
    'context': { type: 'string', short: 'C', description: 'lines of context around each match' },
    'log': { type: 'string', description: 'saved log to read (name or path) instead of the latest' },
    'json': jsonOption('{path, matches: [{line, matched, text}]}'),
  }, {
    positionals: ['<regex>'],
    exits: [[0, 'matching lines printed'], [1, 'no line matched'], [2, 'a usage error or no such saved log']],
    examples: ['out grep "error TS"', ['out grep -i -C 2 timeout', 'case-insensitive with 2 lines of context']],
  })
  const [pattern] = parsed.positionals

  return grepLog(pattern, parsed.values.log, {
    ignoreCase: parsed.values['ignore-case'] === true,
    context: parsed.values.context === undefined ? 0 : wholeNumber(parsed.values.context, 'context', 0, 0),
    json: parsed.values.json === true,
  })
}

async function showCmd(args: string[]): Promise<number> {
  const parsed = parse(args, SHOW_USAGE, {
    log: { type: 'string', description: 'saved log to read (name or path) instead of the latest' },
    json: jsonOption('{path, from, to, total, lines}'),
  }, {
    positionals: ['<from-to>'],
    exits: [[0, 'lines printed'], [1, 'line range starts past the end of the log'], [2, 'a usage error or no such saved log']],
    examples: ['out show 1-40', 'out show 25 --log build.log'],
  })
  const [span] = parsed.positionals

  return showLog(span, parsed.values.log, parsed.values.json === true)
}

async function statsCmd(args: string[]): Promise<number> {
  const parsed = parse(args, STATS_USAGE, {
    since: { type: 'string', description: 'only runs this recent (7d, 12h)' },
    json: jsonOption('{runs, folded, bytes, shown, tokensSaved, cap, foldedShare, commands}'),
  }, {
    positionals: [],
    exits: [[0, 'printed recorded runs and tokens saved'], [2, 'a usage error']],
    examples: ['out stats', 'out stats --since 7d', 'out stats --json'],
  })
  const since = parsed.values.since
  const window = since === undefined ? undefined : duration(since, 'since', 0, 'h')
  const summary = summarize(await readEntries(statsPath(), window === undefined ? 0 : Date.now() - window))

  if (parsed.values.json === true)
    printJson(summary)
  else
    console.log(renderSummary(summary, since === undefined ? 'recorded' : `in the last ${since}`))

  return 0
}

type LegacyRead = 'list' | 'last' | 'stats' | 'grep' | 'show'

// Routes legacy flag spellings (`out --list`, `out --last`, `out --stats`, `out --grep <re>`, `out --show <span>`) before `--` to their subcommands.
async function tryLegacyRead(args: string[]): Promise<number | undefined> {
  const sep = args.indexOf('--')
  const head = sep === -1 ? args : args.slice(0, sep)
  const tail = sep === -1 ? [] : args.slice(sep)
  const found: LegacyRead[] = []
  const forwarded: string[] = []

  for (const arg of head) {
    if (arg === '--list' || arg === '--last' || arg === '--stats') {
      found.push(arg.slice(2) as LegacyRead)
    }
    else if (arg === '--grep' || arg === '--show') {
      found.push(arg.slice(2) as LegacyRead)
    }
    else if (arg.startsWith('--grep=') || arg.startsWith('--show=')) {
      const eq = arg.indexOf('=')

      found.push(arg.slice(2, eq) as LegacyRead)
      forwarded.push(arg.slice(eq + 1))
    }
    else {
      forwarded.push(arg)
    }
  }

  if (found.length === 0)
    return undefined

  if (found.length > 1)
    badUsage('give one of logs, last, grep, show and stats')

  const rest = [...forwarded, ...tail]

  switch (found[0]!) {
    case 'list':
      return logsCmd(rest)
    case 'last':
      return lastCmd(rest)
    case 'stats':
      return statsCmd(rest)
    case 'grep':
      return grepCmd(rest)
    case 'show':
      return showCmd(rest)
  }
}

async function runCmd(args: string[]): Promise<number> {
  if (!completion.active) {
    const legacy = await tryLegacyRead(args)

    if (legacy !== undefined)
      return legacy
  }

  // A first word that is no option starts a bare command, a `--` before it or not.
  const bare = !completion.active && args[0] !== undefined && !args[0].startsWith('-')
  const parsed = parse(bare ? [] : args, RUN_USAGE, RUN_OPTIONS, {
    rest: true,
    exits: RUN_EXITS,
    examples: [
      'out -- bun install',
      ['out -n 300 -- bun run build', 'up to 300 lines left untouched'],
      ['bun run build 2>&1 | out', 'shorten output piped on stdin'],
    ],
  })
  const command = bare ? args : parsed.rest ?? []
  const lines = wholeNumber(parsed.values.lines, 'lines', FOLD_LINES)
  const was = parsed.values.was ?? []

  if (command.length === 0 && parsed.positionals.length === 0 && isStdinPiped())
    return readPiped(lines, was)

  if (command.length === 0 || parsed.positionals.length > 0)
    badUsage('give the command after --')

  return run(command, lines, { was, forceFold: parsed.values.fold === true })
}

process.exitCode = await runCli({
  name: 'out',
  about: 'runs the command and shortens its output when it is long, exiting with its code',
  replaces: 'piping a noisy command through tail or head, or reading raw compiler and test logs',
  defaultCommand: 'run',
  runBare: true,
  examples: [
    'out -- bun install',
    ['out -n 300 -- bun run build', 'up to 300 lines left untouched'],
    ['bun run build 2>&1 | out', 'shorten output piped on stdin'],
    ['out errs -- bun run check', 'extract file:line:col errors from a command or log'],
    ['out logs', 'list saved logs from out, check and errs'],
    ['out show 1-40', 'inspect lines 1-40 of the latest log'],
  ],
  commands: {
    run: { run: runCmd, summary: 'run a command after -- (or read piped stdin) and fold long output' },
    errs: { run: errs, summary: 'extract file:line:col errors from a log, stdin, or a command after --' },
    logs: { run: logsCmd, summary: 'list saved logs across out, check and errs, newest first' },
    last: { run: lastCmd, summary: 'print the path of the most recent saved log' },
    grep: { run: grepCmd, summary: 'search a saved log for lines matching a regular expression' },
    show: { run: showCmd, summary: 'print a 1-indexed line or range (<from>-<to>) from a saved log' },
    stats: { run: statsCmd, summary: 'print recorded runs and estimated tokens saved' },
  },
  aliases: {
    ls: 'logs',
    list: 'logs',
  },
})
