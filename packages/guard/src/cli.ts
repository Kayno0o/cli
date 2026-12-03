#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import type { ExitRow } from '@kaynooo/cli-kit'
import type { Context, Verdict, Violation } from './check'
import type { Event, HookInput, Machine } from './hook'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printHeader, printJson, readInput, role, runCli, runCommand, stateHome, UsageError, wholeNumber } from '@kaynooo/cli-kit'
import { extractProgram, parseSince, readAuditEvents, recordAuditEvent, renderAuditLog, renderAuditStats, summarizeAuditEvents } from './audit'
import { checkCommand, checkPath } from './check'
import { loadGuardConfig } from './config'
import { checkPackages, commandPrintsTrackedEnv, EVENTS, hook } from './hook'
import { RULES } from './rules'

const checkUsage = `guard check [options] [<command> | -]: checks a shell command against the rules and names the route to take instead of each one it breaks

The rules (\`guard rules\` lists them) cover remote machines, git, destructive commands, commit messages, SQL writes, env files, package managers and in-place edits. A clean command prints nothing and exits 0.
The command is read from stdin with - or when none is given; a rule may rewrite it instead, printed as \`runs as: <command>\`.`

const CHECK_EXITS: ExitRow[] = [[0, 'the command is clean'], [1, 'a rule is broken'], [2, 'a usage error']]

const checkOptions = {
  'json': jsonOption('{violations, command, notes, packages} for a hook'),
  'format': { type: 'string', choices: ['text', 'json', 'claude', 'generic'] as const, description: 'output format: text (default), json, claude (PreToolUse JSON) or generic ({allow, violations, command})' },
  'cwd': { type: 'string', description: 'the directory the command runs in (default: here)' },
  'push-asked': { type: 'boolean', description: 'the user asked for a push, so git push may run' },
  'pkg': { type: 'boolean', negative: 'skip running pkg check on packages the command adds' },
  'wrap': { type: 'boolean', negative: 'never route a noisy command through out' },
} as const

const pathUsage = `guard path [--json] <path>...

Checks the paths a file tool would read, edit or write: env files are refused.`

const PATH_EXITS: ExitRow[] = [[0, 'every path is clean'], [1, 'one is refused'], [2, 'a usage error']]

const pathOptions = {
  json: jsonOption('{violations} for a hook'),
} as const

const hookUsage = `guard hook <${EVENTS.join('|')}>

Answers a Claude Code hook: reads the event JSON on stdin and prints the reply JSON, nothing when the call goes ahead untouched.
\`pre-tool-use\` refuses a Bash call breaking a rule, an install \`pkg\` refuses and a file tool reaching an env file; \`user-prompt-submit\` remembers whether the prompt asked for a push; \`session-start\` lists the installed bins.
A failure exits 1, which Claude Code reports without blocking the call.`

const HOOK_EXITS: ExitRow[] = [[0, 'it answered'], [1, 'a failure or an unknown event (never 2, which would block the call)']]

const MAX_READ = 1_000_000

// A regular file of a sane size only: a device such as /dev/zero would hang the hook.
function readText(path: string): string | null {
  try {
    const stats = statSync(path, { throwIfNoEntry: false })

    return stats?.isFile() === true && stats.size <= MAX_READ ? readFileSync(path, 'utf8') : null
  }
  catch {
    return null
  }
}

function report(violations: Violation[]) {
  for (const { rule, message } of violations)
    console.log(`${role('problem', process.stdout)(rule)}: ${message}`)
}

