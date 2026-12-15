import type { ExitRow } from '@kaynooo/cli-kit'
import type { Action, Change, Command, Reply } from './daemon'
import type { Found } from './findings'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, cacheFolder, fail, jsonOption, marked, parse, printJson, role, wholeNumber } from '@kaynooo/cli-kit'
import { SESSION_OPTIONS, sessionOf, targetOf } from './browser'
import { viewportsOf } from './report'

const NAME = /^[\w-]{1,40}$/
// Starts with a non-dash so a following flag like `--no-shots` stays a flag instead of being read as the session's name.
const BARE_SESSION_VALUE = /^(?!-)[\w-]{1,40}$/
const DEFAULT_IDLE_MINUTES = 60
const REQUEST_TIMEOUT = 120_000
const MISSING_SOCKET = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])

export const SESSION_OPTION = { session: { type: 'string', short: 's', description: 'the session\'s name (default: default)' } } as const
export const CHECK_SESSION_OPTION = { session: { ...SESSION_OPTION.session, optional: { bare: 'default', accepts: BARE_SESSION_VALUE } } } as const

const ACT_EXITS: ExitRow[] = [[0, 'done, nothing new found'], [1, 'a defect, console or request error appeared, or the action was refused'], [2, 'a usage error, or no such session']]
const CHANGE_JSON = '{url, moved, heard: [{kind, message}], appeared: [{kind, selector, message}], gone: [{kind, selector, message}]}'

const OPEN_OPTIONS = {
  ...SESSION_OPTION,
  width: { type: 'string', short: 'w', description: 'the viewport: W, WxH or WxH@2x (1440)' },
  idle: { type: 'string', description: `minutes without a command before the session stops (${DEFAULT_IDLE_MINUTES})` },
  ...SESSION_OPTIONS,
  json: jsonOption(CHANGE_JSON),
} as const

const ACT_OPTIONS = { ...SESSION_OPTION, json: jsonOption(CHANGE_JSON) } as const

function sessionsFolder(): string {
  return join(cacheFolder(), 'kaynooo-page', 'sessions')
}

/** The session's name, `default` when none is given, refused when it would not make a file name. */
export function sessionName(given: string | undefined): string {
  const name = given ?? 'default'

  if (!NAME.test(name))
    badUsage(`--session takes letters, digits, - and _, up to 40, not ${name}`)

  return name
}

/** What the session's daemon answers, undefined when no daemon listens under that name. */
export async function ask(name: string, request: Command): Promise<Reply | undefined> {
  const timeout = request.op === 'open' ? Math.max(REQUEST_TIMEOUT, (request.session.delay ?? 0) + 90_000) : REQUEST_TIMEOUT

  try {
    const response = await fetch('http://page/', { unix: join(sessionsFolder(), `${name}.sock`), method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(timeout) })

    return await response.json() as Reply
  }
  catch (error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined

    if (code !== undefined && MISSING_SOCKET.has(code))
      return undefined

    if (error instanceof Error && error.name === 'TimeoutError')
      fail(`session ${name} timed out after ${Math.round(timeout / 1000)}s`, 2)

    fail(`session ${name} stopped answering`, 2, error instanceof Error ? error.message : String(error))
  }
}

/** The daemon's answer, ending the command on no session or a refusal. */
export async function mustAsk(name: string, request: Command): Promise<Extract<Reply, { ok: true }>> {
  const reply = await ask(name, request)

  if (reply === undefined)
    fail(`no session ${name}`, 2, `page open <target>${name === 'default' ? '' : ` -s ${name}`} first`)

  if (!reply.ok) {
    if (reply.usage === true)
      badUsage(reply.error)

    fail(reply.error, reply.code ?? 1)
  }

  return reply
}

