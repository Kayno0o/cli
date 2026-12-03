import type { ExitRow } from '@kaynooo/cli-kit'
import type { WhyChain, WhyResult } from '../why'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { capped, fail, jsonOption, limitOf, limitOptions, parse, printJson, role, writeErr } from '@kaynooo/cli-kit'
import { nearestFolder } from '../root'
import { detectWhyLockfile, parseLockGraph, traceWhy } from '../why'

const usage = `pkg why <name> [dir]

Traces why a package is installed in the nearest lockfile (bun.lock, package-lock.json, pnpm-lock.yaml, yarn.lock, composer.lock, Cargo.lock or uv.lock), showing installed versions and direct or transitive dependency chains.`

const EXITS: ExitRow[] = [
  [0, 'the package is in the lockfile'],
  [1, 'the package is not in the lockfile'],
  [2, 'no lockfile found, unreadable lockfile or a usage error'],
]

const CHAINS_LIMIT = 30

const options = {
  ...limitOptions(CHAINS_LIMIT),
  json: jsonOption('{package, lockfile, found, versions, direct, chains, truncated}'),
} as const

function formatStep(step: { name: string, version: string }): string {
  return step.version === '' ? step.name : `${step.name}@${step.version}`
}

export function formatChain(chain: WhyChain): string {
  return [chain.root, ...chain.steps.map(formatStep)].join(' -> ')
}

export function renderWhy(result: WhyResult, limit: number, stream: { isTTY?: boolean } = process.stdout, env: Record<string, string | undefined> = process.env): string {
  const id = role('id', stream, env)
  const label = role('label', stream, env)
  const warn = role('warn', stream, env)

  if (!result.found) {
    const asked = result.requestedVersion === undefined ? result.package : `${result.package}@${result.requestedVersion}`

    return `${id(asked)} is not in ${result.lockfile}`
  }

  const versionText = result.versions.length > 0 ? result.versions.join(', ') : 'unknown'
  let kindTag = 'orphan'

  if (result.direct)
    kindTag = 'direct'
  else if (result.chains.length > 0)
    kindTag = 'transitive'

  const header = `${id(result.package)} ${label(`(${versionText}; ${kindTag}; ${result.lockfile})`)}`

  if (result.chains.length === 0)
    return `${header}\n  ${warn('no path from the project manifest')}`

  const { shown, footer } = capped(result.chains, limit)
  const lines = shown.map((chain) => {
    const tag = chain.direct ? ` ${label('(direct)')}` : ''

    return `  ${formatChain(chain)}${tag}`
  })

  if (footer !== undefined)
    lines.push(`  ${label(footer)}`)
  else if (result.truncated)
    lines.push(`  ${label('additional paths omitted to avoid graph explosion')}`)

  return [header, ...lines].join('\n')
}

export function why(args: string[]): number {
  const { values, positionals: [name, askedDir] } = parse(args, usage, options, {
    positionals: ['<name>', '[dir]'],
    exits: EXITS,
    examples: ['pkg why zod', ['pkg why minimatch --json', 'machine-readable dependency chains']],
  })
  const limit = limitOf(values, CHAINS_LIMIT)
  const from = resolve(askedDir ?? process.cwd())
  const dir = nearestFolder(from, folder => detectWhyLockfile(folder) !== undefined)

  if (dir === undefined)
    fail(`no lockfile (bun.lock, package-lock.json, pnpm-lock.yaml, yarn.lock, composer.lock, Cargo.lock or uv.lock) in ${from} or above`)

  if (dir !== from)
    writeErr(`using the lockfile in ${dir}`)

  const lockfile = detectWhyLockfile(dir)!
  const text = readFileSync(join(dir, lockfile), 'utf8')
  const graph = parseLockGraph(lockfile, text, dir)
  const result = traceWhy(graph, name)

  if (values.json === true) {
    const { shown } = capped(result.chains, limit)

    printJson({
      ...result,
      chains: shown.map(chain => ({ ...chain, path: formatChain(chain) })),
      truncated: result.truncated || shown.length < result.chains.length,
    })
  }
  else {
    console.log(renderWhy(result, limit))
  }

  return result.found ? 0 : 1
}
