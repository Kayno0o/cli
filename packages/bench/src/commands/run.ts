import type { ExitRow } from '@kaynooo/cli-kit'
import type { RunBenchmarkResult, RunReport } from '../schema'
import { badUsage, duration, holdSignals, jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { renderRunReport } from '../render'
import { benchmarkCommand, buildCommandSpec } from '../runner'
import { welchTTest } from '../stats'
import { saveJsonReport } from './shared'

const RUN_USAGE = 'bench run [options] -- <cmd...>\nbench run [options] --cmd <cmd> [--cmd <cmd>...]: time one command or compare several commands side-by-side'

const RUN_EXITS: ExitRow[] = [
  [0, 'every benchmark completed'],
  [1, 'a command or --prepare step failed, or --save could not be written'],
  [2, 'a usage error'],
  [127, 'a command could not be started'],
]

const RUN_OPTIONS = {
  'runs': { type: 'string', short: 'n', description: 'number of timed runs (default 10)' },
  'warmup': { type: 'string', short: 'w', description: 'number of warmup runs before timing (default 2)' },
  'min-time': { type: 'string', description: 'minimum total wall time for timed runs (e.g. 2s, 500ms)' },
  'prepare': { type: 'string', description: 'setup command run before each iteration via sh -c' },
  'shell': { type: 'boolean', description: 'run the command through sh -c' },
  'cmd': { type: 'string', short: 'c', multiple: true, description: 'command to benchmark, repeatable to compare side-by-side' },
  'save': { type: 'string', description: 'write JSON benchmark results to a file for later bench diff' },
  'json': jsonOption('{kind, timestamp, benchmarks: [{name, command, warmup, stats, ratio?, welch?}]}'),
} as const

export async function runCmd(args: string[]): Promise<number> {
  const { values, positionals, rest } = parse(args, RUN_USAGE, RUN_OPTIONS, {
    rest: true,
    exits: RUN_EXITS,
    examples: [
      ['bench run -n 20 -w 3 -- bun -e "1 + 1"', 'benchmark a single command'],
      ['bench --cmd "bun -e 1" --cmd "true"', 'compare two commands side-by-side'],
      ['bench run --save baseline.json -- bun test', 'save results for later bench diff'],
    ],
  })

  const runs = wholeNumber(values.runs, 'runs', 10, 1)
  const warmup = wholeNumber(values.warmup, 'warmup', 2, 0)
  const minTimeMs = values['min-time'] === undefined ? 0 : duration(values['min-time'], 'min-time', 0, 's')
  const forceShell = values.shell === true
  const cmdFlags = values.cmd ?? []
  const trailing = rest ?? (positionals.length > 0 ? positionals : undefined)

  if (cmdFlags.length > 0 && trailing !== undefined && trailing.length > 0)
    badUsage('pass commands with --cmd or after --, not both')

  if (cmdFlags.length === 0 && (trailing === undefined || trailing.length === 0))
    badUsage('give a command after -- or with --cmd')

  if (rest !== undefined && positionals.length > 0)
    badUsage(`unexpected argument ${positionals[0]}`)

  const specs = cmdFlags.length > 0
    ? cmdFlags.map((cmd) => {
      if (cmd.trim() === '')
        badUsage('--cmd cannot be empty')

      return buildCommandSpec(cmd, forceShell)
    })
    : [buildCommandSpec(trailing!, forceShell)]

  const signals = holdSignals()
  const rawResults: RunBenchmarkResult[] = []

  try {
    for (const spec of specs) {
      const stats = await benchmarkCommand(spec, {
        runs,
        warmup,
        minTimeMs,
        ...(values.prepare === undefined ? {} : { prepare: values.prepare }),
        signals,
      })

      rawResults.push({
        name: spec.name,
        command: spec.name,
        warmup,
        stats,
      })
    }
  }
  finally {
    signals.release()
  }

  let benchmarks = rawResults

  if (rawResults.length > 1) {
    benchmarks = [...rawResults].sort((a, b) => (a.stats.median - b.stats.median) || (a.stats.mean - b.stats.mean))

    const fastest = benchmarks[0]!

    benchmarks = benchmarks.map((item, index) => {
      if (index === 0)
        return { ...item, ratio: 1 }

      const ratio = fastest.stats.median > 0 ? item.stats.median / fastest.stats.median : 1

      return {
        ...item,
        ratio,
        welch: welchTTest(fastest.stats.samples, item.stats.samples),
      }
    })
  }

  const report: RunReport = {
    kind: 'run',
    timestamp: new Date().toISOString(),
    benchmarks,
  }

  if (values.save !== undefined)
    saveJsonReport(values.save, report)

  if (values.json === true)
    printJson(report)
  else
    renderRunReport(report)

  return 0
}
