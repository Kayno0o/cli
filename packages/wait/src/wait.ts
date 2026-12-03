import type { ExitRow } from '@kaynooo/cli-kit'
import type { Line, UrlExpect } from './conditions'
import process from 'node:process'
import { badUsage, duration, fail, formatDuration, formatElapsed, jsonOption, paint, parse, printJson, problem, runCommand, truncate, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { liveRegion } from '@kaynooo/cli-kit/progress'
import { FileWatch, healthyProblem, IdleWatch, parseStatus, portFreeHost, portProblem, urlCheck } from './conditions'
import { pidAlive } from './task'

export const TIMEOUT_EXIT = 124
export const POLL_MS = 250
export const WIDTH = 400

const URL_TIMEOUT_MS = 5000
const CMD_RUN_LIMIT_MS = 30_000
const LAST_LINE = /[^\n]+(?=\n*$)/
const HEADER_LINE = /^[\w!#$%&'*+.^`|~-]+:/

export const TIMEOUT_OPTION = { type: 'string', short: 't', description: 'how long before giving up (5m): 30s, 5m, 1h, a bare number in seconds' } as const

const WAIT_USAGE = `waitfor [<condition> <value>]... [options]

Waits until a file shows a line or goes idle, a port listens or frees up, a URL answers 2xx, a Docker service is healthy, a process exits or a command exits 0.
All conditions are polled in parallel every tick. Every condition given must be met, or with --any the first of them; --port, --port-free, --url and --healthy may be repeated. A condition also reads as a word and its value: \`waitfor port 3000\` is \`waitfor --port 3000\`, and so are port-free, url, healthy, file, pid and cmd. A --fail line in --file or a --while-pid process exiting ends the wait immediately with exit 1.`

const WAIT_EXITS: ExitRow[] = [
  [0, 'every condition was met (or one with --any)'],
  [1, 'a --fail line showed up or --while-pid exited'],
  [124, 'it timed out'],
  [2, 'a usage error'],
]

const WAIT_OPTIONS = {
  'file': { type: 'string', short: 'f', description: 'a file to read or watch, waiting for it to exist' },
  'from-end': { type: 'boolean', description: 'with --file, start reading from the current end of the file (ignore existing lines)' },
  'until': { type: 'string', short: 'u', description: 'a regular expression a line of --file must match' },
  'fail': { type: 'string', short: 'e', description: 'a regular expression whose first matching line of --file is a failure' },
  'idle': { type: 'string', description: 'with --file, wait until its size and mtime stay unchanged for this duration (e.g. 2s)' },
  'port': { type: 'string', short: 'p', multiple: true, description: 'a TCP port that must accept connections, repeatable' },
  'port-free': { type: 'string', multiple: true, description: 'a TCP port that must stop accepting connections, repeatable' },
  'host': { type: 'string', description: 'the host of --port and --port-free (127.0.0.1 and ::1)' },
  'url': { type: 'string', multiple: true, description: 'a URL that must answer 2xx (or --status), repeatable' },
  'header': { type: 'string', short: 'H', multiple: true, description: '"Name: value" header sent with every --url request, repeatable' },
  'insecure': { type: 'boolean', short: 'k', description: 'with --url, ignore untrusted TLS certificates' },
  'status': { type: 'string', description: 'the status a --url must answer instead of 2xx: 301, 200-299, 2xx or a comma list, for every --url' },
  'body': { type: 'string', description: 'a regular expression the first MiB of a --url body must match, for every --url' },
  'healthy': { type: 'string', multiple: true, description: 'a Docker Compose service or container that must report healthy, repeatable' },
  'pid': { type: 'string', description: 'a process id that must exit' },
  'while-pid': { type: 'string', description: 'abort immediately with exit 1 if this process exits before conditions are met' },
  'cmd': { type: 'string', short: 'c', description: 'a shell command that must exit 0, re-run every --interval' },
  'interval': { type: 'string', description: 'how long between two runs of --cmd (1s)' },
  'any': { type: 'boolean', description: 'met by the first condition that is, not all of them (needs two)' },
  'timeout': TIMEOUT_OPTION,
  'json': jsonOption('{met, ms, line, conditions: [{name, ms}], reason?, pending?}'),
  'quiet': { type: 'boolean', short: 'q', description: 'no live progress line: only what was met and the failure' },
} as const

interface Probe {
  name: string
  port?: number
  left: string | undefined
}

interface WaitSpec {
  hosts: string[]
  ports: Probe[]
  freePorts: Probe[]
  urls: Probe[]
  urlExpect: UrlExpect
  services: Probe[]
  watch: FileWatch | undefined
  hasUntil: boolean
  idle: IdleWatch | undefined
  pid: number | undefined
  whilePid: number | undefined
  cmd: string | undefined
  interval: number
  isAny: boolean
  timeout: number
  json: boolean
  quiet: boolean
}

interface WaitState {
  started: number
  metAt: { name: string, ms: number }[]
  matched: { number: number, text: string } | undefined
  isPidLeft: boolean
  cmdLeft: string | undefined
  cmdRanAt: number
}

export function numbered(lines: Line[], marked?: Line): string {
  const width = String(lines.at(-1)?.number ?? 0).length

  return lines.map(line => `${line === marked ? '>' : ' '} ${String(line.number).padStart(width)}  ${truncate(line.text, WIDTH)}`).join('\n')
}

function hostPort(host: string, port: number): string {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

function compileRegex(source: string | undefined, name: string): RegExp | undefined {
  if (source === undefined)
    return undefined

  try {
    return new RegExp(source)
  }
  catch (error) {
    return badUsage(`--${name} is no valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function parsePorts(texts: readonly string[], flag: 'port' | 'port-free', defaultHost: string): Probe[] {
  return texts.map((text): Probe => {
    const port = wholeNumber(text, flag, 0)

    if (port > 65_535)
      badUsage(`--${flag} takes a port up to 65535, not ${port}`)

    return { name: flag === 'port-free' ? hostPort(defaultHost, port) : String(port), port, left: 'not checked yet' }
  })
}

function parseHeaders(entries: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {}

  for (const entry of entries) {
    if (!HEADER_LINE.test(entry))
      badUsage(`-H takes "Name: value", not ${entry}`)

    const at = entry.indexOf(':')

    headers[entry.slice(0, at).trim()] = entry.slice(at + 1).trim()
  }

  return headers
}

const REPEATED_WORDS = ['port', 'port-free', 'url', 'healthy'] as const
const SINGLE_WORDS = ['file', 'pid', 'cmd'] as const

type ConditionValues = { [K in typeof REPEATED_WORDS[number]]?: string[] | undefined } & { [K in typeof SINGLE_WORDS[number]]?: string | undefined }

// `waitfor port 3000` reads as `waitfor --port 3000`: each condition word takes the next argument as its value, added to those its option gave.
function withConditionWords<T extends ConditionValues>(values: T, positionals: readonly string[]): T {
  const merged: T = { ...values }

  for (let at = 0; at < positionals.length; at += 2) {
    const word = positionals[at]!
    const value = positionals[at + 1]
    const repeated = REPEATED_WORDS.find(name => name === word)
    const single = SINGLE_WORDS.find(name => name === word)

    if (repeated === undefined && single === undefined)
      badUsage(`unexpected argument ${word}: name a condition (${[...REPEATED_WORDS, ...SINGLE_WORDS].join(', ')}) and its value, or use its option`)

    if (value === undefined)
      badUsage(`${word} needs a value, as in waitfor ${word} <value>`)

    if (repeated !== undefined) {
      merged[repeated] = [...(merged[repeated] ?? []), value]
    }
    else if (single !== undefined) {
      if (merged[single] !== undefined)
        badUsage(`${single} is given twice: waitfor waits for one ${single}`)

      merged[single] = value
    }
  }

  return merged
}

function parseWaitSpec(args: string[]): WaitSpec {
  const parsed = parse(args, WAIT_USAGE, WAIT_OPTIONS, {
    positionals: ['[<condition> <value>]...'],
    exits: WAIT_EXITS,
    replaces: 'sleep loops, tail -f and until ! pgrep -f',
    examples: [
      ['waitfor --file dev.log --from-end --until "ready in" --fail error', 'a dev server up from new log lines, or its first error'],
      ['waitfor port 3000', 'a dev server listening on port 3000, as --port 3000'],
      ['waitfor --port 5432 --while-pid 1234 -t 2m', 'Postgres accepting connections while its launcher is alive'],
      ['waitfor --port-free 8000', 'old server has released port 8000'],
      ['waitfor --file out.bin --idle 2s', 'file finished writing and stayed unchanged for 2s'],
    ],
  })
  const values = withConditionWords(parsed.values, parsed.positionals)

  const portTexts = values.port ?? []
  const portFreeTexts = values['port-free'] ?? []
  const urlTexts = values.url ?? []
  const healthyTexts = values.healthy ?? []

  if (values.until === undefined && values.idle === undefined && portTexts.length === 0 && portFreeTexts.length === 0 && urlTexts.length === 0 && healthyTexts.length === 0 && values.pid === undefined && values.cmd === undefined)
    badUsage('give --until or --idle with --file, --port, --port-free, --url, --healthy, --pid or --cmd')

  if ((values.until !== undefined || values.fail !== undefined || values.idle !== undefined) !== (values.file !== undefined))
    badUsage('--until, --fail and --idle work with --file, and --file needs one of them')

  if (values['from-end'] === true && values.file === undefined)
    badUsage('--from-end goes with --file')

  if (values.host !== undefined && portTexts.length === 0 && portFreeTexts.length === 0)
    badUsage('--host goes with --port or --port-free')

  if ((values.status !== undefined || values.body !== undefined || (values.header?.length ?? 0) > 0 || values.insecure === true) && urlTexts.length === 0)
    badUsage('--status, --body, --header and --insecure go with --url')

  const conditions = [values.until, values.idle, ...portTexts, ...portFreeTexts, ...urlTexts, ...healthyTexts, values.pid, values.cmd].filter(condition => condition !== undefined).length

  if (values.any === true && conditions < 2)
    badUsage('--any needs two or more of --until, --idle, --port, --port-free, --url, --healthy, --pid and --cmd')

  if (values.interval !== undefined && values.cmd === undefined)
    badUsage('--interval goes with --cmd')

  const hosts = values.host === undefined ? ['127.0.0.1', '::1'] : [values.host]
  const ports = parsePorts(portTexts, 'port', hosts[0]!)
  const freePorts = parsePorts(portFreeTexts, 'port-free', hosts[0]!)

  for (const url of urlTexts) {
    if (!URL.canParse(url))
      badUsage(`--url ${url} is no URL`)
  }

  const headers = parseHeaders(values.header ?? [])
  const statusTest = values.status === undefined ? undefined : parseStatus(values.status)

  if (values.status !== undefined && statusTest === undefined)
    badUsage(`--status takes a code, a range or a class such as 301, 200-299 or 2xx, not ${values.status}`)

  const body = compileRegex(values.body, 'body')
  const urlExpect: UrlExpect = {
    ...(values.status !== undefined && statusTest !== undefined ? { status: { test: statusTest, spec: values.status } } : {}),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(values.insecure === true ? { insecure: true } : {}),
    ...(body === undefined ? {} : { body }),
  }
  const idleMs = values.idle === undefined ? undefined : duration(values.idle, 'idle', 0)

  return {
    hosts,
    ports,
    freePorts,
    urls: urlTexts.map((url): Probe => ({ name: url, left: 'not checked yet' })),
    urlExpect,
    services: healthyTexts.map((service): Probe => ({ name: service, left: 'not checked yet' })),
    watch: values.file !== undefined && (values.until !== undefined || values.fail !== undefined) ? new FileWatch(values.file, compileRegex(values.until, 'until'), compileRegex(values.fail, 'fail'), values['from-end'] === true) : undefined,
    hasUntil: values.until !== undefined,
    idle: values.file !== undefined && idleMs !== undefined ? new IdleWatch(values.file, idleMs) : undefined,
    pid: values.pid === undefined ? undefined : wholeNumber(values.pid, 'pid', 0),
    whilePid: values['while-pid'] === undefined ? undefined : wholeNumber(values['while-pid'], 'while-pid', 0),
    cmd: values.cmd,
    interval: duration(values.interval, 'interval', 1000),
    isAny: values.any === true,
    timeout: duration(values.timeout, 'timeout', 5 * 60_000),
    json: values.json === true,
    quiet: values.quiet === true,
  }
}

async function cmdProblem(command: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const ran = await runCommand(['sh', '-c', command], { timeoutMs })

    if (ran.code === 0 && !ran.timedOut)
      return undefined

    const last = LAST_LINE.exec(ran.text)?.[0]

    return `${ran.timedOut ? 'timed out' : `exited ${ran.code}`}${last === undefined ? '' : ` (${truncate(last, WIDTH)})`}`
  }
  catch (error) {
    return `could not run: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function pollPort(probe: Probe, hosts: readonly string[], state: WaitState, say: (line: string) => void): Promise<void> {
  for (const candidate of hosts) {
    const prob = await portProblem(candidate, probe.port ?? 0)

    if (candidate === hosts[0])
      probe.left = prob

    if (prob === undefined) {
      const name = hostPort(candidate, probe.port ?? 0)

      probe.left = undefined
      probe.name = name
      state.metAt.push({ name, ms: Date.now() - state.started })
      say(`${name} listening after ${formatDuration(Date.now() - state.started)}`)

      return
    }
  }
}

async function pollFreePort(probe: Probe, hosts: readonly string[], state: WaitState, say: (line: string) => void): Promise<void> {
  const busy = await portFreeHost(hosts, probe.port ?? 0)

  if (busy !== undefined) {
    probe.name = hostPort(busy, probe.port ?? 0)
    probe.left = 'still listening'

    return
  }

  const name = hostPort(hosts[0]!, probe.port ?? 0)

  probe.left = undefined
  probe.name = name
  state.metAt.push({ name: `port-free:${name}`, ms: Date.now() - state.started })
  say(`${name} free after ${formatDuration(Date.now() - state.started)}`)
}

async function pollUrl(probe: Probe, spec: WaitSpec, state: WaitState, say: (line: string) => void): Promise<void> {
  const budget = Math.max(1, Math.min(URL_TIMEOUT_MS, state.started + spec.timeout - Date.now()))
  const check = await urlCheck(probe.name, budget, spec.urlExpect)
  const isCutShort = 'problem' in check && check.isTimeout === true && budget < URL_TIMEOUT_MS && probe.left !== 'not checked yet'

  if (!isCutShort)
    probe.left = 'problem' in check ? check.problem : undefined

  if ('status' in check) {
    state.metAt.push({ name: probe.name, ms: Date.now() - state.started })
    say(`${probe.name} answered ${check.status} after ${formatDuration(Date.now() - state.started)}`)
  }
}

async function pollService(probe: Probe, state: WaitState, say: (line: string) => void): Promise<void> {
  const prob = await healthyProblem(probe.name)

  probe.left = prob

  if (prob === undefined) {
    state.metAt.push({ name: `healthy:${probe.name}`, ms: Date.now() - state.started })
    say(`${probe.name} healthy after ${formatDuration(Date.now() - state.started)}`)
  }
}

async function pollCmd(spec: WaitSpec, state: WaitState, say: (line: string) => void): Promise<void> {
  if (spec.cmd === undefined || state.cmdLeft === undefined || Date.now() - state.cmdRanAt < spec.interval)
    return

  const budget = Math.max(1, Math.min(CMD_RUN_LIMIT_MS, state.started + spec.timeout - Date.now()))
  const prob = await cmdProblem(spec.cmd, budget)

  if (!(prob?.startsWith('timed out') === true && budget < CMD_RUN_LIMIT_MS && state.cmdLeft !== 'not run yet'))
    state.cmdLeft = prob

  state.cmdRanAt = Date.now()

  if (state.cmdLeft === undefined) {
    state.metAt.push({ name: `\`${spec.cmd}\``, ms: Date.now() - state.started })
    say(`\`${spec.cmd}\` exited 0 after ${formatDuration(Date.now() - state.started)}`)
  }
}

function progressLines(spec: WaitSpec, state: WaitState, spinner: string, dim: (text: string) => string): string[] {
  const waited = dim(formatElapsed(Date.now() - state.started))
  const left = [
    spec.watch === undefined || spec.watch.done ? undefined : `${spec.watch.path}: ${spec.watch.exists ? 'no --until line yet' : 'does not exist yet'}`,
    spec.idle === undefined || spec.idle.done ? undefined : `${spec.idle.path}: ${spec.idle.exists ? `idle ${formatDuration(spec.idle.stableFor)} / ${formatDuration(spec.idle.durationMs)}` : 'does not exist yet'}`,
    ...spec.ports.filter(probe => probe.left !== undefined).map(probe => `${hostPort(spec.hosts[0]!, probe.port ?? 0)}: ${probe.left}`),
    ...spec.freePorts.filter(probe => probe.left !== undefined).map(probe => `${probe.name}: ${probe.left}`),
    ...spec.urls.filter(probe => probe.left !== undefined).map(probe => `${probe.name}: ${probe.left}`),
    ...spec.services.filter(probe => probe.left !== undefined).map(probe => `service ${probe.name}: ${probe.left}`),
    state.isPidLeft ? `pid ${spec.pid}: still running` : undefined,
    state.cmdLeft === undefined ? undefined : `\`${spec.cmd}\`: ${state.cmdLeft}`,
  ]

  return left.filter(line => line !== undefined).map(line => `${spinner} ${line} ${waited}`)
}

function isSatisfied(spec: WaitSpec, state: WaitState): boolean {
  if (spec.watch?.failsFirst === true)
    return false

  if (spec.isAny) {
    return (spec.hasUntil && (spec.watch?.done ?? false))
      || (spec.idle !== undefined && spec.idle.done)
      || spec.ports.some(probe => probe.left === undefined)
      || spec.freePorts.some(probe => probe.left === undefined)
      || spec.urls.some(probe => probe.left === undefined)
      || spec.services.some(probe => probe.left === undefined)
      || (spec.pid !== undefined && !state.isPidLeft)
      || (spec.cmd !== undefined && state.cmdLeft === undefined)
  }

  return (spec.watch?.done ?? true)
    && (spec.idle?.done ?? true)
    && spec.ports.every(probe => probe.left === undefined)
    && spec.freePorts.every(probe => probe.left === undefined)
    && spec.urls.every(probe => probe.left === undefined)
    && spec.services.every(probe => probe.left === undefined)
    && !state.isPidLeft
    && state.cmdLeft === undefined
}

function missingReasons(spec: WaitSpec, state: WaitState): string[] {
  const missing: string[] = []

  if (spec.watch !== undefined && !spec.watch.done)
    missing.push(spec.watch.exists ? `no line of ${spec.watch.path} matched --until` : `${spec.watch.path} does not exist`)

  if (spec.idle !== undefined && !spec.idle.done) {
    if (!spec.idle.exists) {
      if (spec.watch === undefined || spec.watch.done || spec.watch.exists)
        missing.push(`${spec.idle.path} does not exist`)
    }
    else {
      missing.push(`${spec.idle.path} has not been idle for ${formatDuration(spec.idle.durationMs)} (stable ${formatDuration(spec.idle.stableFor)})`)
    }
  }

  for (const probe of spec.ports) {
    if (probe.left !== undefined)
      missing.push(`${hostPort(spec.hosts[0]!, probe.port ?? 0)} is not listening (${probe.left})`)
  }

  for (const probe of spec.freePorts) {
    if (probe.left !== undefined)
      missing.push(probe.left === 'still listening' ? `${probe.name} is still listening` : `${probe.name} is not free (${probe.left})`)
  }

  for (const probe of spec.urls) {
    if (probe.left !== undefined)
      missing.push(`${probe.name} ${probe.left}`)
  }

  for (const probe of spec.services) {
    if (probe.left !== undefined)
      missing.push(`service ${probe.name} is not healthy (${probe.left})`)
  }

  if (state.isPidLeft)
    missing.push(`pid ${spec.pid} is still running`)

  if (state.cmdLeft !== undefined)
    missing.push(`\`${spec.cmd}\` ${state.cmdLeft}`)

  return missing
}

export async function waitConditions(args: string[]): Promise<number> {
  const spec = parseWaitSpec(args)
  const state: WaitState = {
    started: Date.now(),
    metAt: [],
    matched: undefined,
    isPidLeft: spec.pid !== undefined,
    cmdLeft: spec.cmd === undefined ? undefined : 'not run yet',
    cmdRanAt: 0,
  }
  const say = spec.json ? writeErr : console.log
  const { dim } = paint(process.stderr)
  const region = spec.quiet ? undefined : liveRegion(spinner => progressLines(spec, state, spinner, dim))

  try {
    for (;;) {
      if (spec.whilePid !== undefined && !pidAlive(spec.whilePid)) {
        const ms = Date.now() - state.started

        if (spec.json)
          printJson({ met: false, ms, reason: `pid ${spec.whilePid} exited`, line: null, conditions: state.metAt })
        else
          problem(`waitfor: --while-pid ${spec.whilePid} exited after ${formatDuration(ms)} before conditions were met`)

        return 1
      }

      const [fileEvents] = await Promise.all([
        spec.watch === undefined ? Promise.resolve([]) : spec.watch.poll(),
        Promise.all(spec.ports.filter(probe => probe.left !== undefined).map(async probe => pollPort(probe, spec.hosts, state, say))),
        Promise.all(spec.freePorts.filter(probe => probe.left !== undefined).map(async probe => pollFreePort(probe, spec.hosts, state, say))),
        Promise.all(spec.urls.filter(probe => probe.left !== undefined).map(async probe => pollUrl(probe, spec, state, say))),
        Promise.all(spec.services.filter(probe => probe.left !== undefined).map(async probe => pollService(probe, state, say))),
        pollCmd(spec, state, say),
      ])

      for (const event of fileEvents) {
        if (event.kind === 'until') {
          say(`${spec.watch!.path}:${event.line.number}: ${truncate(event.line.text, WIDTH)}`)
          state.matched = { number: event.line.number, text: event.line.text }
          state.metAt.push({ name: `${spec.watch!.path} --until`, ms: Date.now() - state.started })

          continue
        }

        const ms = Date.now() - state.started

        if (spec.json)
          printJson({ met: false, ms, reason: 'fail', line: { number: event.line.number, text: event.line.text }, conditions: state.metAt })
        else
          problem(`waitfor: ${spec.watch!.path}:${event.line.number} matched --fail after ${formatDuration(ms)}\n${numbered(event.excerpt, event.line)}`)

        return 1
      }

      if (spec.idle !== undefined && !spec.idle.done && spec.idle.poll()) {
        state.metAt.push({ name: `${spec.idle.path} --idle`, ms: Date.now() - state.started })
        say(`${spec.idle.path} idle for ${formatDuration(spec.idle.durationMs)} after ${formatDuration(Date.now() - state.started)}`)
      }

      if (spec.pid !== undefined && state.isPidLeft) {
        state.isPidLeft = pidAlive(spec.pid)

        if (!state.isPidLeft) {
          state.metAt.push({ name: `pid ${spec.pid}`, ms: Date.now() - state.started })
          say(`pid ${spec.pid} exited after ${formatDuration(Date.now() - state.started)}`)
        }
      }

      if (isSatisfied(spec, state)) {
        if (spec.json)
          printJson({ met: true, ms: Date.now() - state.started, line: state.matched ?? null, conditions: state.metAt })

        return 0
      }

      if (Date.now() - state.started >= spec.timeout && !(spec.watch?.failing ?? false))
        break

      await Bun.sleep(POLL_MS)
    }
  }
  finally {
    region?.stop()
  }

  const missing = missingReasons(spec, state)

  if (spec.json) {
    printJson({ met: false, ms: Date.now() - state.started, reason: 'timeout', line: state.matched ?? null, conditions: state.metAt, pending: missing })

    return TIMEOUT_EXIT
  }

  const lines = spec.watch?.excerpt() ?? []

  fail(`gave up after ${formatDuration(spec.timeout)}${spec.isAny ? ', none met' : ''}: ${missing.join(', ')}${lines.length === 0 ? '' : `\nlast lines of ${spec.watch?.path}:\n${numbered(lines)}`}`, TIMEOUT_EXIT)
}
