import type { HeldSignals } from '@kaynooo/cli-kit'
import type { SummaryStats } from './stats'
import { badUsage, exitCodeOf, fail, shellQuote } from '@kaynooo/cli-kit'
import { launch } from './launcher'
import { summarize } from './stats'

const WHITESPACE = /\s/
const STDERR_CAP = 4096
const SHELL_CALIBRATION_RUNS = 30
const SHELL_CALIBRATION_WARMUP = 3

export interface CommandSpec {
  name: string
  argv: string[]
  // What the shell itself costs to start, taken off every run so only the command is timed.
  overheadMs?: number
}

export interface RunProgress {
  phase: 'warmup' | 'run'
  // Runs finished in this phase.
  done: number
  // Runs the phase is known to take; undefined once --min-time asks for more than --runs.
  total?: number
  // Time spent in timed runs so far.
  elapsedMs: number
}

export interface RunLoopOptions {
  runs: number
  warmup: number
  minTimeMs?: number
  prepare?: string
  cwd?: string
  signals?: HeldSignals
  onProgress?: (progress: RunProgress) => void
}

export interface BenchmarkOutcome {
  stats: SummaryStats
  // Peak resident memory of each run, in bytes.
  memory: SummaryStats
}

// The words of a command line as a shell would split them, quotes and backslashes honoured, nothing expanded.
export function splitWords(line: string): string[] {
  const words: string[] = []
  let current = ''
  let started = false
  let quote: '"' | '\'' | undefined

  for (let i = 0; i < line.length; i++) {
    const char = line[i]!

    if (quote !== undefined) {
      if (char === quote)
        quote = undefined
      else if (char === '\\' && quote === '"' && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!))
        current += line[++i]
      else
        current += char
    }
    else if (char === '"' || char === '\'') {
      quote = char
      started = true
    }
    else if (char === '\\' && i + 1 < line.length) {
      current += line[++i]
      started = true
    }
    else if (WHITESPACE.test(char)) {
      if (started || current !== '')
        words.push(current)

      current = ''
      started = false
    }
    else {
      current += char
      started = true
    }
  }

  if (quote !== undefined)
    throw new Error(`unclosed quote in ${line}`)

  if (started || current !== '')
    words.push(current)

  return words
}

// Every command of a run goes through `sh -c` (`shell`) or is exec'd directly, never a mix, so each reads the same bias.
export function buildCommandSpec(input: string | readonly string[], shell: boolean): CommandSpec {
  const name = typeof input === 'string' ? input.trim() : input.join(' ')

  // A lone word is a command line of its own, as hyperfine reads it; several are the words of one command.
  const words: readonly string[] = typeof input === 'string' ? [name] : input
  const line = words.length === 1 ? words[0]! : undefined

  if (shell)
    return { name, argv: ['sh', '-c', line ?? words.map(word => shellQuote(word)).join(' ')] }

  try {
    return { name, argv: line === undefined ? [...words] : splitWords(line) }
  }
  catch (error) {
    return badUsage(error instanceof Error ? error.message : String(error))
  }
}

export async function runOnce(argv: readonly string[], cwd?: string, signals?: HeldSignals): Promise<{ durationMs: number, code: number, stderr: string, started: boolean, maxRssBytes: number }> {
  if (signals?.signal !== undefined)
    return { durationMs: 0, code: exitCodeOf(null, signals.signal), stderr: '', started: false, maxRssBytes: 0 }

  const result = await launch(argv, cwd, STDERR_CAP, signals)

  if (result === undefined) {
    // The helper went away, which only a signal does on purpose.
    return { durationMs: 0, code: exitCodeOf(null, signals?.signal ?? null), stderr: signals?.signal === undefined ? 'the process starting commands exited' : '', started: false, maxRssBytes: 0 }
  }

  return {
    durationMs: result.durationMs,
    code: result.started ? exitCodeOf(result.exitCode, result.signalCode) : 127,
    stderr: result.stderr,
    started: result.started,
    maxRssBytes: result.maxRssBytes,
  }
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

// What starting `sh -c ''` costs: its median time is what a shell adds before it runs the command, and its peak memory is the floor under every child's, since a child counts its parent's resident memory from before the exec.
export async function calibrateShell(runs = SHELL_CALIBRATION_RUNS, signals?: HeldSignals): Promise<{ overheadMs: number, floorBytes: number }> {
  const samples: number[] = []
  let floorBytes = 0

  for (let i = 0; i < SHELL_CALIBRATION_WARMUP + runs; i++) {
    const result = await runOnce(['sh', '-c', ''], undefined, signals)

    if (!result.started)
      return { overheadMs: 0, floorBytes: 0 }

    if (i >= SHELL_CALIBRATION_WARMUP) {
      samples.push(result.durationMs)
      floorBytes = Math.max(floorBytes, result.maxRssBytes)
    }
  }

  return { overheadMs: summarize(samples).median, floorBytes }
}

// `durationMs` is the command alone; `wallMs` is what the clock saw, shell included, which is what --min-time spends.
export async function executeRun(spec: CommandSpec, cwd?: string, prepare?: string, signals?: HeldSignals): Promise<{ durationMs: number, wallMs: number, maxRssBytes: number }> {
  await runPrepare(prepare, cwd, signals)

  const result = await runOnce(spec.argv, cwd, signals)

  if (signals?.signal !== undefined)
    fail(`interrupted by ${signals.signal}`, exitCodeOf(null, signals.signal))

  if (!result.started)
    fail(`cannot run ${spec.name}: ${result.stderr}`, 127)

  if (result.code !== 0)
    fail(`command "${spec.name}" exited with code ${result.code}${result.stderr === '' ? '' : `: ${result.stderr}`}`, 1)

  return { durationMs: Math.max(0, result.durationMs - (spec.overheadMs ?? 0)), wallMs: result.durationMs, maxRssBytes: result.maxRssBytes }
}

export async function executeTimedRun(spec: CommandSpec, cwd?: string, prepare?: string, signals?: HeldSignals): Promise<number> {
  return (await executeRun(spec, cwd, prepare, signals)).durationMs
}

export async function benchmarkCommand(spec: CommandSpec, options: RunLoopOptions): Promise<BenchmarkOutcome> {
  const { runs, warmup, minTimeMs = 0, prepare, cwd, signals, onProgress } = options

  for (let i = 0; i < warmup; i++) {
    await executeRun(spec, cwd, prepare, signals)
    onProgress?.({ phase: 'warmup', done: i + 1, total: warmup, elapsedMs: 0 })
  }

  const samples: number[] = []
  const memory: number[] = []
  let totalMs = 0

  for (;;) {
    const run = await executeRun(spec, cwd, prepare, signals)

    samples.push(run.durationMs)
    memory.push(run.maxRssBytes)
    totalMs += run.wallMs
    onProgress?.({ phase: 'run', done: samples.length, ...samples.length <= runs ? { total: runs } : {}, elapsedMs: totalMs })

    if (samples.length >= runs && (minTimeMs === 0 || totalMs >= minTimeMs))
      break
  }

  return { stats: summarize(samples), memory: summarize(memory) }
}
