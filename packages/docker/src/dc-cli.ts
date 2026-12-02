#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { completion, parse, runCli } from '@kaynooo/cli-kit'
import { dc } from './dc'
import { dlog } from './dlog'
import { dx } from './dx'
import { dcEnv } from './env'
import { serviceCandidates } from './helpers'
import { dcLogs } from './logs'
import { dcPort, dcPorts } from './port'
import { dcStats } from './stats'

const shellUsage = `dc shell [service]

Opens an interactive shell (bash when available, else sh) in a compose service, starting it first if stopped.
With no service named, opens the service picker on a terminal or lists services off one.`

const SHELL_EXITS: ExitRow[] = [
  ['its own', 'the exit code of the shell or docker compose up'],
  [1, 'no compose service here or none by that name'],
  [2, 'a usage error'],
]

const execUsage = `dc exec [compose exec options] <service> <cmd...>

Runs a command inside a compose service on the nearest stack.
Options before <service> (such as -T, -u, -w, -e) are passed through to \`docker compose exec\`.`

const EXEC_EXITS: ExitRow[] = [
  ['its own', 'the exit code of the command run'],
  [1, 'several stacks match or compose failed'],
  [2, 'a usage error'],
]

const composeUsage = `dc compose [project] <compose args...>

Passes any docker compose verb (up, down, ps, restart, stop, build, config...) to the nearest compose stack, or to the named project when several stacks exist here.`

const COMPOSE_EXITS: ExitRow[] = [
  ['its own', 'the exit code of docker compose'],
  [1, 'several stacks match or compose failed'],
  [2, 'a usage error'],
]

const COMPOSE_VERBS: [string, string][] = [
  ['up', 'create and start containers'],
  ['down', 'stop and remove containers'],
  ['ps', 'list containers'],
  ['restart', 'restart service containers'],
  ['stop', 'stop running containers'],
  ['build', 'build or rebuild services'],
]

// Arguments that delegate to the service picker / listing when typed directly after `dc`.
const DX_FLAGS = new Set(['-', '--json', '--list', '--names', '--emit', '--masked', '--show'])

function wantsLocalHelp(args: readonly string[]): boolean {
  let seenHelp = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!

    if (arg === '--help' || arg === '-h' || arg === '--help=json') {
      seenHelp = true

      continue
    }

    if (arg === '--plain' || arg.startsWith('--color='))
      continue

    if (arg === '--color' && args[i + 1] !== undefined) {
      i++

      continue
    }

    return false
  }

  return seenHelp
}

async function dcShell(args: string[]): Promise<number> {
  const parsed = parse(args, shellUsage, {}, {
    positionals: ['[service]'],
    candidates: { '[service]': serviceCandidates },
    exits: SHELL_EXITS,
    examples: [
      ['dc shell', 'pick a service and open its shell'],
      ['dc shell app', 'open a shell in app'],
    ],
  })
  const [service] = parsed.positionals

  return service === undefined ? dx([]) : dx([service, 'shell'])
}

async function dcExec(args: string[]): Promise<number> {
  if (completion.active || args.length === 0 || wantsLocalHelp(args)) {
    parse(args, execUsage, {}, {
      positionals: ['<service>', '<cmd...>'],
      candidates: { '<service>': serviceCandidates },
      exits: EXEC_EXITS,
      examples: [
        ['dc exec api sh', 'run sh inside api'],
        ['dc exec -T db psql -U app', 'run non-interactively with compose exec flags'],
      ],
    })
  }

  return dc(['exec', ...args])
}

async function dcCompose(args: string[]): Promise<number> {
  if (completion.active || wantsLocalHelp(args)) {
    parse(args, composeUsage, {}, {
      positionals: ['[verb]', '[service...]'],
      candidates: {
        '[verb]': () => COMPOSE_VERBS,
        '[service...]': serviceCandidates,
      },
      exits: COMPOSE_EXITS,
      examples: [
        ['dc up -d', 'start containers in the background'],
        ['dc ps', 'list containers of the nearest stack'],
        ['dc build api', 'rebuild the api service'],
      ],
    })
  }

  const [first] = args

  return first === undefined || DX_FLAGS.has(first) ? dx(args) : dc(args)
}

process.exitCode = await runCli({
  name: 'dc',
  about: 'unified Docker Compose CLI — service picker/listing, health & error summary, redacted logs, masked env, resource stats, shell/exec, deterministic ports, and compose passthrough',
  replaces: 'docker compose -f ..., docker compose ps/logs/exec, and hand-rolled container inspection',
  defaultCommand: 'compose',
  runBare: true,
  examples: [
    ['dc', 'pick a compose service (TTY) or list services (non-TTY)'],
    ['dc health', 'every service state, health and recent errors'],
    ['dc logs api --tail 50 --no-follow', 'redacted logs for api'],
    ['dc env api --grep ^DB_', 'masked environment variables of api matching ^DB_'],
    ['dc stats', 'one-shot CPU, memory, I/O and PIDs across running services'],
    ['dc shell app', 'open a shell inside app'],
    ['dc port api', 'deterministic FNV-1a port for api'],
    ['dc up -d', 'pass through to docker compose on the nearest stack'],
  ],
  commands: {
    list: { run: dx, summary: 'pick a compose service (TTY) or list services (non-TTY)', group: 'Services' },
    health: { run: dlog, summary: 'service state, health, and deduplicated recent errors', group: 'Services' },
    logs: { run: dcLogs, summary: 'redacted logs by default (--tail, --since, --grep, --errors, --raw)', group: 'Services' },
    env: { run: dcEnv, summary: 'container environment with secrets masked (--grep, --json)', group: 'Services' },
    stats: { run: dcStats, summary: 'one-shot container resource usage table (--json)', group: 'Services' },
    shell: { run: dcShell, summary: 'open an interactive shell in a service (starts it if stopped)', group: 'Run' },
    exec: { run: dcExec, summary: 'run a command inside a compose service', group: 'Run' },
    port: { run: async args => Promise.resolve(dcPort(args)), summary: 'deterministic FNV-1a host port for a service name', group: 'Network' },
    ports: { run: dcPorts, summary: 'list published host -> container ports across services', group: 'Network' },
    compose: { run: dcCompose, summary: 'pass any docker compose verb (up, down, ps, restart, stop, build...) to the stack', group: 'Compose' },
  },
  aliases: {
    ls: 'list',
  },
})
