#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { groupCommand, statsCommand } from './commands/aggregate'
import { diffCommand } from './commands/diff'
import { getCommand } from './commands/get'
import { delCommand, setCommand } from './commands/patch'
import { shapeCommand } from './commands/shape'

export { delCommand, diffCommand, getCommand, groupCommand, setCommand, shapeCommand, statsCommand }

if (import.meta.main) {
  process.exitCode = await runCli({
    name: 'jx',
    about: 'query, inspect shape, semantically diff, surgically patch and aggregate JSON, JSONC, YAML, TOML, JSONL and CSV',
    replaces: 'jq, yq, python -c "import json...", awk and sort | uniq -c on structured files and logs',
    defaultCommand: 'get',
    examples: [
      ['jx get .version package.json', 'query a value by path'],
      ['jx get "items[?status==error].msg" logs.jsonl', 'filter records and extract a field'],
      ['jx shape events.jsonl', 'compact structural schema with secret masking'],
      ['jx diff config.json config.yaml', 'semantic diff across formats'],
      ['jx set config.yaml server.port=8080', 'atomically patch a structured file'],
      ['jx group --top 10 level logs.jsonl', 'count and rank occurrences with bars'],
      ['jx stats latency_ms requests.csv', 'min, p50, p95, p99, max, mean, sum and sparkline'],
    ],
    commands: {
      get: { summary: 'query values with dot/bracket paths, wildcards and filters (default)', group: 'Query & Inspect', run: getCommand },
      shape: { summary: 'compact structural schema with inferred types, counts and masked samples', group: 'Query & Inspect', run: shapeCommand },
      diff: { summary: 'semantic diff between two structured files, ignoring key order and format', group: 'Compare & Patch', run: diffCommand },
      set: { summary: 'atomically set one or more paths in a JSON, YAML or TOML file', group: 'Compare & Patch', run: setCommand },
      del: { summary: 'atomically delete one or more paths from a JSON, YAML or TOML file', group: 'Compare & Patch', run: delCommand },
      group: { summary: 'count and rank occurrences by field with percentages and bars', group: 'Aggregate', run: groupCommand },
      stats: { summary: 'compute min, p50, p95, p99, max, mean, sum and distribution sparkline', group: 'Aggregate', run: statsCommand },
    },
  })
}