// Starts the daemon detached, so it outlives this command, and waits for it to listen; what it prints goes to a log beside its socket.
async function start(name: string, idleMinutes: number): Promise<void> {
  const log = join(sessionsFolder(), `${name}.log`)

  mkdirSync(sessionsFolder(), { recursive: true })

  const fd = openSync(log, 'w')
  const child = Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', process.argv[1]!, '__serve', name, String(idleMinutes)], { detached: true, stdin: 'ignore', stdout: 'pipe', stderr: fd })
  const reader = child.stdout.getReader()
  const { value } = await reader.read()

  closeSync(fd)
  reader.releaseLock()
  child.unref()

  if (value === undefined || !new TextDecoder().decode(value).startsWith('ready'))
    fail(`session ${name} did not start`, 2, readFileSync(log, 'utf8').trim().split('\n').at(-1))
}

function changeLines(change: Change, url: string | undefined): string[] {
  const kind = role('warn', process.stdout)
  const accent = role('accent', process.stdout)
  const label = role('label', process.stdout)
  const line = (sign: string, finding: Found) => `${sign} ${kind(finding.kind)} ${finding.selector === undefined ? finding.message : `${accent(finding.selector)}: ${finding.message}`}`

  return [
    ...(url === undefined ? [] : [`${label('at')} ${url}`]),
    ...change.heard.map(finding => line('+', finding)),
    ...change.appeared.map(finding => line('+', finding)),
    ...change.gone.map(finding => line('-', finding)),
  ]
}

function report(change: Change, json: boolean): number {
  const found = change.heard.length + change.appeared.length > 0

  if (json) {
    printJson(change)
  }
  else {
    const lines = changeLines(change, change.moved ? change.url : undefined)

    if (lines.length > 0)
      console.log(lines.join('\n'))

    if (!found)
      console.log(marked('ok', change.gone.length > 0 ? `nothing new, ${change.gone.length} gone` : 'nothing new', process.stdout))
  }

  return found ? 1 : 0
}

export async function openSession(args: string[]): Promise<number> {
  const { values, positionals: [given] } = parse(args, `page open <file|url>

Opens the target in a session, a browser kept running for the commands after it: snapshot, click, fill, press, hover, select, check --session, state and close. Starts the session when none runs under that name; a running one keeps its page, cookies and storage and navigates, unless the viewport or the cookie, header, storage, dark, insecure or block options differ, which start a new page.
Prints the URL the page is at, then the defects it has and the console and request errors it logged, one + line each. A session stops after --idle minutes without a command.
Sessions are for HTML files and disposable test stacks, never an app someone is using.`, OPEN_OPTIONS, {
    positionals: ['<file|url>'],
    exits: [[0, 'opened, nothing found'], [1, 'opened, a defect or error found'], [2, 'a usage error, or a target that would not load']],
    examples: [['page open login.html', 'starts the default session at 1440px'], ['page open http://localhost:4173/ -s phone -w 390x844@2x', 'a second session on a phone viewport']],
  })
  const name = sessionName(values.session)
  const viewports = viewportsOf(values.width ?? '1440')

  if (viewports.length > 1)
    badUsage('-w takes one viewport in a session')

  const idle = wholeNumber(values.idle, 'idle', DEFAULT_IDLE_MINUTES, 1)
  const request: Command = { op: 'open', url: targetOf(given, undefined).url, viewport: viewports[0]!, session: sessionOf(values, args, OPEN_OPTIONS) }
  let reply = await ask(name, request)

  if (reply === undefined) {
    await start(name, idle)
    reply = await ask(name, request)
  }

  if (reply === undefined)
    fail(`session ${name} stopped answering`, 2)

  if (!reply.ok)
    fail(`${given} would not load`, 2, reply.error)

  return report(reply.change!, values.json === true)
}

export async function closeSession(args: string[]): Promise<number> {
  const { values } = parse(args, 'page close\n\nStops a session and its browser.', SESSION_OPTION, { exits: [[0, 'stopped, or no session ran under that name'], [2, 'a usage error']], examples: [['page close -s phone', 'stops the phone session']] })
  const name = sessionName(values.session)
  const reply = await ask(name, { op: 'close' })

  console.log(marked('ok', reply === undefined ? `no session ${name} running` : `session ${name} stopped`, process.stdout))

  return 0
}

