import type { ExitRow, HeldSignals } from '@kaynooo/cli-kit'
import type { Outcome, Planned } from './run'
import type { Project, Step } from './steps'
import { existsSync, watch } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { duration, exitCodeOf, fail, formatDuration, header, holdSignals, ignoredFolders, paint, parse, printJson, table, wholeNumber } from '@kaynooo/cli-kit'
import { place, placeSettings, programOf, Stack } from '@kaynooo/cli-kit/compose'
import { parseThreshold, runCoverage, withCoverageCommand } from './coverage'
import { runFixers } from './fix'
import { runFlaky } from './flaky'
import { changedPaths, narrow } from './narrow'
import { options, pick } from './options'
import { lastFailed, launch, logDirectory, outcomeJson, printOutcome, refusedStep, runStep, saveResults, slotted } from './run'
import { discoverProjects, loadCheckConfig, STEP_NAMES } from './steps'

const usage = `check [path|workspace...] [--only <steps>] [--changed [--base <ref>]] [--failed] [--fail-fast] [--retry <n>] [--flaky <n>] [--coverage [threshold]] [--watch] [--quiet] [--timeout <duration>] [--slot | --no-slot] [--lock <name>] [--parallel | --no-parallel] [--in <service> | --host] [--list]
check --fix [path|workspace...] [--only <fixers>] [--changed [--base <ref>]] [--timeout <duration>] [--in <service> | --host] [--list]
check fix [path|workspace...] [...]

Runs the repo's typecheck, lint, fmt and test steps (\`check --fix\` to auto-fix and format) across package.json, composer.json, deno.json, Justfile, Makefile, Taskfile, mise, pyproject.toml, Go, Rust, Python, PHP or .checkrc.json; a folder with no steps runs its subfolders and workspaces.
A step runs inside the running compose service that mounts its folder and never starts one, and queues for a machine-wide slot when \`slot\` is installed.
A passing step prints one line, a failing one structured errors, and each step's full log is saved to the file its line ends with.
With --fix (or \`check fix\`), the project's fix, lint:fix and fmt or format scripts run instead, then the formatters its files call for (php-cs-fixer, \`just --fmt\`, go fmt, cargo fmt, ruff), and the files they changed are listed.`

const EXITS: ExitRow[] = [[0, 'every step passed'], [1, 'one failed'], [2, 'bad usage, no step is found or a step timed out']]
const WATCH_DEBOUNCE_MS = 200

async function plan(steps: (Step & { project: Project })[], settings: ReturnType<typeof placeSettings>): Promise<Planned[]> {
  const planned: Planned[] = []

  for (const { project, ...step } of steps)
    planned.push({ ...step, dir: project.dir, label: project.name === undefined ? step.name : `${project.name}/${step.name}`, placement: await place(project.dir, programOf(step.command), settings) })

  return planned
}

// The steps narrowed to what the working tree changes against `base`, each said on its line.
async function narrowed(steps: Planned[], base?: string): Promise<Planned[]> {
  const cache = new Map<string, string[]>()
  const result: Planned[] = []

  for (const step of steps) {
    if (!cache.has(step.dir)) {
      const paths = await changedPaths(step.dir, base)

      if (paths === undefined)
        fail('--changed needs a git repository')

      cache.set(step.dir, paths)
    }

    const { command, note } = await narrow(step, step.dir, cache.get(step.dir) ?? [])

    result.push({ ...step, command, note })
  }

  return result
}

async function withCoverage(steps: Planned[]): Promise<Planned[]> {
  const result: Planned[] = []

  for (const step of steps) {
    const adapted = await withCoverageCommand(step, step.dir)
    const note = [step.note, adapted.note].filter((each): each is string => each !== undefined).join(', ')

    result.push({ ...step, command: adapted.command, ...(note === '' ? {} : { note }) })
  }

  return result
}

// The line closing a run on a terminal: what passed, what failed and the time the steps took together.
export function summaryLine(outcomes: ReturnType<typeof outcomeJson>[]): string {
  const colors = paint(process.stdout)
  const failed = outcomes.filter(outcome => !outcome.ok).length
  const passed = outcomes.length - failed
  const parts = [colors.green(`${passed} passed`), ...failed === 0 ? [] : [colors.red(`${failed} failed`)], colors.dim(formatDuration(outcomes.reduce((sum, outcome) => sum + outcome.ms, 0)))]

  return parts.join(colors.dim(' · '))
}

