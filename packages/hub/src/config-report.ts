import type { Host } from './checks'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { findUp, loadTheme, mainConfigPath, stateHome, userConfigReadPath, workspaceRoot } from '@kaynooo/cli-kit'

export interface ConfigSource {
  kind: 'file' | 'env'
  name: string
  where: string
  /** `set` or `absent`, `invalid` for a file that does not parse. */
  status: 'set' | 'absent' | 'invalid'
  /** The value of an environment variable, masked for the ones that hold a secret. */
  value?: string
}

export interface ConfigReport {
  workspace: string
  theme: { preset: string, sources: string[] }
  sources: ConfigSource[]
}

// Per-bin user config files supported as fallbacks when not defined as sections in config.json(c).
const USER_FILES: [string, string[][]][] = [
  ['theme', []],
  ['cli', []],
  ['ft', [['ft', 'config.json']]],
  ['db', [['db', 'config.json']]],
  ['pkg', [['pkg', 'config.json']]],
  ['ws', []],
  ['out', []],
  ['dc', []],
  ['g', []],
  ['check', []],
  ['sf', []],
  ['waitfor', []],
  ['slot', []],
  ['src', []],
  ['guard', []],
  ['wt', []],
  ['proc', []],
  ['probe', []],
  ['arc', []],
  ['dev', []],
]
const PROJECT_FILES = [join('.kaynooo', 'theme.json'), join('.kaynooo', 'guard.json'), '.pkgrc.json']
const ENV = [
  'KAYNOOO_WORKSPACE',
  'KAYNOOO_CLI_NO_USAGE',
  'KIT_MODE',
  'KIT_THEME',
  'KIT_HELP',
  'CI',
  'CLAUDECODE',
  'AI_AGENT',
  'CODEX_SANDBOX',
  'CODEX_CI',
  'CURSOR_AGENT',
  'OPENCODE',
  'GEMINI_CLI',
  'ANTIGRAVITY_AGENT',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_DISABLE_COLORS',
  'COLORTERM',
  'TERM',
  'BROWSER',
  'EDITOR',
  'VISUAL',
  'SLOT_DIR',
  'PAGE_CHROMIUM',
  'PLAYWRIGHT_BROWSERS_PATH',
  'DL_FORGEJO_URL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'BUN_INSTALL',
  'COMPOSE_FILE',
  'COMPOSE_PATH_SEPARATOR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_TMPDIR',
  'GITHUB_TOKEN',
  'DISCORD_WEBHOOK',
]
const SECRETS = new Set(['GITHUB_TOKEN', 'DISCORD_WEBHOOK'])

function fileStatus(path: string): ConfigSource['status'] {
  if (!existsSync(path))
    return 'absent'

  try {
    Bun.JSONC.parse(readFileSync(path, 'utf8'))

    return 'set'
  }
  catch {
    return 'invalid'
  }
}

// Every config file a bin reads and every environment variable that changes one, with where it was looked for and whether it is there.
export function configReport(host: Pick<Host, 'home'>, env: Record<string, string | undefined> = process.env, from = process.cwd()): ConfigReport {
  const location = { home: host.home, xdg: env.XDG_CONFIG_HOME }
  const main = mainConfigPath(location)
  const sources: ConfigSource[] = [
    { kind: 'file', name: main.endsWith('.jsonc') ? 'config.jsonc' : 'config.json', where: main, status: fileStatus(main) },
    ...USER_FILES.map(([bin, legacy]): ConfigSource => {
      const where = userConfigReadPath(bin, legacy, location)

      return { kind: 'file', name: `${bin}.json`, where, status: fileStatus(where) }
    }),
  ]

  const stateExcluded = join(env.XDG_STATE_HOME === undefined ? join(host.home, '.local', 'state') : stateHome(env), 'kaynooo-cli', 'pkg-excluded.json')
  const legacyExcluded = userConfigReadPath('pkg-excluded', [], location)
  const excludedWhere = !existsSync(stateExcluded) && existsSync(legacyExcluded) ? legacyExcluded : stateExcluded

  sources.push({ kind: 'file', name: 'pkg-excluded.json', where: excludedWhere, status: fileStatus(excludedWhere) })

  for (const name of PROJECT_FILES) {
    // Up to the repository root or the home folder, as the bins look.
    const where = findUp(name, from, dir => dir === resolve(host.home) || existsSync(join(dir, '.git')))

    sources.push({ kind: 'file', name, where: where ?? `${name} (none found upward from ${from})`, status: where === undefined ? 'absent' : fileStatus(where) })
  }

  for (const name of ENV) {
    const value = env[name]

    sources.push({ kind: 'env', name, where: 'environment', status: value === undefined || value === '' ? 'absent' : 'set', ...value === undefined || value === '' ? {} : { value: SECRETS.has(name) ? '(hidden)' : value } })
  }

  const { sources: themes, preset } = loadTheme({ env, from, home: host.home, warn: () => undefined })

  return { workspace: workspaceRoot({ env, home: host.home }), theme: { preset, sources: themes }, sources }
}
