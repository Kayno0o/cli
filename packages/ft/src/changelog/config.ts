import type { ChangelogOptions, ResolvedChangelogOptions } from './types'
import { join } from 'node:path'
import process from 'node:process'
import { configuredForge, readUserConfig } from '@kaynooo/cli-kit'
import { ghKeyringToken, ghLogins, glabLogins, readGhConfig, readGlabConfig, readTeaConfig, resolveHostAlias, teaLogins } from '../provider'
import { getCurrentGitBranch, getFirstGitCommit, getGiteaRepo, getLastMatchingTag, getOriginHost, getSafeTagTemplate, isPrerelease } from './git'

const GITHUB = 'github.com'
const GITLAB = 'gitlab.com'
const TRAILING_SLASHES = /\/+$/

export function defineConfig(config: ChangelogOptions) {
  return config
}

// The forge's name in messages.
export function forgeName(config: ChangelogOptions): string {
  if (config.provider === 'github')
    return 'GitHub'

  return config.provider === 'gitlab' ? 'GitLab' : 'Forgejo'
}

// The first host a tea login answers to by URL or SSH host wins, then the default login.
async function teaTokenFor(hosts: (string | undefined)[]): Promise<string | undefined> {
  const logins = teaLogins(await readTeaConfig())
  const matches = (host: string) => logins.find(each => (URL.canParse(each.url) && new URL(each.url).hostname.toLowerCase() === host) || each.sshHost === host)
  const match = hosts.map(host => host === undefined ? undefined : matches(host.toLowerCase())).find(Boolean)

  return (match ?? logins.find(each => each.isDefault))?.token
}

function envProvider(): 'github' | 'gitlab' | 'gitea' | undefined {
  const raw = process.env.FORGE_PROVIDER?.trim().toLowerCase()

  if (raw === 'github')
    return 'github'

  if (raw === 'gitlab')
    return 'gitlab'

  return raw === 'forgejo' || raw === 'gitea' ? 'gitea' : undefined
}

const configFiles = ['ts', 'mts', 'js', 'mjs', 'json'].map(ext => `changelog.config.${ext}`)

const defaultConfig = {
  scopeMap: {},
  types: {
    feat: { title: '✨ New' },
    fix: { title: '🔧 Fixed' },
    perf: { title: '⚡ Faster' },
    refactor: { title: 'refactor', folded: true },
    docs: { title: 'docs', folded: true },
    build: { title: 'build', folded: true },
    types: { title: 'types', folded: true },
    test: { title: 'test', folded: true },
    style: { title: 'style', folded: true },
    ci: { title: 'ci', folded: true },
  },
  titles: {
    breakingChanges: '⚠️ Breaking',
    highlights: '🌟 Highlights',
    maintenance: '🧹 Maintenance',
  },
  contributors: true,
  capitalize: true,
  group: true,
  emoji: true,
  firstParent: false,
  tag: 'v%s',
} satisfies ChangelogOptions

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Later layers win; plain objects merge key by key, anything else (arrays, functions) is replaced, and an undefined value never overrides.
function mergeLayers(...layers: object[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {}

  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined)
        continue

      merged[key] = isPlainObject(value) && isPlainObject(merged[key]) ? mergeLayers(merged[key], value) : value
    }
  }

  return merged
}

async function loadConfigFile(cwd: string): Promise<ChangelogOptions> {
  for (const name of configFiles) {
    const path = join(cwd, name)

    if (await Bun.file(path).exists())
      return (await import(path) as { default?: ChangelogOptions }).default ?? {}
  }

  return {}
}

async function loadPackageConfig(cwd: string): Promise<ChangelogOptions> {
  const file = Bun.file(join(cwd, 'package.json'))

  return !await file.exists() ? {} : (await file.json() as { changelog?: ChangelogOptions }).changelog ?? {}
}

// Layers, lowest first: defaults, the package.json `changelog` field, `changelog.config.*`, then the options passed in.
export async function loadConfig(options: ChangelogOptions, cwd = process.cwd()): Promise<ChangelogOptions> {
  const [packageConfig, fileConfig] = await Promise.all([loadPackageConfig(cwd), loadConfigFile(cwd)])

  return mergeLayers(defaultConfig, packageConfig, fileConfig, options)
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  return values.find(value => value !== undefined && value !== '')
}