async function check(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, checkUsage, checkOptions, { positionals: ['[command]'], exits: CHECK_EXITS, allowNegative: true })
  const given = positionals[0] ?? '-'
  const command = given === '-' ? await readInput('-', { noStdin: 'give the command, or pipe it on stdin' }) : given
  const cwd = values.cwd ?? process.cwd()
  const home = homedir()
  const guardConfig = loadGuardConfig(cwd, home)
  const run = async (argv: string[], dir: string) => runCommand(argv, { cwd: dir })
  const context: Context = {
    cwd,
    home,
    isPushAsked: values['push-asked'] === true,
    canRewrite: true,
    canWrap: values.wrap !== false && Bun.which('out') !== null,
    canSub: Bun.which('sub') !== null,
    read: readText,
    exists: existsSync,
    hasTrackedEnv: await commandPrintsTrackedEnv(command, cwd, run),
    config: guardConfig,
  }
  const verdict: Verdict = await checkCommand(command, context)

  if (verdict.violations.length === 0 && values.pkg !== false && Bun.which('pkg') !== null) {
    const pkgViolation = await checkPackages(verdict.packages, cwd, run)

    if (pkgViolation !== null)
      verdict.violations.push(pkgViolation)
  }

  if (verdict.violations.length > 0) {
    const program = extractProgram(command)

    for (const violation of verdict.violations)
      recordAuditEvent({ source: 'check', action: 'block', rule: violation.rule, program, command, cwd }, { enabled: guardConfig.log })
  }
  else if (verdict.command !== command) {
    const rule = verdict.notes.length > 0 ? 'package-manager' : 'out'

    recordAuditEvent({ source: 'check', action: 'rewrite', rule, program: extractProgram(command), command, cwd }, { enabled: guardConfig.log })
  }

  const format = values.format ?? (values.json === true ? 'json' : 'text')

  if (format === 'json') {
    printJson(verdict)
  }
  else if (format === 'claude') {
    if (verdict.violations.length > 0)
      printJson({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.violations.map(each => each.message).join('\n\n') } })
  }
  else if (format === 'generic') {
    printJson({ allow: verdict.violations.length === 0, violations: verdict.violations, command: verdict.command, notes: verdict.notes, packages: verdict.packages })
  }
  else {
    report(verdict.violations)

    if (verdict.command !== command)
      console.log(`${role('label', process.stdout)('runs as:')} ${verdict.command}${verdict.notes.map(note => `\n${note}`).join('')}`)
  }

  return verdict.violations.length > 0 ? 1 : 0
}

function path(args: string[]): number {
  const parsed = parse(args, pathUsage, pathOptions, { positionals: ['<path>...'], exits: PATH_EXITS })

  if (parsed.positionals.length === 0)
    badUsage('give at least one path')

  const cwd = process.cwd()
  const guardConfig = loadGuardConfig(cwd, homedir())
  const violations: Violation[] = []

  for (const each of parsed.positionals) {
    const violation = checkPath(each)

    if (violation !== null) {
      violations.push(violation)
      recordAuditEvent({ source: 'check', action: 'block', rule: violation.rule, program: null, command: each, cwd }, { enabled: guardConfig.log })
    }
  }

  if (parsed.values.json === true)
    printJson({ violations })
  else
    report(violations)

  return violations.length > 0 ? 1 : 0
}

const rulesUsage = `guard rules [--json]

Lists every rule \`guard check\` and \`guard hook\` apply: its name as a violation carries it, what it refuses, the route its refusal points at and where it runs.`

const RULES_EXITS: ExitRow[] = [[0, 'it listed them']]

const rulesOptions = {
  json: jsonOption('[{name, refuses, route, runs}]'),
} as const

function rules(args: string[]): number {
  const parsed = parse(args, rulesUsage, rulesOptions, { exits: RULES_EXITS })

  if (parsed.values.json === true) {
    printJson(RULES)

    return 0
  }

  for (const rule of RULES)
    // Not padEnd: the colour codes of the name would count in the width.
    console.log(`${role('id', process.stdout)(rule.name)}${' '.repeat(Math.max(0, 16 - rule.name.length))} ${rule.refuses}\n${' '.repeat(16)} -> ${rule.route}${rule.runs === 'hook' ? ' (hook only)' : ''}`)

  return 0
}

function machine(): Machine {
  const home = homedir()
  const stateDir = `${stateHome()}/guard`

  return {
    home,
    stateDir,
    has: bin => Bun.which(bin) !== null,
    run: async (argv, cwd) => runCommand(argv, { cwd }),
    read: readText,
    exists: existsSync,
    write: (path, text) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    },
    remove: path => rmSync(path, { force: true }),
    log: (text) => {
      try {
        mkdirSync(stateDir, { recursive: true })
        appendFileSync(`${stateDir}/errors.log`, text)
      }
      catch {
        // the log is a courtesy: the refusal stands without it
      }
    },
    audit: (event) => {
      const guardConfig = loadGuardConfig(event.cwd, home)

      recordAuditEvent(event, { enabled: guardConfig.log })
    },
  }
}

async function hookCommand(args: string[]): Promise<number> {
  let event: string

  try {
    const parsed = parse(args, hookUsage, {}, { exits: HOOK_EXITS, positionals: ['[event]'], candidates: { '[event]': () => [...EVENTS] } })

    event = parsed.positionals[0] ?? ''
  }
  catch (error) {
    // Claude Code treats exit 2 as a blocking denial; convert usage errors to exit 1.
    if (error instanceof UsageError)
      fail(error.message, 1, error.hint)

    throw error
  }

  // exit 2 would block every call the hook sees, so a wrong event fails like any other error
  if (!EVENTS.includes(event as Event))
    fail(`unknown event ${event}`, 1)

  const raw = (await Bun.stdin.text()).trim()

  if (raw === '')
    fail('hook event stdin is empty', 1)

  let input: HookInput

  try {
    const parsedInput: unknown = JSON.parse(raw)

    if (typeof parsedInput !== 'object' || parsedInput === null || Array.isArray(parsedInput))
      fail('hook event stdin must be a JSON object', 1)

    input = parsedInput
  }
  catch (error) {
    fail(`invalid hook event JSON: ${error instanceof Error ? error.message : String(error)}`, 1)
  }

  const reply = await hook(event as Event, input, machine())

  if (reply !== null)
    console.log(JSON.stringify(reply))

  return 0
}

