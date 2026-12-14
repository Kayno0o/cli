import { readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { resolve } from 'node:path'
import process from 'node:process'

export interface Chunk {
  stream: 'stdout' | 'stderr'
  data: Uint8Array
}

export interface Ran {
  code: number
  // Both streams in the order they arrived.
  chunks: Chunk[]
  // The bytes of every chunk joined.
  output: Buffer
  text: string
  // Stdout alone, for a command whose warnings on stderr are no part of its answer.
  stdout: string
  // The command was ended because `timeoutMs` passed, its code then being the signal's.
  timedOut: boolean
  // More than `maxBytes` came, and the rest was left out of chunks, output and text.
  truncated: boolean
}

export interface RunSettings {
  cwd?: string
  env?: Record<string, string | undefined>
  stdin?: 'inherit' | 'ignore'
  // Written to the command's stdin in place of `stdin`.
  input?: string
  // Ends the command and its children after this long.
  timeoutMs?: number
  // Ends the command and its children when aborted.
  signal?: AbortSignal
  // Bytes kept in the result; the pipes are still read to the end.
  maxBytes?: number
  // Called with each chunk as it arrives; throwing ends the command and rethrows once the pipes are drained.
  onChunk?: (chunk: Chunk) => void
  // Called once the command runs, with a handle that sends a signal to its whole process group, for `holdSignals().forward`.
  onStart?: (child: { kill: (signal: NodeJS.Signals) => void }) => void
}

export interface HeldSignals {
  // The last signal received, undefined while none has come.
  readonly signal: NodeJS.Signals | undefined
  // Passes each signal received from now on to `child`, so it ends and its code is the one to exit with; while this process runs in the terminal's foreground group, a child with a pid in that group is not sent the SIGINT or SIGHUP the terminal gives the whole group.
  forward: (child: { kill: (signal: NodeJS.Signals) => unknown, pid?: number }) => void
  // Takes the handlers off again, and may be called more than once.
  release: () => void
}

const KILL_GRACE_MS = 2000
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
// The signals a terminal sends to its whole foreground group, Ctrl-C and a hangup, which a child in that group has had already.
const GROUP_SIGNALS = new Set<NodeJS.Signals>(['SIGINT', 'SIGHUP'])
// A scheme of two letters or more, so a Windows drive is read as a path.
const SCHEME = /^[a-z][\w+.-]+:/i
const OPENERS: Partial<Record<NodeJS.Platform, string[]>> = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] }

// The exit code a shell would report: the code, or 128 plus the signal.
export function exitCodeOf(code: number | null, signal: NodeJS.Signals | number | null): number {
  if (code !== null)
    return code

  if (typeof signal === 'number')
    return 128 + signal

  return signal === null ? 129 : 128 + constants.signals[signal]
}

// A process's group and its terminal's foreground group, read from /proc; undefined where there is none to read.
function groupsOf(pid: number | 'self'): { group: number, foreground: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // After the name in parentheses come the state, the parent, the group, the session, the terminal and its foreground group.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')

    return { group: Number(fields[2]), foreground: Number(fields[5]) }
  }
  catch {
    return undefined
  }
}

// Whether a terminal sending Ctrl-C or a hangup to this process reached the child too: both sit in the terminal's foreground group.
function heardTheTerminal(child: { pid?: number }): boolean {
  if (child.pid === undefined)
    return false

  const own = groupsOf('self')

  return own !== undefined && own.group === own.foreground && groupsOf(child.pid)?.group === own.group
}

// Takes SIGINT, SIGTERM and SIGHUP over until released. A signal goes to the child given to `forward`; without one, `cleanup` runs and the signal is raised again so the process ends as it would have; without either, it is only kept in `signal` for the caller to wind down on.
export function holdSignals(cleanup?: (signal: NodeJS.Signals) => void): HeldSignals {
  let received: NodeJS.Signals | undefined
  let child: Parameters<HeldSignals['forward']>[0] | undefined
  const held: HeldSignals = {
    get signal() {
      return received
    },
    forward: (to) => {
      child = to
    },
    release: () => {
      for (const signal of SIGNALS)
        process.off(signal, onSignal)
    },
  }

  function onSignal(signal: NodeJS.Signals) {
    received = signal

    if (child !== undefined) {
      if (!GROUP_SIGNALS.has(signal) || !heardTheTerminal(child))
        child.kill(signal)

      return
    }

    if (cleanup === undefined)
      return

    held.release()
    cleanup(signal)
    process.kill(process.pid, signal)
  }

  for (const signal of SIGNALS)
    process.on(signal, onSignal)

  return held
}

// Opens a URL, or a file path, with the command BROWSER names or the platform's opener, run in `env` without waiting for it; false when that command cannot start.
export function openUrl(target: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const opener = env.BROWSER === undefined || env.BROWSER === '' ? OPENERS[platform] ?? ['xdg-open'] : [env.BROWSER]

  try {
    Bun.spawn([...opener, SCHEME.test(target) ? target : resolve(target)], { env, stdio: ['ignore', 'ignore', 'ignore'] }).unref()

    return true
  }
  catch {
    return false
  }
}