interface RunConfig {
  cwd: string
  steps: Planned[]
  slotting: boolean
  lock: string | undefined
  timeoutMs: number | undefined
  parallel: boolean
  failFast: boolean
  retries: number
  json: boolean
  ndjson?: boolean
  quiet: boolean
}

async function runOnce(config: RunConfig, held: HeldSignals): Promise<number> {
  const { cwd, steps, slotting, lock, timeoutMs, parallel, failFast, retries, json, ndjson = false, quiet } = config
  const directory = await logDirectory(cwd)
  const stack = new Stack()
  const width = Math.max(...steps.map(step => step.label.length))
  const outcomes: ReturnType<typeof outcomeJson>[] = []
  const heading = json || quiet ? '' : header('check', `${basename(cwd)} · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`, process.stdout)

  if (heading !== '')
    console.log(heading)

  const execute = async (step: Planned, signals: HeldSignals) => {
    const down = step.placement === undefined ? undefined : await stack.problem(step.placement)
    const command = slotting ? slotted(launch(step), lock) : launch(step)
    let logFile = join(directory, `${step.label.replaceAll('/', '-')}.log`)
    let outcome: Outcome
    let attempts = 0

    for (;;) {
      attempts += 1
      logFile = attempts === 1 ? join(directory, `${step.label.replaceAll('/', '-')}.log`) : join(directory, `${step.label.replaceAll('/', '-')}-try${attempts}.log`)
      outcome = down === undefined ? await runStep(command, step.dir, logFile, { ...(timeoutMs === undefined ? {} : { timeoutMs }), held: signals }) : await refusedStep(down, logFile)

      if (outcome.ok || down !== undefined || outcome.timedOut === true || signals.signal !== undefined || attempts > retries)
        break
    }

    return { step, logFile, outcome, attempts }
  }

  const report = ({ step, logFile, outcome, attempts }: Awaited<ReturnType<typeof execute>>) => {
    const retryNote = attempts > 1 ? `attempt ${attempts}/${retries + 1}` : undefined
    const notes = [step.note, retryNote, step.placement === undefined ? undefined : `in ${step.placement.service}`].filter((each): each is string => each !== undefined)
    const described = notes.length === 0 ? step.command : `${step.command} (${notes.join(', ')})`
    const entry = outcomeJson(step.label, step.command, logFile, outcome, step.placement?.service, step.dir)

    if (!json && !(quiet && outcome.ok))
      printOutcome(step.label, width, described, logFile, outcome, step.dir, entry.failed)

    outcomes.push(entry)
  }

  if (parallel) {
    const children = new Set<Parameters<HeldSignals['forward']>[0]>()
    const shared: HeldSignals = { get signal() {
      return held.signal
    }, forward: child => children.add(child), release: held.release }

    held.forward({ kill: (signal) => {
      for (const child of children)
        child.kill(signal)
    } })

    let aborted = false
    const runs = steps.map(async (step) => {
      const result = await execute(step, shared)

      if (failFast && !result.outcome.ok && !aborted) {
        aborted = true

        for (const child of children)
          child.kill('SIGTERM')
      }

      return result
    })

    for (const run of runs)
      report(await run)
  }
  else {
    for (const step of steps) {
      const result = await execute(step, held)

      report(result)

      if (held.signal !== undefined || (failFast && !result.outcome.ok))
        break
    }
  }

  await saveResults(cwd, directory, outcomes.map(({ name, ok }) => ({ name, ok })))

  if (json) {
    if (ndjson)
      console.log(JSON.stringify(outcomes))
    else
      printJson(outcomes)
  }
  else if (heading !== '' || (quiet && !outcomes.every(outcome => outcome.ok))) {
    console.log(summaryLine(outcomes))
  }

  if (held.signal !== undefined)
    return exitCodeOf(null, held.signal)

  if (outcomes.some(outcome => outcome.timedOut === true))
    return 2

  return outcomes.every(outcome => outcome.ok) ? 0 : 1
}

function shouldIgnoreWatchPath(filename: string | null): boolean {
  if (filename === null)
    return false

  const ignored = ignoredFolders(['.git', 'var', 'tmp'])

  return filename.split('/').some(part => part.startsWith('.git') || ignored.has(part))
}

