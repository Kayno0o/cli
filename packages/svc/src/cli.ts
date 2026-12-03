#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { controlCmd } from './control'
import { healthCmd } from './health'
import { logsCmd } from './logs'
import { lsCmd } from './ls'
import { statusCmd } from './status'
import { timersCmd } from './timers'

process.exitCode = await runCli({
  name: 'svc',
  about: 'Linux systemd (--user / --system) and journald companion — service listing, health summary, redacted logs, timers, and lifecycle control',
  replaces: 'systemctl --user status/list-units/list-timers and journalctl -u ... --since ... chains',
  defaultCommand: 'ls',
  runBare: true,
  examples: [
    ['svc', 'list active user systemd services'],
    ['svc ls --failed', 'list failed user services'],
    ['svc health', 'failed or degraded services, restarts, and deduplicated recent errors'],
    ['svc status api', 'detailed unit state, PID, memory, CPU, ExecStart, and recent errors'],
    ['svc logs api -n 100 --since 1h', 'redacted journald logs for api'],
    ['svc timers', 'list systemd timers with next and last runs'],
    ['svc restart api', 'restart api and report its post-action state'],
  ],
  aliases: {
    list: 'ls',
  },
  commands: {
    ls: { run: async args => lsCmd(args), summary: 'list systemd services (--all, --failed, --system, --pick, --json)', group: 'Inspect' },
    health: { run: async args => healthCmd(args), summary: 'failed/degraded units, restarts, and deduplicated recent errors', group: 'Inspect' },
    status: { run: async args => statusCmd(args), summary: 'detailed unit inspection (state, PID, memory, CPU, ExecStart, errors)', group: 'Inspect' },
    logs: { run: async args => logsCmd(args), summary: 'redacted journald logs (-n, --since, --grep, --errors, -f, --raw, --json)', group: 'Inspect' },
    timers: { run: async args => timersCmd(args), summary: 'list systemd timers with next/last run times (--system, --json)', group: 'Inspect' },
    start: { run: async args => controlCmd('start', args), summary: 'start one or more systemd units (--dry-run, --system, --json)', group: 'Control' },
    stop: { run: async args => controlCmd('stop', args), summary: 'stop one or more systemd units (--dry-run, --system, --json)', group: 'Control' },
    restart: { run: async args => controlCmd('restart', args), summary: 'restart one or more systemd units (--dry-run, --system, --json)', group: 'Control' },
    reload: { run: async args => controlCmd('reload', args), summary: 'reload one or more systemd units (--dry-run, --system, --json)', group: 'Control' },
    enable: { run: async args => controlCmd('enable', args), summary: 'enable units at boot or login, --now to start them too (--dry-run, --system, --json)', group: 'Control' },
    disable: { run: async args => controlCmd('disable', args), summary: 'disable units, --now to stop them too (--dry-run, --system, --json)', group: 'Control' },
  },
})
