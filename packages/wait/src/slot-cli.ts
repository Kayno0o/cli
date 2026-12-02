#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { listSlots, runSlotted } from './slot'

process.exitCode = await runCli({
  name: 'slot',
  about: 'waits in FIFO order for free machine-wide slots, then runs the command and exits with its code',
  replaces: 'flock wrappers, hand-written heavy.sh queues and parallel runs fighting over one test database',
  defaultCommand: 'run',
  runBare: true,
  examples: [
    ['slot -- bunx vue-tsc', 'wait for a free slot, then type-check'],
    ['slot --lock shop-test-db -- vendor/bin/phpunit', 'one phpunit at a time on the shared test database'],
    ['slot -w 2 -- bun test', 'reserve 2 slots for a heavy test run'],
    ['slot ls', 'list active holders and waiters'],
  ],
  commands: {
    run: { run: runSlotted, summary: 'wait for free slots/locks and run a command after --' },
    ls: { run: listSlots, summary: 'list who holds a slot or lock and who waits for one' },
  },
  aliases: {
    list: 'ls',
  },
})
