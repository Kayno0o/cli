#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { compareCmd } from './commands/compare'
import { diffCmd } from './commands/diff'
import { httpCmd } from './commands/http'
import { runCmd } from './commands/run'

process.exitCode = await runCli({
  name: 'bench',
  about: 'command and HTTP benchmarking with git-ref regression comparison and baseline diffing',
  replaces: 'shell time loops, hyperfine, ab, wrk and oha',
  defaultCommand: 'run',
  examples: [
    ['bench -n 20 -- bun -e "1 + 1"', 'benchmark a command (default run)'],
    ['bench --cmd "bun -e 1" --cmd "true"', 'compare commands side-by-side with Welch t-test'],
    ['bench compare --base HEAD -- bun test', 'compare a command against a git ref in a temporary worktree'],
    ['bench http -c 10 -n 100 http://localhost:3000/health', 'concurrent HTTP load test'],
    ['bench diff baseline.json current.json', 'compare two saved benchmark JSON files'],
  ],
  commands: {
    run: { summary: 'time a command or compare multiple --cmd commands side-by-side (default)', run: runCmd },
    compare: { summary: 'compare command performance against a git ref in a temporary worktree', run: compareCmd },
    http: { summary: 'concurrent HTTP load benchmark with throughput, status codes and latency percentiles', run: httpCmd },
    diff: { summary: 'compare two saved bench JSON outputs and flag regressions', run: diffCmd },
  },
})
