import type { Severity } from '@kaynooo/cli-kit'
import type { Registry } from './registry'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { readMainConfig, SEVERITIES, userConfigReadPath } from '@kaynooo/cli-kit'
import { PUBLIC_REGISTRY, unreachable } from './registry'

// What one .npmrc or bunfig.toml says about registries: a default, one per scope, and tokens by registry address without its protocol.
export interface RegistryConfig {
  registry?: string
  scopes: Record<string, string>
  tokens: Record<string, string>
  scopeTokens: Record<string, string>
  // Token keys whose value reads an environment variable that is not set, with that variable's name.
  unsetTokens?: Record<string, string>
}

const ENV_REFERENCE = /\$\{(\w+)\}|\$(\w+)/g
const COMMENT = /^\s*[#;]/
const SCOPE_REGISTRY = /^(@[^:]+):registry$/
const AUTH_TOKEN = /^(\/\/.+?):_authToken$/
const PROTOCOL = /^\w+:/
const TRAILING_SLASHES = /\/+$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const DEFAULT_PORT = /^(\/\/[^/]+?):(?:443|80)(?=\/|$)/
const QUOTES = /^(["'])(.*)\1$/

function expand(value: string, env: Record<string, string | undefined>): string | undefined {
  let missing = false
  const expanded = value.replace(ENV_REFERENCE, (_, braced: string | undefined, bare: string | undefined) => {
    const found = env[braced ?? bare ?? '']

    missing ||= found === undefined

    return found ?? ''
  })

  return missing ? undefined : expanded
}

// The value itself, undefined when it refers to an environment variable.
function literal(value: string): string | undefined {
  return expand(value, {}) === value ? value : undefined
}

export function parseNpmrc(text: string, env: Record<string, string | undefined>): RegistryConfig {
  const config: RegistryConfig = { scopes: {}, tokens: {}, scopeTokens: {} }

  for (const line of text.split('\n')) {
    const at = line.indexOf('=')

    if (at === -1 || COMMENT.test(line))
      continue

    const key = line.slice(0, at).trim()
    const scope = SCOPE_REGISTRY.exec(key)?.[1]
    const tokenFor = AUTH_TOKEN.exec(key)?.[1]
    const raw = line.slice(at + 1).trim().replace(QUOTES, '$2')
    // only a token reads the environment: a registry address built from it would let a repo's .npmrc send a variable's value to any host
    const value = tokenFor === undefined ? literal(raw) : expand(raw, env)
    const unset = tokenFor === undefined || value !== undefined ? undefined : [...raw.matchAll(ENV_REFERENCE)].map(match => match[1] ?? match[2] ?? '').find(name => env[name] === undefined)

    if (tokenFor !== undefined && unset !== undefined)
      (config.unsetTokens ??= {})[tokenFor] = unset

    if (value === undefined || value === '')
      continue

    if (scope !== undefined)
      config.scopes[scope] = value
    else if (tokenFor !== undefined)
      config.tokens[tokenFor] = value
    else if (key === 'registry')
      config.registry = value
  }

  return config
}

type BunRegistry = string | { url?: string, token?: string }

function bunEntry(entry: BunRegistry, env: Record<string, string | undefined>): { url?: string, token?: string } {
  const url = typeof entry === 'string' ? entry : entry.url
  const token = typeof entry === 'string' || entry.token === undefined ? undefined : expand(entry.token, env)

  return { ...url === undefined || literal(url) === undefined ? {} : { url }, ...token === undefined ? {} : { token } }
}

export function parseBunfig(text: string, env: Record<string, string | undefined>): RegistryConfig {
  const config: RegistryConfig = { scopes: {}, tokens: {}, scopeTokens: {} }
  const install = (Bun.TOML.parse(text) as { install?: { registry?: BunRegistry, scopes?: Record<string, BunRegistry> } }).install

  if (install?.registry !== undefined) {
    const { url, token } = bunEntry(install.registry, env)

    if (url !== undefined)
      config.registry = url

    if (url !== undefined && token !== undefined)
      config.tokens[url.replace(PROTOCOL, '')] = token
  }

  for (const [scope, entry] of Object.entries(install?.scopes ?? {})) {
    const { url, token } = bunEntry(entry, env)

    if (url !== undefined)
      config.scopes[scope.startsWith('@') ? scope : `@${scope}`] = url

    if (token !== undefined)
      config.scopeTokens[scope.startsWith('@') ? scope : `@${scope}`] = token
  }

  return config
}

// A key's address as bun matches it: no trailing slash, and no default port (the registry address has none either once parsed).
function keyAddress(key: string): string {
  return key.replace(TRAILING_SLASHES, '').replace(DEFAULT_PORT, '$1')
}

// The token of the longest key that prefixes the registry address on a path boundary (`//host` never matches `//host.evil/`), as npm and bun do.
function tokenFor(tokens: Record<string, string> | undefined, url: string): { token: string, key: string } | undefined {
  const { host, pathname } = new URL(url)
  const address = `//${host}${pathname.replace(TRAILING_SLASHES, '')}/`
  const best = Object.keys(tokens ?? {}).filter(key => address.startsWith(`${keyAddress(key)}/`)).sort((a, b) => keyAddress(b).length - keyAddress(a).length)[0]

  return best === undefined || tokens?.[best] === undefined ? undefined : { token: tokens[best], key: `${best}:_authToken` }
}

// A token goes over https, or over http to the machine itself, never in clear to another host.
function mayCarryToken(url: string): boolean {
  const { protocol, hostname } = new URL(url)

  return protocol === 'https:' || LOCAL_HOSTS.has(hostname)
}

// The registry a package name is installed from: a scope's own registry wherever a config sets it, else the nearest default, as npm picks it.
export function registryFor(name: string, configs: RegistryConfig[]): Registry {
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : undefined
  const scoped = scope === undefined ? undefined : configs.find(config => config.scopes[scope] !== undefined)
  const url = (scope === undefined ? undefined : scoped?.scopes[scope]) ?? configs.find(config => config.registry !== undefined)?.registry

  if (url === undefined)
    return { url: PUBLIC_REGISTRY }

  const scopeToken = scope === undefined ? undefined : scoped?.scopeTokens[scope]
  const found = scopeToken === undefined ? configs.map(other => tokenFor(other.tokens, url)).find(each => each !== undefined) : undefined
  const token = scopeToken ?? found?.token

  if (!mayCarryToken(url))
    return { url, token: undefined, ...token === undefined ? {} : { withheldFrom: found === undefined ? 'bunfig.toml' : `the .npmrc key ${found.key}` } }

  const unset = token === undefined ? configs.map(other => tokenFor(other.unsetTokens, url)).find(each => each !== undefined) : undefined

  return { url, token, ...found === undefined ? {} : { tokenKey: found.key }, ...unset === undefined ? {} : { unsetVariable: { key: unset.key, name: unset.token } } }
}

// Parses a config file, ending the command on exit 2 ("could not check") when its text is broken.
function readable<T>(path: string, parse: () => T): T {
  try {
    return parse()
  }
  catch (error) {
    return unreachable(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function readIfThere(path: string): Promise<string | undefined> {
  const file = Bun.file(path)

  return await file.exists() ? file.text() : undefined
}

// Every config from the directory up to the root, then the home directory's, each directory's bunfig.toml before its .npmrc, then the user-level files bun reads.
export async function loadConfigs(cwd = process.cwd(), env: Record<string, string | undefined> = process.env, home = homedir()): Promise<RegistryConfig[]> {
  const directories: string[] = []

  for (let dir = cwd; !directories.includes(dir); dir = dirname(dir))
    directories.push(dir)

  if (!directories.includes(home))
    directories.push(home)

  const configs: RegistryConfig[] = []
  const read = new Set<string>()

  async function load(path: string, parse: (text: string) => RegistryConfig): Promise<void> {
    const text = read.has(path) ? undefined : await readIfThere(path)

    read.add(path)

    if (text !== undefined)
      configs.push(readable(path, () => parse(text)))
  }

  for (const dir of directories) {
    await load(join(dir, 'bunfig.toml'), text => parseBunfig(text, env))

    // The home's .npmrc is the user-level one below, which NPM_CONFIG_USERCONFIG and $XDG_CONFIG_HOME can move.
    if (dir !== home)
      await load(join(dir, '.npmrc'), text => parseNpmrc(text, env))
  }

  // The user-level files bun reads whatever the folder: a dotted bunfig in $XDG_CONFIG_HOME (else the home), and the .npmrc named by NPM_CONFIG_USERCONFIG, else the one in $XDG_CONFIG_HOME when it exists, else the home's.
  const xdg = env.XDG_CONFIG_HOME !== undefined && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : undefined
  const xdgNpmrc = xdg === undefined ? undefined : join(xdg, '.npmrc')
  const userNpmrc = env.NPM_CONFIG_USERCONFIG ?? (xdgNpmrc !== undefined && await Bun.file(xdgNpmrc).exists() ? xdgNpmrc : join(home, '.npmrc'))

  await load(join(xdg ?? home, '.bunfig.toml'), text => parseBunfig(text, env))
  await load(userNpmrc, text => parseNpmrc(text, env))

  return configs
}

export { SEVERITIES }
export type { Severity }

// The level `pkg check` refuses at when no config sets blockSeverity.
export const DEFAULT_BLOCK_SEVERITY: Severity = 'high'

// What pkg's own config file sets: the SPDX licences allowed, and the advisory severity at which a package is refused.
export interface PkgSettings {
  licenses?: string[] | undefined
  blockSeverity?: Severity | undefined
  // Days a version must be old, when --min-age is not given.
  minAge?: number | undefined
  // Registry lookups in flight at once in `audit` and `outdated`.
  concurrency?: number | undefined
  // Names or `@scope/*` globs whose age is not checked, the user's own scopes by default.
  trusted?: string[] | undefined
}

const SETTINGS_FILE = '.pkgrc.json'

export function isSeverity(value: unknown): value is Severity {
  return SEVERITIES.includes(value as Severity)
}

// The settings in one config file's text, a key of the wrong shape left out.
export function parseSettings(text: string): PkgSettings {
  const raw = Bun.JSONC.parse(text) as { licenses?: unknown, blockSeverity?: unknown, minAge?: unknown, concurrency?: unknown, trusted?: unknown } | null
  const settings: PkgSettings = {}

  if (Array.isArray(raw?.licenses) && raw.licenses.every(each => typeof each === 'string'))
    settings.licenses = raw.licenses

  if (isSeverity(raw?.blockSeverity))
    settings.blockSeverity = raw.blockSeverity

  if (typeof raw?.minAge === 'number' && Number.isInteger(raw.minAge) && raw.minAge >= 0)
    settings.minAge = raw.minAge

  if (typeof raw?.concurrency === 'number' && Number.isInteger(raw.concurrency) && raw.concurrency > 0)
    settings.concurrency = raw.concurrency

  if (Array.isArray(raw?.trusted) && raw.trusted.every(each => typeof each === 'string'))
    settings.trusted = raw.trusted

  return settings
}

// The `.pkgrc.json` files from the directory up to the root, then `pkg` in config.json(c), then ~/.config/kaynooo-cli/pkg.json (or legacy ~/.config/pkg/config.json), each key taken from the nearest file that sets it.
export async function loadSettings(cwd = process.cwd(), home?: string): Promise<PkgSettings> {
  const files: string[] = []

  for (let dir = cwd; !files.includes(join(dir, SETTINGS_FILE)); dir = dirname(dir))
    files.push(join(dir, SETTINGS_FILE))

  const settings: PkgSettings = {}

  for (const file of files) {
    const text = await readIfThere(file)

    if (text === undefined)
      continue

    const found = readable(file, () => parseSettings(text))

    settings.licenses ??= found.licenses
    settings.blockSeverity ??= found.blockSeverity
    settings.minAge ??= found.minAge
    settings.concurrency ??= found.concurrency
    settings.trusted ??= found.trusted
  }

  const mainSection = readMainConfig({ home }).pkg

  if (typeof mainSection === 'object' && mainSection !== null && !Array.isArray(mainSection)) {
    const found = parseSettings(JSON.stringify(mainSection))

    settings.licenses ??= found.licenses
    settings.blockSeverity ??= found.blockSeverity
    settings.minAge ??= found.minAge
    settings.concurrency ??= found.concurrency
    settings.trusted ??= found.trusted
  }

  const legacyFile = userConfigReadPath('pkg', [['pkg', 'config.json']], { home })
  const legacyText = await readIfThere(legacyFile)

  if (legacyText !== undefined) {
    const found = readable(legacyFile, () => parseSettings(legacyText))

    settings.licenses ??= found.licenses
    settings.blockSeverity ??= found.blockSeverity
    settings.minAge ??= found.minAge
    settings.concurrency ??= found.concurrency
    settings.trusted ??= found.trusted
  }

  return settings
}
