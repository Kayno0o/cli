import { relative } from 'node:path'
import process from 'node:process'
import { runCommand } from '@kaynooo/cli-kit'
import { git } from '../git'
import { lastTag } from './release-many'
import { nextVersion } from './release-version'

interface ApiChange { name: string, kind: 'removed' | 'added' | 'changed', breaking: boolean, reasons: string[] }

interface ApiDiff { name: string, level: 'major' | 'minor' | 'patch', changes: ApiChange[] }

const RANK = { patch: 0, minor: 1, major: 2 }

const VERSION_PARTS = /[.-]/

const KINDS = ['added', 'changed', 'removed'] as const

export const API_HINT = 'api bin not found, API changes not checked: bun install -g @kaynooo/cli-api'

// The level a bump level or an exact version amounts to from the current version.
function levelOf(current: string, asked: string): 'major' | 'minor' | 'patch' {
  const [from, to] = [current, nextVersion(current, asked)].map(version => version.split(VERSION_PARTS).slice(0, 3).map(Number))

  if (from?.[0] !== to?.[0])
    return 'major'

  return from?.[1] === to?.[1] ? 'patch' : 'minor'
}

// The lines reporting a package's API changes since its last tag, from the `api` bin; nothing before a first release.
export async function apiReport(dir: string, prefix: string, current: string | undefined, asked: string, label: string): Promise<string[]> {
  const bin = Bun.which('api', { PATH: process.env.PATH ?? '' })

  if (bin === null)
    return []

  const root = await git(['rev-parse', '--show-toplevel'])
  const since = await lastTag(`${prefix}*`, root)

  if (since === undefined)
    return []

  let diff: ApiDiff

  try {
    const ran = await runCommand([bin, 'diff', relative(root, dir) || '.', '--from', since, '--json'], { cwd: root })

    if (ran.code !== 0 && ran.code !== 1)
      throw new Error(ran.text.trim().split('\n', 1).join('') || `exit ${ran.code}`)

    diff = JSON.parse(ran.stdout) as ApiDiff
  }
  catch (error) {
    return [`  warning: API changes of ${label} not checked: ${error instanceof Error ? error.message : String(error)}`]
  }

  const lines = diff.changes.filter(change => change.breaking).map(change => `  breaking: ${change.name} ${change.reasons.join('; ')}`)
  const others = KINDS.map(kind => ({ kind, count: diff.changes.filter(change => !change.breaking && change.kind === kind).length })).filter(({ count }) => count > 0)

  if (others.length > 0)
    lines.push(`  ${others.map(({ kind, count }) => `${count} ${kind}`).join(', ')}`)

  if (current !== undefined) {
    const level = levelOf(current, asked)

    if (RANK[level] < RANK[diff.level])
      lines.push(`  warning: ${diff.name} asks ${level}, its API changes suggest ${diff.level}`)
  }

  return lines
}
