import type { HeldSignals } from '@kaynooo/cli-kit'
import type { SummaryStats } from './stats'
import { exitCodeOf, fail } from '@kaynooo/cli-kit'
import { summarize } from './stats'

const SHELL_SYNTAX = /[\s|&;<>()$`\\"'*?~]/
const STDERR_CAP = 4096

export interface CommandSpec {
  name: string
  argv: string[]
}

export interface RunLoopOptions {
  runs: number
  warmup: number
  minTimeMs?: number
  prepare?: string
  cwd?: string
  signals?: HeldSignals
}

export function buildCommandSpec(input: string | readonly string[], forceShell: boolean): CommandSpec {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    const argv = forceShell || SHELL_SYNTAX.test(trimmed) ? ['sh', '-c', trimmed] : [trimmed]

    return { name: trimmed, argv }
  }

  const label = input.join(' ')

  if (forceShell)
    return { name: label, argv: ['sh', '-c', input.length === 1 ? input[0]! : label] }

  if (input.length === 1 && SHELL_SYNTAX.test(input[0]!))
    return { name: label, argv: ['sh', '-c', input[0]!] }

  return { name: label, argv: [...input] }
}

async function drainCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<string> {
  const chunks: Uint8Array[] = []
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

export async function runOnce(argv: readonly string[], cwd?: string, signals?: HeldSignals): Promise<{ durationMs: number, code: number, stderr: string, started: boolean }> {
  if (signals?.signal !== undefined)
    return { durationMs: 0, code: exitCodeOf(null, signals.signal), stderr: '', started: false }

  const start = Bun.nanoseconds()
  let child: ReturnType<typeof Bun.spawn>

  try {
    child = Bun.spawn([...argv], {
      ...(cwd === undefined ? {} : { cwd }),
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    })
  }
  catch (error) {
    return {
      durationMs: 0,
      code: 127,
      stderr: error instanceof Error ? error.message : String(error),
      started: false,
    }
  }

  signals?.forward(child)

  const stderrPromise = drainCapped(child.stderr as ReadableStream<Uint8Array>, STDERR_CAP)

  await child.exited

  const durationMs = Number(Bun.nanoseconds() - start) / 1e6
  const stderr = await stderrPromise
  const code = exitCodeOf(child.exitCode, child.signalCode ?? null)

  return { durationMs, code, stderr, started: true }
}

export async function runPrepare(prepare: string | undefined, cwd?: string, signals?: HeldSignals): Promise<void> {
  if (prepare === undefined)
    return

  const result = await runOnce(['sh', '-c', prepare], cwd, signals)

  if (!result.started)
    fail(`--prepare failed to start: ${result.stderr}`, 127)

  if (result.code !== 0)
    fail(`--prepare exited with code ${result.code}${result.stderr === '' ? '' : `: ${result.stderr}`}`, 1)
}

export async function executeTimedRun(spec: CommandSpec, cwd?: string, prepare?: string, signals?: HeldSignals): Promise<number> {
  await runPrepare(prepare, cwd, signals)

  const result = await runOnce(spec.argv, cwd, signals)

  if (signals?.signal !== undefined)
    fail(`interrupted by ${signals.signal}`, exitCodeOf(null, signals.signal))

  if (!result.started)
    fail(`cannot run ${spec.name}: ${result.stderr}`, 127)

  if (result.code !== 0)
    fail(`command "${spec.name}" exited with code ${result.code}${result.stderr === '' ? '' : `: ${result.stderr}`}`, 1)

  return result.durationMs
}

export async function benchmarkCommand(spec: CommandSpec, options: RunLoopOptions): Promise<SummaryStats> {
  const { runs, warmup, minTimeMs = 0, prepare, cwd, signals } = options

  for (let i = 0; i < warmup; i++)
    await executeTimedRun(spec, cwd, prepare, signals)

  const samples: number[] = []
  let totalMs = 0

  for (;;) {
    const elapsed = await executeTimedRun(spec, cwd, prepare, signals)

    samples.push(elapsed)
    totalMs += elapsed

    if (samples.length >= runs && (minTimeMs === 0 || totalMs >= minTimeMs))
      break
  }

  return summarize(samples)
}