async function watchAndRun(config: RunConfig, dirs: string[]): Promise<number> {
  const held = holdSignals()
  const watchers: ReturnType<typeof watch>[] = []
  const runConfig = config.json ? { ...config, ndjson: true } : config
  let activeChild: Parameters<HeldSignals['forward']>[0] | undefined
  let stopWatch: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let pending = false

  held.forward({
    kill: (signal) => {
      activeChild?.kill(signal)
      stopWatch?.()
    },
  })

  const stepSignals: HeldSignals = {
    get signal() {
      return held.signal
    },
    forward: (child) => {
      activeChild = child
    },
    release: held.release,
  }

  const trigger = async () => {
    if (running) {
      pending = true

      return
    }

    running = true

    try {
      await runOnce(runConfig, stepSignals)
    }
    finally {
      activeChild = undefined
      running = false
    }

    if (pending && held.signal === undefined) {
      pending = false
      void trigger()
    }
  }

  try {
    await trigger()

    if (held.signal !== undefined)
      return exitCodeOf(null, held.signal)

    if (!config.json)
      console.log(paint(process.stdout).dim('watching for changes (Ctrl-C to stop)...'))

    await new Promise<void>((resolveDone) => {
      stopWatch = () => {
        if (timer !== undefined)
          clearTimeout(timer)

        resolveDone()
      }

      if (held.signal !== undefined) {
        stopWatch()

        return
      }

      for (const dir of new Set(dirs)) {
        watchers.push(watch(dir, { recursive: true }, (_event, filename) => {
          if (held.signal !== undefined || shouldIgnoreWatchPath(filename))
            return

          if (timer !== undefined)
            clearTimeout(timer)

          timer = setTimeout(() => {
            if (held.signal === undefined)
              void trigger()
          }, WATCH_DEBOUNCE_MS)
        }))
      }
    })
  }
  finally {
    for (const watcher of watchers)
      watcher.close()

    held.release()
  }

  return held.signal === undefined ? 0 : exitCodeOf(null, held.signal)
}

