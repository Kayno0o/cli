import type { Chunk } from '@kaynooo/cli-kit'
import { closeSync, rmSync, writeSync } from 'node:fs'
import process from 'node:process'
import { holdSignals, isHumanTerminal, paint, problem, runCommand, warn, writeErr } from '@kaynooo/cli-kit'
import { formatError, parseErrors } from '@kaynooo/cli-kit/errors'
import { fold, shouldFold } from './fold'
import { cleanLogs, logDir, newLog } from './logs'
import { filtered } from './stages'
import { commandKey, record } from './stats'
import { tidy } from './tidy'

// Output kept in memory from the start and from the end; what lies between only reaches the log file.
const HEAD_BYTES = 2 * 1024 * 1024
const TAIL_BYTES = 2 * 1024 * 1024
const FALLBACK_LINES = 100
const MAX_PARSED_ERRORS = 25

// Holds the first and last bytes of the output and streams all of it to a log file once it outgrows the memory it may take.
export class Recorder {
  readonly head: Chunk[] = []
  readonly tail: Chunk[] = []
  private headBytes = 0
  private tailBytes = 0
  private dropped = 0
  private log: { path: string, fd: number | undefined } | undefined
  private logFailed = false

  constructor(private readonly dir: string) {}

  add(chunk: Chunk): void {
    if (this.headBytes < HEAD_BYTES) {
      this.head.push(chunk)
      this.headBytes += chunk.data.length

      return
    }

    // Past the head, anything may be shed later, so the log starts here and gets every chunk after.
    this.writeToLog(chunk.data)
    this.tail.push(chunk)
    this.tailBytes += chunk.data.length

    while (this.tail.length > 1 && this.tailBytes - (this.tail[0]?.data.length ?? 0) >= TAIL_BYTES) {
      const gone = this.tail.shift()

      this.tailBytes -= gone?.data.length ?? 0
      this.dropped += gone?.data.length ?? 0
    }
  }

