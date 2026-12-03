import type { ExitRow } from '@kaynooo/cli-kit'
import type { CompareReport } from '../schema'
import process from 'node:process'
import { badUsage, duration, jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { closeLauncher } from '../launcher'
import { renderCompareReport } from '../render'
import { buildCommandSpec, calibrateShell, executeTimedRun } from '../runner'
import { deltaPercent, summarize, welchTTest } from '../stats'
import { gitCheckout, resolveGitRef, withWorktrees } from '../worktree'
import { parsePercent, saveJsonReport } from './shared'

const COMPARE_USAGE = 'bench compare [options] -- <cmd...>: compare command performance between a base git ref and the working tree (or --head ref)'

const COMPARE_EXITS: ExitRow[] = [
  [0, 'comparison completed with no failing regression'],
  [1, 'statistically significant regression exceeded --fail-on-regression, or command failed'],
  [2, 'a usage error, not inside a git repo, or unknown git ref'],
  [127, 'the command could not be started'],
]

const COMPARE_OPTIONS = {
  'base': { type: 'string', short: 'b', description: 'base git ref to compare against (default HEAD)' },
  'head': { type: 'string', description: 'head git ref to compare (default: current working tree)' },
  'runs': { type: 'string', short: 'n', description: 'number of timed runs per side (default 10)' },
  'warmup': { type: 'string', short: 'w', description: 'number of warmup runs per side (default 2)' },
  'min-time': { type: 'string', description: 'minimum total wall time per side (e.g. 2s, 500ms)' },
  'prepare': { type: 'string', description: 'setup command run before each iteration via sh -c' },
  'shell': { type: 'boolean', description: 'run the command through sh -c, its spawn time subtracted (the default)' },
  'no-shell': { type: 'boolean', short: 'N', description: 'run the command directly, split like a shell would, with no shell to subtract' },
  'no-link': { type: 'boolean', description: 'do not link gitignored env files and dependency folders into the temporary worktree' },
  'fail-on-regression': { type: 'string', description: 'exit 1 when statistically significant median slowdown exceeds this percentage (e.g. 10)' },
  'save': { type: 'string', description: 'write JSON comparison results to a file' },
  'json': jsonOption('{kind, timestamp, command, base, head, delta, welch, regressed, thresholdPct?}'),
} as const

export async function compareCmd(args: string[]): Promise<number> {
  const { values, positionals, rest } = parse(args, COMPARE_USAGE, COMPARE_OPTIONS, {
    rest: true,
    exits: COMPARE_EXITS,
    examples: [
      ['bench compare -- bun test src/parser.test.ts', 'compare HEAD against the working tree'],
      ['bench compare --base main --fail-on-regression 10 -- bun run build', 'fail CI on >10% statistically significant slowdown'],
      ['bench compare --base v1.0.0 --head v1.1.0 -n 20 -- bun -e "..."', 'compare two git refs directly'],
    ],
  })

  const trailing = rest ?? (positionals.length > 0 ? positionals : undefined)

  if (trailing === undefined || trailing.length === 0)
    badUsage('give the command to benchmark after --')

  if (rest !== undefined && positionals.length > 0)
    badUsage(`unexpected argument ${positionals[0]}`)

  const runs = wholeNumber(values.runs, 'runs', 10, 1)
  const warmup = wholeNumber(values.warmup, 'warmup', 2, 0)
  const minTimeMs = values['min-time'] === undefined ? 0 : duration(values['min-time'], 'min-time', 0, 's')
  const failThreshold = parsePercent(values['fail-on-regression'], 'fail-on-regression')
  const baseRef = values.base ?? 'HEAD'
  const headRef = values.head
  const link = values['no-link'] !== true

  if (values.shell === true && values['no-shell'] === true)
    badUsage('pass either --shell or --no-shell, not both')

  const shell = values['no-shell'] !== true
  const baseSpec = buildCommandSpec(trailing, shell)
  const cwd = process.cwd()
  const { root, prefix } = await gitCheckout(cwd)
  const baseSha = await resolveGitRef(root, baseRef)
  const headSha = headRef === undefined ? undefined : await resolveGitRef(root, headRef)

  const worktreeSpecs = [
    { root, prefix, sha: baseSha, ref: baseRef, link },
    ...(headSha === undefined ? [] : [{ root, prefix, sha: headSha, ref: headRef!, link }]),
  ]

  const { baseSamples, headSamples } = await withWorktrees(worktreeSpecs, async (runDirs, signals) => {
    const spec = { ...baseSpec, overheadMs: shell ? (await calibrateShell(undefined, signals)).overheadMs : 0 }
    const baseDir = runDirs[0]!
    const headDir = headSha === undefined ? cwd : runDirs[1]!

    // Interleaved warmups so both sides warm caches fairly.
    for (let i = 0; i < warmup; i++) {
      await executeTimedRun(spec, baseDir, values.prepare, signals)
      await executeTimedRun(spec, headDir, values.prepare, signals)
    }

    const baseTimes: number[] = []
    const headTimes: number[] = []
    let baseTotal = 0
    let headTotal = 0
    let pair = 0

    // Interleave runs and alternate order per pair to cancel drift bias.
    for (;;) {
      if (pair % 2 === 0) {
        const b = await executeTimedRun(spec, baseDir, values.prepare, signals)
        const h = await executeTimedRun(spec, headDir, values.prepare, signals)

        baseTimes.push(b)
        headTimes.push(h)
        baseTotal += b
        headTotal += h
      }
      else {
        const h = await executeTimedRun(spec, headDir, values.prepare, signals)
        const b = await executeTimedRun(spec, baseDir, values.prepare, signals)

        headTimes.push(h)
        baseTimes.push(b)
        headTotal += h
        baseTotal += b
      }

      pair++

      if (baseTimes.length >= runs && (minTimeMs === 0 || (baseTotal >= minTimeMs && headTotal >= minTimeMs)))
        break
    }

    return { baseSamples: baseTimes, headSamples: headTimes }
  }).finally(closeLauncher)

  const baseStats = summarize(baseSamples)
  const headStats = summarize(headSamples)
  const welch = welchTTest(baseSamples, headSamples)
  const medianPct = deltaPercent(baseStats.median, headStats.median)
  const meanPct = deltaPercent(baseStats.mean, headStats.mean)
  const p95Pct = deltaPercent(baseStats.p95, headStats.p95)
  const regressed = failThreshold !== undefined && medianPct > failThreshold && welch.significant

  const report: CompareReport = {
    kind: 'compare',
    timestamp: new Date().toISOString(),
    command: baseSpec.name,
    base: {
      ref: baseRef,
      sha: baseSha,
      stats: baseStats,
    },
    head: {
      ref: headRef ?? 'working tree',
      ...(headSha === undefined ? {} : { sha: headSha }),
      stats: headStats,
    },
    delta: {
      medianPct,
      meanPct,
      p95Pct,
    },
    welch,
    regressed,
    ...(failThreshold === undefined ? {} : { thresholdPct: failThreshold }),
  }

  if (values.save !== undefined)
    saveJsonReport(values.save, report)

  if (values.json === true)
    printJson(report)
  else
    renderCompareReport(report)

  return regressed ? 1 : 0
}
