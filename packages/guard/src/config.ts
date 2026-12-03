import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { findUp, readUserConfig } from '@kaynooo/cli-kit'

export interface GuardConfig {
  // Rule names to skip (e.g. `commit`, `edit`, `remote`).
  disable: string[]
  // Remote hosts allowed by the `remote` rule (exact host or user@host match).
  allowHosts: string[]
  // Extra path segments/prefixes protected from recursive deletion in addition to workspaceRoot() and `.git`.
  protectPaths: string[]
  // Regex patterns for commands explicitly allowed to bypass rules.
  allowCommands: string[]
  // Whether blocks and rewrites are appended to the local audit log (default: true).
  log: boolean
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []
}

function parseLayer(raw: unknown): Partial<GuardConfig> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return {}

  const obj = raw as Record<string, unknown>

  return {
    disable: stringList(obj.disable),
    allowHosts: stringList(obj.allowHosts),
    protectPaths: stringList(obj.protectPaths),
    allowCommands: stringList(obj.allowCommands),
    ...(typeof obj.log === 'boolean' ? { log: obj.log } : {}),
  }
}

function readProjectConfig(cwd: string, home: string): Partial<GuardConfig> {
  const path = findUp(join('.kaynooo', 'guard.json'), cwd, dir => dir === resolve(home) || existsSync(join(dir, '.git')))

  if (path === undefined)
    return {}

  try {
    return parseLayer(Bun.JSONC.parse(readFileSync(path, 'utf8')))
  }
  catch {
    return {}
  }
}

// Loads guard settings from user config; upward `.kaynooo/guard.json` may only tighten safety (`protectPaths`), never disable rules or allow hosts/commands.
export function loadGuardConfig(cwd: string, home: string): GuardConfig {
  const user = parseLayer(readUserConfig('guard', { home }))
  const project = readProjectConfig(cwd, home)
  const merge = (a: string[] | undefined, b: string[] | undefined) => [...new Set([...(a ?? []), ...(b ?? [])])]

  return {
    disable: [...new Set(user.disable ?? [])],
    allowHosts: [...new Set(user.allowHosts ?? [])],
    protectPaths: merge(user.protectPaths, project.protectPaths),
    allowCommands: [...new Set(user.allowCommands ?? [])],
    log: user.log ?? true,
  }
}