// Runs the repo's steps in order and prints one line each, with what failed under a failing one; returns 0 only when every step passed.
export async function check(args: string[], cwd = process.cwd()): Promise<number> {
  const effectiveArgs = args[0] === 'fix' && !existsSync(resolve(cwd, 'fix')) ? ['--fix', ...args.slice(1)] : args
  const separator = effectiveArgs.indexOf('--')
  const ownFlags = separator === -1 ? effectiveArgs : effectiveArgs.slice(0, separator)

  if (ownFlags.includes('--slot') && ownFlags.includes('--no-slot'))
    fail('--slot and --no-slot exclude each other')

  if (ownFlags.includes('--parallel') && ownFlags.includes('--no-parallel'))
    fail('--parallel and --no-parallel exclude each other')

  const parsed = parse(effectiveArgs, usage, options, {
    allowNegative: true,
    exits: EXITS,
    positionals: ['[path...]'],
    replaces: 'chaining docker compose exec <service> bun run check | tail, lint and test by hand, or bun run check && bun run lint && bun run test read through tail, and with --fix each fixer and formatter run by hand',
    examples: [
      'check',
      ['check packages/kit --only lint,test', 'one workspace, two steps'],
      ['check --changed --base main -x', 'narrowed to branch diff, fail fast'],
      ['check --only test --flaky 5', 'run tests 5 times to spot flakes'],
      ['check --coverage 80', 'run tests with coverage and list files below 80%'],
      ['check --in app', 'every step inside the app service'],
      ['check --fix --changed', 'fixers on changed files only'],
    ],
  })
  const settings = placeSettings(parsed.values)
  const rc = await loadCheckConfig(cwd)

  if (parsed.values.fix === true) {
    if (parsed.values.slot === false)
      fail('--no-slot does not apply to --fix')

    if (parsed.values.parallel === false)
      fail('--no-parallel does not apply to --fix')

    for (const flag of ['failed', 'slot', 'parallel', 'fail-fast', 'watch'] as const) {
      if (parsed.values[flag] === true)
        fail(`--${flag} does not apply to --fix`)
    }

    if (parsed.values.retry !== undefined || parsed.values.lock !== undefined)
      fail('--retry and --lock do not apply to --fix')

    if (parsed.values.flaky !== undefined)
      fail('--flaky does not apply to --fix')

    if (parsed.values.coverage !== undefined)
      fail('--coverage does not apply to --fix')

    return runFixers(parsed.values, cwd, parsed.positionals, rc)
  }

  const timeoutRaw = parsed.values.timeout ?? rc?.timeout
  const timeoutMs = timeoutRaw === undefined ? undefined : duration(timeoutRaw, 'timeout', 0)
  const retries = parsed.values.retry === undefined ? 0 : wholeNumber(parsed.values.retry, '--retry', 0, 0)
  const flakyRuns = parsed.values.flaky === undefined ? undefined : wholeNumber(parsed.values.flaky, 'flaky', 0, 2)
  const coverageThreshold = parsed.values.coverage === undefined ? undefined : parseThreshold(parsed.values.coverage)
  const lock = parsed.values.lock ?? rc?.lock

  const hasSlot = Bun.which('slot', { PATH: process.env.PATH ?? '' }) !== null

  // A lock keeps two runs off a shared resource, so without the bin it refuses; --slot only queues, so it runs unqueued.
  if (lock !== undefined && !hasSlot)
    fail('--lock needs the slot bin: bun install -g @kaynooo/cli-wait')

  if (parsed.values.slot === true && !hasSlot)
    console.error('slot bin not found, running unqueued: bun install -g @kaynooo/cli-wait')

  const slotting = parsed.values.slot !== false && hasSlot
  const targets = parsed.positionals
  const projects = await discoverProjects(cwd, targets)
  const found = projects.flatMap(project => project.steps.map(step => ({ ...step, project, label: project.name === undefined ? step.name : `${project.name}/${step.name}` })))

  if (found.length === 0)
    fail(`no ${STEP_NAMES.join(', ')} step in package.json, composer.json, deno.json, Justfile, Makefile, Taskfile, mise, pyproject.toml, Go, Rust, Python or PHP configs, nor in a subfolder`)

  const rcOnly = rc?.only !== undefined && rc.only.length > 0 ? rc.only.join(',') : undefined
  const only = parsed.values.only ?? (coverageThreshold !== undefined ? 'test' : rcOnly)
  let wanted = pick(found, only)

  if (parsed.values.failed === true) {
    const failed = await lastFailed(cwd)

    if (failed === undefined || failed.length === 0)
      fail('no failed step in the last run of this folder')

    wanted = wanted.filter(step => failed.includes(step.label))

    if (wanted.length === 0)
      fail(`none of the steps picked failed in the last run, which failed ${failed.join(', ')}`)
  }

  const planned = await plan(wanted, settings)
  const base = parsed.values.base ?? rc?.base
  const narrowedSteps = parsed.values.changed === true ? await narrowed(planned, base) : planned
  const steps = coverageThreshold === undefined ? narrowedSteps : await withCoverage(narrowedSteps)
  const json = parsed.values.json === true

  if (parsed.values.list === true) {
    if (json)
      printJson(steps.map(({ label, command, source, placement }) => ({ name: label, command, source, ...(placement === undefined ? {} : { in: placement.service }) })))
    else
      console.log(table(steps.map(step => [step.label, step.command, step.source, step.placement?.service ?? 'host'])))

    return 0
  }

  const parallel = parsed.values.parallel ?? rc?.parallel === true
  const quiet = parsed.values.quiet === true

  if (flakyRuns !== undefined) {
    const held = holdSignals()

    try {
      return await runFlaky({ cwd, steps, runs: flakyRuns, slotting, lock, timeoutMs, parallel, json, quiet }, held)
    }
    finally {
      held.release()
    }
  }

  if (coverageThreshold !== undefined) {
    const held = holdSignals()

    try {
      return await runCoverage({ cwd, steps, threshold: coverageThreshold, slotting, lock, timeoutMs, parallel, json, quiet }, held)
    }
    finally {
      held.release()
    }
  }

  const config: RunConfig = {
    cwd,
    steps,
    slotting,
    lock,
    timeoutMs,
    parallel,
    failFast: parsed.values['fail-fast'] === true || rc?.failFast === true,
    retries,
    json,
    quiet,
  }

  if (parsed.values.watch === true)
    return watchAndRun(config, projects.map(project => project.dir))

  const held = holdSignals()

  try {
    return await runOnce(config, held)
  }
  finally {
    held.release()
  }
}