function defaultProvider(baseUrl: string): 'github' | 'gitlab' | 'gitea' {
  if (baseUrl === GITHUB)
    return 'github'

  return baseUrl === GITLAB || baseUrl.startsWith('gitlab.') ? 'gitlab' : 'gitea'
}

function defaultApiUrl(provider: 'github' | 'gitlab' | 'gitea', baseUrl: string): string {
  if (provider === 'github')
    return 'api.github.com'

  return provider === 'gitlab' ? `${baseUrl}/api/v4` : `${baseUrl}/api/v1`
}

export async function resolveConfig(options: ChangelogOptions) {
  const config = await loadConfig(options)
  const apiOverride = process.env.FORGE_API_URL?.trim().replace(TRAILING_SLASHES, '')
  const hasApiOverride = apiOverride !== undefined && apiOverride !== ''

  // origin may be the forge's private address, while the links want the public one config.json names.
  const rawOrigin = config.baseUrl === undefined ? await getOriginHost() : undefined
  const origin = rawOrigin === undefined ? undefined : resolveHostAlias(rawOrigin, [])
  const overrideHost = hasApiOverride && URL.canParse(apiOverride) ? new URL(apiOverride).host : undefined

  const isGitlabHost = origin === GITLAB || (origin?.startsWith('gitlab.') ?? false)
  const baseUrl = config.baseUrl ?? overrideHost ?? (origin === GITHUB || isGitlabHost ? origin : configuredForge()?.host ?? origin)

  if (baseUrl === undefined || baseUrl === '')
    throw new Error('no forge to link the notes to: set baseUrl in the changelog config, forge in ~/.config/kaynooo-cli/config.json, or an origin remote')

  config.baseUrl = baseUrl
  config.provider ??= envProvider() ?? defaultProvider(baseUrl)
  config.baseUrlApi ??= hasApiOverride ? apiOverride : defaultApiUrl(config.provider, baseUrl)

  if ((config.token ?? '') === '') {
    let token: string | undefined

    if (config.provider === 'github') {
      const ghs = ghLogins(await readGhConfig())

      token = firstNonEmpty(process.env.FORGE_TOKEN, process.env.GITHUB_TOKEN, process.env.GH_TOKEN, ghs.find(each => each.host === baseUrl.toLowerCase())?.token, await ghKeyringToken())
    }
    else if (config.provider === 'gitlab') {
      const glabs = glabLogins(await readGlabConfig())
      const lower = baseUrl.toLowerCase()

      token = firstNonEmpty(process.env.FORGE_TOKEN, process.env.GITLAB_TOKEN, process.env.GL_TOKEN, glabs.find(each => each.host === lower || each.apiHost === lower)?.token)
    }
    else {
      // A forge named by its public address keeps the tea login of the private one origin uses.
      const configToken = readUserConfig('forge').token

      token = firstNonEmpty(process.env.FORGE_TOKEN, process.env.FORGEJO_TOKEN, process.env.GITEA_TOKEN, await teaTokenFor([baseUrl, origin, rawOrigin]), typeof configToken === 'string' ? configToken : undefined)
    }

    if (token !== undefined)
      config.token = token
  }

  config.to ||= await getCurrentGitBranch()
  config.tagFilter ??= () => true
  config.tag = getSafeTagTemplate(config.tag ?? defaultConfig.tag)
  config.rollup ??= {}
  // Worked out here alone, so a config file setting it never drops a given from.
  config.fromRoot = false

  if (config.from === undefined || config.from === '') {
    const tag = await getLastMatchingTag(config.to, config.tagFilter, config.tag, config.rollup, config.firstParent)

    config.fromRoot = tag === undefined
    config.from = tag ?? await getFirstGitCommit(config.firstParent, config.to)
  }

  // The option names it had before Forgejo, still read from older configs.
  const legacy = config as ChangelogOptions & { gitea?: string, releaseGithub?: string }

  config.repo ||= legacy.gitea ?? process.env.FORGE_REPO?.trim() ?? await getGiteaRepo()
  config.releaseRepo ||= legacy.releaseGithub ?? config.repo
  config.prerelease ??= isPrerelease(config.to)
  config.discordWebhook ??= process.env.DISCORD_WEBHOOK ?? ''

  if (typeof config.repo !== 'string')
    throw new TypeError(`Invalid repository, expected a string but got ${JSON.stringify(config.repo)}`)

  return config as ResolvedChangelogOptions
}
