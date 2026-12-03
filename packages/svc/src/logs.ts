import type { ExitRow } from '@kaynooo/cli-kit'
import type { Scope, SystemdExecutor } from './systemd'
import process from 'node:process'
import { Redactor } from '@kaynooo/cli-env/redactor'
import { fail, jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { checkUnits, compileRegex, GLOB, resolveScope, SCOPE_OPTIONS, unitCandidates } from './helpers'
import { normalizeSince } from './parse'
import { bunExecutor, grepArgs, journalctlArgs, readJournalJson, showUnits } from './systemd'

const usage = `svc logs <unit>

Reads journald logs for a systemd unit with secrets redacted by default (--raw disables redaction).
Prints once and exits by default for agent safety; pass -f/--follow to stream continuously.`

const EXITS: ExitRow[] = [
  ['its own', 'exit code of journalctl'],
  [0, 'logs printed'],
  [1, 'journalctl failed'],
  [2, 'a usage error'],
]

const options = {
  ...SCOPE_OPTIONS,
  tail: { type: 'string', short: 'n', default: '50', description: 'number of recent log lines to show' },
  since: { type: 'string', description: 'show logs since time or duration (e.g. 1h, 15m, 10m ago, today)' },
  grep: { type: 'string', short: 'g', description: 'keep only lines matching this regex (case-insensitive)' },
  errors: { type: 'boolean', short: 'e', description: 'show only error through emergency entries (priority err..emerg)' },
  follow: { type: 'boolean', short: 'f', conflicts: ['json'] as const, negative: 'print logs once and exit (default)', description: 'follow new log entries continuously' },
  raw: { type: 'boolean', description: 'disable secret redaction on log output' },
  json: jsonOption('[{ timestamp, unit, priority, priorityName, pid, identifier, message }]'),
} as const

function createLineWriter(
  out: { write: (text: string) => unknown },
  redactor: Redactor | undefined,
): { push: (chunk: string) => void, end: () => void } {
  let pending = ''

  // Past the first line of a private key the redactor returns nothing, so the block shows as one marker.
  const emitLine = (line: string) => {
    const clean = redactor === undefined ? `${line}\n` : redactor.push(`${line}\n`)

    if (clean === '')
      return

    out.write(clean)
  }

  return {
    push(chunk) {
      pending += chunk
      const lines = pending.split('\n')

      pending = lines.pop() ?? ''

      for (const line of lines)
        emitLine(line)
    },
    end() {
      if (pending !== '') {
        emitLine(pending)
        pending = ''
      }
    },
  }
}

// A unit systemd does not know is reported when the journal holds nothing for it either: a removed unit's past logs still show.
async function checkKnown(scope: Scope, unit: string, executor: SystemdExecutor): Promise<void> {
  if (GLOB.test(unit))
    return

  const { details } = await showUnits(scope, [unit], executor)

  if (details[0]?.load !== 'not-found')
    return

  const { entries } = await readJournalJson(scope, { units: [unit], tail: 1, redact: true }, executor)

  if (entries.length === 0)
    fail(`unit not found: ${unit}`, 1)
}

export async function logsCmd(args: string[], executor: SystemdExecutor = bunExecutor): Promise<number> {
  const { values, positionals } = parse(args, usage, options, {
    positionals: ['<unit>'],
    candidates: { '<unit>': async typed => unitCandidates(typed, executor) },
    allowNegative: true,
    exits: EXITS,
    examples: [
      ['svc logs api', 'last 50 redacted log lines for api'],
      ['svc logs api -n 200 --since 1h --errors', 'recent error entries over the last hour'],
      ['svc logs api --grep "timeout|5\\d\\d"', 'filter log lines matching a regex'],
      ['svc logs api -f', 'follow redacted logs continuously'],
      ['svc logs api --json', 'structured redacted journald entries as JSON'],
    ],
  })

  const [unit] = positionals

  checkUnits(positionals)

  const scope = resolveScope(values)
  const tail = wholeNumber(values.tail, 'tail', 50, 0)

  // Checked here for a clear usage error; journalctl runs the search itself.
  compileRegex(values.grep, '--grep')

  const raw = values.raw === true
  const follow = values.follow === true

  await checkKnown(scope, unit, executor)

  if (values.json === true) {
    const { entries, error } = await readJournalJson(scope, {
      units: [unit],
      since: values.since,
      tail,
      errorsOnly: values.errors === true,
      grep: values.grep,
      redact: !raw,
    }, executor)

    if (error !== undefined)
      fail(error, 1)

    printJson(entries)

    return 0
  }

  const argv = journalctlArgs(scope, [
    '-u',
    unit,
    '-n',
    String(tail),
    '-o',
    'short-iso',
    ...(values.since === undefined ? [] : [`--since=${normalizeSince(values.since)}`]),
    ...(values.errors === true ? ['-p', 'err..emerg'] : []),
    ...grepArgs(values.grep),
    ...(follow ? ['-f'] : []),
  ])

  const stdoutWriter = createLineWriter(process.stdout, raw ? undefined : new Redactor())
  const stderrWriter = createLineWriter(process.stderr, raw ? undefined : new Redactor())

  const exitCode = await executor.stream(
    argv,
    chunk => stdoutWriter.push(chunk),
    chunk => stderrWriter.push(chunk),
  )

  stdoutWriter.end()
  stderrWriter.end()

  return exitCode
}