  // A log that cannot be written must not stop the wrapped command, so the output past the head is then only kept in memory.
  private writeToLog(data: Uint8Array): void {
    if (this.logFailed)
      return

    try {
      const { fd } = this.startLog()

      if (fd !== undefined)
        writeSync(fd, data)
    }
    catch (error) {
      this.logFailed = true
      warn(`out: cannot write the log, the output past ${HEAD_BYTES} bytes is kept in memory only: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Opens the log when memory starts to be shed, giving it what is held so far.
  private startLog(): { path: string, fd: number | undefined } {
    if (this.log !== undefined)
      return this.log

    const created = newLog(this.dir)

    try {
      for (const chunk of [...this.head, ...this.tail])
        writeSync(created.fd, chunk.data)
    }
    catch (error) {
      try {
        closeSync(created.fd)
      }
      catch {}

      throw error
    }

    this.log = created

    return this.log
  }

  get overflowing(): boolean {
    return this.dropped > 0
  }

  get bytes(): number {
    return this.headBytes + this.tailBytes + this.dropped
  }

  get chunks(): Chunk[] {
    return [...this.head, ...this.tail]
  }

  // The log's path, writing the held output to a new one when none was started, and closing its descriptor.
  save(): string {
    const log = this.startLog()

    if (log.fd !== undefined) {
      closeSync(log.fd)
      log.fd = undefined
    }

    return log.path
  }

  // Removes the log a fold opened, once the output is printed untouched after all.
  discard(): void {
    if (this.log === undefined)
      return

    if (this.log.fd !== undefined)
      closeSync(this.log.fd)

    rmSync(this.log.path, { force: true })
    this.log = undefined
  }

  get text(): string {
    const decode = (chunks: Chunk[]) => Buffer.concat(chunks.map(({ data }) => data)).toString()

    if (this.dropped === 0)
      return decode(this.chunks)

    return `${decode(this.head)}\n[out: ${this.dropped} bytes left out of memory${this.logFailed ? '' : ', all of it is in the log'}]\n${decode(this.tail)}`
  }
}

// Writes the chunks tidied, and answers how many bytes that came to. Each stream is decoded as a stream and tidied by whole lines, so a character or an escape code split over two writes stays whole.
function replay(chunks: Chunk[]): number {
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
  const pending = { stdout: '', stderr: '' }
  let written = 0

  const emit = (stream: Chunk['stream'], text: string) => {
    if (text === '')
      return

    const tidied = Buffer.from(tidy(text))

    written += tidied.length
    process[stream].write(tidied)
  }

  for (const { stream, data } of chunks) {
    const text = pending[stream] + decoders[stream].decode(data, { stream: true })
    const end = text.lastIndexOf('\n') + 1

    pending[stream] = text.slice(end)
    emit(stream, text.slice(0, end))
  }

  for (const stream of ['stdout', 'stderr'] as const)
    emit(stream, pending[stream] + decoders[stream].decode())

  return written
}

// What a run is recorded with: the words naming the command, and the tail, head or grep stages `out` stands in for.
export interface Recorded {
  command: string
  was: readonly string[]
}

// Counts the run in the stats: the session reads what `out` shows instead of the whole output, or of what the stages it replaced would have printed.
function count(recorder: Recorder, { shown, folded }: Presented, recorded: Recorded): void {
  const baseline = recorded.was.length === 0 || recorder.overflowing ? undefined : filtered(recorder.text, recorded.was)

  record({ at: new Date().toISOString(), dir: process.cwd(), command: recorded.command, bytes: recorder.bytes, baseline: baseline === undefined ? recorder.bytes : Buffer.byteLength(baseline), shown, folded })
}

export interface RunOptions {
  was?: readonly string[]
  forceFold?: boolean
}

// Runs the command; on a human terminal (unless `--fold`), streams live with ANSI preserved and saves a log if long; otherwise buffers and folds long output for agents/CI/pipes.
export async function run(command: string[], threshold: number, options: RunOptions | readonly string[] = {}): Promise<number> {
  const resolved: RunOptions = Array.isArray(options) ? { was: options } : (options as RunOptions)
  const { was = [], forceFold = false } = resolved
  const dir = await logDir()

  await cleanLogs(dir)

  const live = isHumanTerminal(process.stdout) && !forceFold
  const recorder = new Recorder(dir)
  const held = holdSignals()
  let started = false
  let code: number

  try {
    const ran = await runCommand(command, {
      stdin: 'inherit',
      maxBytes: 0,
      onStart: (child) => {
        started = true
        held.forward(child)
      },
      onChunk: (chunk) => {
        recorder.add(chunk)

        if (live)
          process[chunk.stream].write(chunk.data)
      },
    })

    code = ran.code
  }
  catch (error) {
    if (!started) {
      problem(`out: cannot run ${command[0]}: ${error instanceof Error ? error.message : String(error)}`)

      return (error as { code?: unknown }).code === 'EACCES' ? 126 : 127
    }

    problem(`out: ${error instanceof Error ? error.message : String(error)}`)
    code = 1
  }
  finally {
    held.release()
  }

  if (live) {
    const long = recorder.overflowing || shouldFold(recorder.text, threshold)

    if (long) {
      const path = recorder.save()

      writeErr(paint(process.stderr).dim(`[out: full log: ${path}]`))
    }

    count(recorder, { shown: recorder.bytes, folded: false }, { command: commandKey(command), was })

    return code
  }

  count(recorder, present(recorder, threshold, code), { command: commandKey(command), was })

  return code
}

// Reads output piped in and prints it as `run` does, untouched when short. Its exit code is 0: the writer's is the pipeline's to give, through `set -o pipefail`.
export async function readPiped(threshold: number, was: readonly string[] = []): Promise<number> {
  const dir = await logDir()

  await cleanLogs(dir)

  const recorder = new Recorder(dir)

  for await (const data of Bun.stdin.stream())
    recorder.add({ stream: 'stdout', data })

  count(recorder, present(recorder, threshold, 0), { command: '(piped)', was })

  return 0
}

// How many bytes were printed, and whether the output was folded.
interface Presented {
  shown: number
  folded: boolean
}

function parsedErrorsBlock(text: string): string {
  const { errors } = parseErrors(text)

  if (errors.length === 0)
    return ''

  const lines = errors.slice(0, MAX_PARSED_ERRORS).map(error => formatError(error, process.cwd()))
  const more = errors.length > MAX_PARSED_ERRORS ? [`... +${errors.length - MAX_PARSED_ERRORS} more errors`] : []

  return `[out: ${errors.length} ${errors.length === 1 ? 'error' : 'errors'} parsed]\n${[...lines, ...more].join('\n')}\n\n`
}

// Prints the output tidied when short, folded otherwise (with structured error summary prepended on failure when recognised).
function present(recorder: Recorder, threshold: number, code: number): Presented {
  const text = recorder.text

  if (!recorder.overflowing && !shouldFold(text, threshold))
    return { shown: replay(recorder.chunks), folded: false }

  let printed

  try {
    const body = fold(tidy(text), { threshold, logPath: recorder.save() })
    const summary = code === 0 ? '' : parsedErrorsBlock(text)

    printed = `${summary}${body}`
  }
  catch (error) {
    warn(`out: could not fold the output: ${error instanceof Error ? error.message : String(error)}`)
    printed = text.split('\n').slice(-FALLBACK_LINES).join('\n')
  }

  // A fold leaving little out can come out longer than the output once its header is added.
  if (!recorder.overflowing && Buffer.byteLength(printed) >= recorder.bytes) {
    recorder.discard()

    return { shown: replay(recorder.chunks), folded: false }
  }

  process.stdout.write(printed)

  return { shown: Buffer.byteLength(printed), folded: true }
}
