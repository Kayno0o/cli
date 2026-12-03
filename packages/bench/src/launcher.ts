import type { HeldSignals } from '@kaynooo/cli-kit'
import { resolve } from 'node:path'
import script from './launcher.py' with { type: 'file' }

export interface LaunchResult {
  started: boolean
  durationMs: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stderr: string
  maxRssBytes: number
}

// Fallback when python3 is missing. A child's peak memory counts its parent's resident memory from before the exec, so a command started by bench would never read below bench's own footprint. The commands are started by this small process instead, which times them too.
const SOURCE = `
let child
const finish = (signal) => {
  child?.kill(signal)
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => finish(signal))

async function drain(stream, cap) {
  const chunks = []
  let kept = 0

  for await (const chunk of stream) {
    if (kept < cap) {
      const slice = kept + chunk.length > cap ? chunk.subarray(0, cap - kept) : chunk

      chunks.push(slice)
      kept += slice.length
    }
  }

  return Buffer.concat(chunks).toString().trim()
}

for await (const line of console) {
  if (line === '')
    continue

  const { argv, cwd, cap } = JSON.parse(line)
  const start = Bun.nanoseconds()

  try {
    child = Bun.spawn(argv, { ...(cwd === null ? {} : { cwd }), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
  }
  catch (error) {
    process.stdout.write(JSON.stringify({ started: false, durationMs: 0, exitCode: 127, signalCode: null, stderr: error instanceof Error ? error.message : String(error), maxRssBytes: 0 }) + '\\n')
    continue
  }

  const stderr = drain(child.stderr, cap)

  await child.exited

  const durationMs = Number(Bun.nanoseconds() - start) / 1e6

  process.stdout.write(JSON.stringify({ started: true, durationMs, exitCode: child.exitCode, signalCode: child.signalCode, stderr: await stderr, maxRssBytes: child.resourceUsage()?.maxRSS ?? 0 }) + '\\n')
  child = undefined
}
`

export type LauncherKind = 'python' | 'bun'

// python3 starts each command with a fresh child's own usage, so its memory reads true; Bun's spawn leaves the reading floored at the helper's own footprint.
function spawnHelper(kind: LauncherKind) {
  // A bundled asset is named relative to the bundle, not to where bench is run from.
  const command = kind === 'python' ? ['python3', resolve(import.meta.dir, script)] : [process.execPath, '--no-env-file', '--config=/dev/null', '--smol', '-e', SOURCE]

  return Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
}

class Launcher {
  private readonly proc: ReturnType<typeof spawnHelper>
  private readonly reader: { read: () => Promise<{ done: boolean, value?: Uint8Array | undefined }> }
  private readonly decoder = new TextDecoder()
  private buffered = ''

  constructor(readonly kind: LauncherKind) {
    this.proc = spawnHelper(kind)
    this.reader = this.proc.stdout.getReader()
  }

  async run(argv: readonly string[], cwd: string | undefined, cap: number, signals?: HeldSignals): Promise<LaunchResult | undefined> {
    signals?.forward(this.proc)
    // Held only while a command runs, so a caller that never closes the helper can still exit.
    this.proc.ref()

    try {
      void this.proc.stdin.write(`${JSON.stringify({ argv, cwd: cwd ?? null, cap })}\n`)
      void this.proc.stdin.flush()

      for (;;) {
        const newline = this.buffered.indexOf('\n')

        if (newline !== -1) {
          const line = this.buffered.slice(0, newline)

          this.buffered = this.buffered.slice(newline + 1)

          return JSON.parse(line) as LaunchResult
        }

        const { done, value } = await this.reader.read()

        if (done)
          return undefined

        this.buffered += this.decoder.decode(value, { stream: true })
      }
    }
    finally {
      this.proc.unref()
    }
  }

  close(): void {
    void this.proc.stdin.end()
    this.proc.kill()
  }
}

let current: Launcher | undefined

// Starts `argv` in the helper process, started on first use; undefined when the helper went away mid-run, as it does when a signal ends it.
export async function launch(argv: readonly string[], cwd: string | undefined, cap: number, signals?: HeldSignals): Promise<LaunchResult | undefined> {
  current ??= new Launcher(Bun.which('python3') === null ? 'bun' : 'python')

  const result = await current.run(argv, cwd, cap, signals)

  if (result === undefined)
    current = undefined

  return result
}

// Which helper starts the commands, python when python3 is on the PATH.
export function launcherKind(): LauncherKind {
  return current?.kind ?? (Bun.which('python3') === null ? 'bun' : 'python')
}

export function closeLauncher(): void {
  current?.close()
  current = undefined
}
