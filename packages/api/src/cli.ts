#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { diffCommand } from './diff'
import { PROBE_COMMAND, probeCommand } from './probe'

export { diffCommand }

// `api __probe <job>`: the capped process compare.ts runs its probes in, never typed by hand.
if (import.meta.main && process.argv[2] === PROBE_COMMAND) {
  await probeCommand(process.argv[3]!)
}
else if (import.meta.main) {
  process.exitCode = await runCli({
    name: 'api',
    about: 'compare the exported TypeScript API of two versions of a package, each change classified breaking or not by the compiler',
    replaces: 'reading two versions of a .d.ts side by side, api-extractor reports diffed by hand',
    defaultCommand: 'diff',
    examples: [
      ['api diff packages/kit', 'the kit since its last release tag, with the level it calls for'],
      ['api diff @kaynooo/utils --to 3.2.0 --used', 'what an upgrade breaks among the exports this project imports'],
    ],
    commands: {
      diff: { summary: 'removed, added and changed exports between two versions, breaking ones first, and the release level they call for (default)', group: 'Compare', run: diffCommand },
    },
  })
}