const DEFAULT_LOG_LIMIT = 20

const logUsage = `guard log [options]

Shows recent blocked or rewritten events from the redacted local audit log ($XDG_STATE_HOME/guard/events.jsonl), most recent first.
Set \`KAYNOOO_GUARD_NO_LOG=1\` or \`"log": false\` in guard user config to stop recording.`

const LOG_EXITS: ExitRow[] = [[0, 'it listed the events'], [2, 'a usage error']]

const logOptions = {
  limit: { type: 'string', short: 'n', description: `maximum events to show (default ${DEFAULT_LOG_LIMIT})` },
  rule: { type: 'string', candidates: () => [...RULES.map(rule => rule.name), 'out'], description: 'only events for this rule' },
  action: { type: 'string', choices: ['block', 'rewrite'] as const, description: 'only events with this action' },
  since: { type: 'string', description: 'only events since a duration (30m, 2h, 7d, 1w) or ISO date' },
  json: jsonOption('[{ts, source, action, rule, program, command, cwd}]'),
} as const

async function logCommand(args: string[]): Promise<number> {
  const { values } = parse(args, logUsage, logOptions, {
    positionals: [],
    exits: LOG_EXITS,
    examples: ['guard log', ['guard log -n 10 --rule git', 'last ten git rule events'], ['guard log --action block --since 24h', 'blocks in the last day']],
  })
  const limit = wholeNumber(values.limit, 'limit', DEFAULT_LOG_LIMIT, 1)
  const since = values.since === undefined ? undefined : parseSince(values.since)
  const events = (await readAuditEvents(undefined, { rule: values.rule, action: values.action, since })).slice(-limit).reverse()

  if (values.json === true) {
    printJson(events)

    return 0
  }

  if (events.length > 0)
    printHeader('guard', `log · ${events.length} events`)

  console.log(renderAuditLog(events))

  return 0
}

const statsUsage = `guard stats [--since <dur>] [--json]

Summarizes total guard audit events, block vs rewrite counts, top triggered rules and top blocked programs from $XDG_STATE_HOME/guard/events.jsonl.`

const STATS_EXITS: ExitRow[] = [[0, 'it printed the summary'], [2, 'a usage error']]

const statsOptions = {
  since: { type: 'string', description: 'only events since a duration (30m, 2h, 7d, 1w) or ISO date' },
  json: jsonOption('{total, blocks, rewrites, bySource, topRules, topPrograms}'),
} as const

async function statsCommand(args: string[]): Promise<number> {
  const { values } = parse(args, statsUsage, statsOptions, {
    positionals: [],
    exits: STATS_EXITS,
    examples: ['guard stats', ['guard stats --since 7d', 'events in the last week']],
  })
  const since = values.since === undefined ? undefined : parseSince(values.since)
  const stats = summarizeAuditEvents(await readAuditEvents(undefined, { since }))

  if (values.json === true) {
    printJson(stats)

    return 0
  }

  if (stats.total > 0)
    printHeader('guard', `stats · ${stats.total} events`)

  console.log(renderAuditStats(stats))

  return 0
}

process.exitCode = await runCli({
  name: 'guard',
  usage: false,
  about: 'the safety rules a Claude Code Bash call is held to, each refusal naming the route',
  replaces: 'a hook script per rule, each wording its own refusal',
  examples: [['guard check "git push --force"', 'the rules a command breaks, with their routes'], ['guard path .env', 'whether a file tool may open a path']],
  commands: {
    check: { run: check, summary: 'check a shell command, printing each broken rule with its route' },
    path: { run: async args => Promise.resolve(path(args)), summary: 'check a path a file tool would open' },
    rules: { run: async args => Promise.resolve(rules(args)), summary: 'list every rule with what it refuses and its route' },
    hook: { run: hookCommand, summary: 'answer a Claude Code hook event, JSON in and out' },
    log: { run: logCommand, summary: 'show recent blocked or rewritten guard events' },
    stats: { run: statsCommand, summary: 'summarize guard blocks, rewrites, top rules and programs' },
  },
  defaultCommand: 'check',
})