const CLIPBOARDS: string[][] = [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input'], ['pbcopy'], ['clip.exe']]

// Puts text on the system clipboard through the first of wl-copy, xclip, xsel, pbcopy and clip.exe found; false when none is there or it fails.
export async function copyText(text: string, which: (command: string) => string | null = Bun.which): Promise<boolean> {
  for (const [command, ...args] of CLIPBOARDS) {
    const found = which(command!)

    if (found !== null && await pipeInto([found, ...args], text))
      return true
  }

  return false
}

async function pipeInto(argv: string[], text: string): Promise<boolean> {
  try {
    const copy = Bun.spawn(argv, { stdin: new Blob([text]), stdout: 'ignore', stderr: 'ignore' })

    return await copy.exited === 0
  }
  catch {
    return false
  }
}

// What a failed command said: the `error` of a kit bin run with `--json`, else its last stderr line, else its exit code.
export function failureOf(ran: Ran): string {
  const stderr = Buffer.concat(ran.chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.data)).toString()
  const last = stderr.trim().split('\n').at(-1)?.trim() ?? ''

  if (last === '')
    return `exit ${ran.code}`

  try {
    const parsed = JSON.parse(last) as { error?: unknown }

    return typeof parsed.error === 'string' ? parsed.error : last
  }
  catch {
    return last
  }
}

// Runs a command with stdout and stderr captured; throws when it cannot be started. With `timeoutMs`, `signal`, `onStart` or `onChunk` the child leads its own process group, and the whole group is ended (SIGTERM, then SIGKILL after a short grace) on the timeout, an abort or a throwing `onChunk`; the pipes are drained to their end either way.
export async function runCommand(argv: string[], { cwd, env, stdin = 'ignore', input, timeoutMs, signal, maxBytes = Infinity, onChunk, onStart }: RunSettings = {}): Promise<Ran> {
  const chunks: Chunk[] = []
  const grouped = timeoutMs !== undefined || signal !== undefined || onStart !== undefined || onChunk !== undefined
  const proc = Bun.spawn(argv, { ...(cwd === undefined ? {} : { cwd }), ...(env === undefined ? {} : { env }), stdin: input === undefined ? stdin : new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe', ...(grouped ? { detached: true } : {}) })
  const state = { kept: 0, truncated: false, timedOut: false, failure: undefined as unknown, done: false }
  const timers: ReturnType<typeof setTimeout>[] = []

  const killGroup = (killing: NodeJS.Signals) => {
    if (state.done)
      return

    try {
      if (grouped)
        process.kill(-proc.pid, killing)
      else
        proc.kill(killing)
    }
    catch {
      // The group is already gone.
    }
  }

  const stop = () => {
    killGroup('SIGTERM')
    timers.push(setTimeout(killGroup, KILL_GRACE_MS, 'SIGKILL'))
  }

  const onAbort = () => stop()

  if (timeoutMs !== undefined) {
    timers.push(setTimeout(() => {
      state.timedOut = true
      stop()
    }, timeoutMs))
  }

  if (signal?.aborted === true)
    onAbort()
  else
    signal?.addEventListener('abort', onAbort, { once: true })

  onStart?.({ kill: killing => killGroup(killing) })

  const drain = async (stream: ReadableStream<Uint8Array>, name: Chunk['stream']) => {
    for await (const data of stream) {
      if (state.failure !== undefined)
        continue

      try {
        onChunk?.({ stream: name, data })
      }
      catch (error) {
        state.failure = error
        stop()

        continue
      }

      if (state.truncated)
        continue

      let kept = data

      // The chunk passing the cap is cut there, back to the start of a character it would split; nothing after it is kept.
      if (state.kept + data.length > maxBytes) {
        let cut = maxBytes - state.kept

        while (cut > 0 && ((data[cut] ?? 0) & 0xC0) === 0x80)
          cut--

        kept = data.subarray(0, cut)
        state.truncated = true
      }

      state.kept += kept.length

      if (kept.length > 0)
        chunks.push({ stream: name, data: kept })
    }
  }

  try {
    await Promise.all([drain(proc.stdout, 'stdout'), drain(proc.stderr, 'stderr')])
    await proc.exited
  }
  finally {
    state.done = true

    for (const timer of timers)
      clearTimeout(timer)

    signal?.removeEventListener('abort', onAbort)
  }

  if (state.failure !== undefined)
    throw state.failure

  const joined = () => Buffer.concat(chunks.map(({ data }) => data))
  let output: Buffer | undefined
  let text: string | undefined
  let stdout: string | undefined

  return {
    code: exitCodeOf(proc.exitCode, proc.signalCode),
    chunks,
    timedOut: state.timedOut,
    truncated: state.truncated,
    get output() {
      return output ??= joined()
    },
    get text() {
      return text ??= (output ??= joined()).toString()
    },
    get stdout() {
      return stdout ??= Buffer.concat(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.data)).toString()
    },
  }
}