export async function snapshot(args: string[]): Promise<number> {
  const { values } = parse(args, `page snapshot

Prints the session's page as its accessibility tree, each element with a ref (e5) that click, fill, hover and select take in place of a selector. A ref holds until the page changes under it: take a new snapshot then.`, SESSION_OPTION, { exits: [[0, 'printed'], [2, 'a usage error, or no such session']], examples: [['page snapshot', 'the default session\'s page with refs']] })

  console.log((await mustAsk(sessionName(values.session), { op: 'snapshot' })).snapshot)

  return 0
}

export async function saveState(args: string[]): Promise<number> {
  const { values, positionals: [file] } = parse(args, `page state <file>

Writes the session's cookies and localStorage to a Playwright storage state file, which --storage-state starts any page command from: log in once in a session, then check without logging in again.`, SESSION_OPTION, { positionals: ['<file>'], exits: [[0, 'written'], [1, 'the state could not be written'], [2, 'a usage error, or no such session']], examples: [['page state auth.json', 'then page check http://localhost:4173/admin --storage-state auth.json']] })
  const path = resolve(file)

  await mustAsk(sessionName(values.session), { op: 'state', path })
  console.log(role('path', process.stdout)(path))

  return 0
}

const ACTIONS: Record<'click' | 'hover' | 'fill' | 'select' | 'press', { usage: string, about: string, example: [string, string], names: string[] }> = {
  click: { names: ['<ref|selector>'], usage: 'page click <ref|selector>', about: 'Clicks an element, refusing at once when another element would take the click', example: ['page click e5', 'clicks what the snapshot shows as e5'] },
  hover: { names: ['<ref|selector>'], usage: 'page hover <ref|selector>', about: 'Moves the pointer over an element, refusing at once when another element covers it', example: ['page hover "nav .menu"', 'opens a menu shown on hover'] },
  fill: { names: ['<ref|selector>', '<value>'], usage: 'page fill <ref|selector> <value>', about: 'Replaces the text of a field', example: ['page fill e8 a@b.fr', 'types into the field e8'] },
  select: { names: ['<ref|selector>', '<value>'], usage: 'page select <ref|selector> <value>', about: 'Picks the option of a <select> by its value or label', example: ['page select e9 fr', 'picks the fr option'] },
  press: { names: ['<key>'], usage: 'page press <key>', about: 'Presses a key on whatever has focus: Enter, Escape, Tab, Control+a', example: ['page press Escape', 'closes the open dialog'] },
}

/** Runs one action in the session and prints what it changed: the URL when it moved, then + for what appeared and - for what went away. */
export async function actOn(kind: keyof typeof ACTIONS, args: string[]): Promise<number> {
  const { usage, about, example, names } = ACTIONS[kind]
  const { values, positionals } = parse(args, `${usage}

${about}, waits for the page to settle, then prints the URL when it changed, + for each defect, console or request error that appeared and - for each defect gone. A ref comes from page snapshot.`, ACT_OPTIONS, { positionals: names, exits: ACT_EXITS, examples: [example] })
  const name = sessionName(values.session)
  const [first, second] = positionals as [string, string?]
  let action: Action = { kind: 'press', key: first }

  if (kind === 'fill' || kind === 'select')
    action = { kind, target: first, value: second! }
  else if (kind !== 'press')
    action = { kind, target: first }

  const reply = await mustAsk(name, { op: 'act', action })

  return report(reply.change!, values.json === true)
}

/** The daemon's entry, started by `page open`: its server keeps the process running once this returns. */
export async function serveSession(args: string[]): Promise<number> {
  const [name, idle] = args

  await (await import('./daemon')).serve(join(sessionsFolder(), `${sessionName(name)}.sock`), Number(idle ?? DEFAULT_IDLE_MINUTES) * 60_000)

  return 0
}
