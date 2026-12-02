#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runMain } from '@kaynooo/cli-kit'
import { listSlots, runSlotted } from './slot'

process.exitCode = await runMain({ name: 'slot', run: async args => args[0] === 'ls' || args[0] === 'list' ? listSlots(args.slice(1)) : runSlotted(args) })
