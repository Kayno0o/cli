import type { Forge } from '@kaynooo/cli-kit'
import type { Host, Result } from './check-tools'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { configuredForge, readUserConfig, xdgFolder } from '@kaynooo/cli-kit'
import { firstLine, ownBin, readJsonText } from './check-tools'

const QUOTES = /^["']|["']$/g
const YAML_TAG = /^!!\w+\s+/
const LOGIN_LINE = /^\s*(-\s+)?([a-z_]+):(.*)$/
const HOST_HEADER = /^(\s*)([a-z0-9.-]+):$/i
const KV_LINE = /^\s*([a-z_]+):(.*)$/i

function forgeOf(home: string): Forge | undefined {
  return configuredForge({ home, xdg: process.env.XDG_CONFIG_HOME })
}

// Other hosts the same forge answers on, from `cli.forgeHosts` (or legacy `doctor.forgeHosts` / doctor.json).
function extraForgeHosts(home: string): string[] {
  const where = { home, xdg: process.env.XDG_CONFIG_HOME }
  const raw = readUserConfig('cli', where).forgeHosts ?? readUserConfig('doctor', where).forgeHosts

  return Array.isArray(raw) ? raw.filter((each): each is string => typeof each === 'string') : []
}

function readTextFile(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }
  catch {
    return ''
  }
}

function teaHosts(config: string): string[] {
  const hosts: string[] = []
  let current: Record<string, string> | undefined

  const finish = () => {
    if (current?.url !== undefined && current.token !== undefined && current.token !== '' && URL.canParse(current.url))
      hosts.push(new URL(current.url).host.toLowerCase())
  }

  for (const line of config.split('\n')) {
    const entry = LOGIN_LINE.exec(line)

    if (entry === null)
      continue

    if (entry[1] !== undefined) {
      finish()
      current = {}
    }

    if (current !== undefined)
      current[entry[2]!] = (entry[3] ?? '').trim().replace(QUOTES, '')
  }

  finish()

  return [...new Set(hosts)]
}

function yamlTokenHosts(config: string, underHostsKey: boolean, tokenKeys: readonly string[]): string[] {
  const hosts: string[] = []
  let inHosts = !underHostsKey
  let hostsIndent = -1
  let currentHost: string | undefined
  let hostIndent = -1
  let hasToken = false

  const finish = () => {
    if (currentHost !== undefined && hasToken)
      hosts.push(currentHost)
  }

  for (const raw of config.split('\n')) {
    const trimmed = raw.trim()

    if (trimmed === '' || trimmed.startsWith('#'))
      continue

    const indent = raw.length - raw.trimStart().length

    if (underHostsKey && trimmed === 'hosts:') {
      finish()
      inHosts = true
      hostsIndent = indent
      currentHost = undefined
      hasToken = false

      continue
    }

    if (!inHosts)
      continue

    if (underHostsKey && indent <= hostsIndent) {
      finish()
      inHosts = false
      currentHost = undefined
      hasToken = false

      continue
    }

    const header = HOST_HEADER.exec(raw)

    if (header !== null && (currentHost === undefined || indent <= hostIndent)) {
      finish()
      currentHost = (header[2] ?? '').toLowerCase()
      hostIndent = indent
      hasToken = false

      continue
    }

    if (currentHost !== undefined && indent > hostIndent) {
      const kv = KV_LINE.exec(raw)

      if (kv !== null && tokenKeys.includes(kv[1]!.toLowerCase())) {
        const value = (kv[2] ?? '').trim().replace(YAML_TAG, '').replace(QUOTES, '')

        if (value !== '')
          hasToken = true
      }
    }
  }

  finish()

  return [...new Set(hosts)]
}

// Inspects ft's forge auth/config health without requiring tea or gt binaries (ft talks over direct HTTP).
export function checkForge(host: Host, env: Record<string, string | undefined> = process.env): Result {
  const configDir = xdgFolder(env.XDG_CONFIG_HOME, join(host.home, '.config'))
  const forgejoHosts = teaHosts(readTextFile(join(configDir, 'tea', 'config.yml')))
  const githubHosts = yamlTokenHosts(readTextFile(join(configDir, 'gh', 'hosts.yml')), false, ['oauth_token', 'token'])
  const gitlabHosts = yamlTokenHosts(readTextFile(join(configDir, 'glab-cli', 'config.yml')), true, ['token'])

  const hasForgejoEnv = [env.FORGE_TOKEN, env.FORGEJO_TOKEN, env.GITEA_TOKEN].some(value => value !== undefined && value !== '')
  const hasGithubEnv = [env.GITHUB_TOKEN, env.GH_TOKEN].some(value => value !== undefined && value !== '')
  const hasGitlabEnv = [env.GITLAB_TOKEN, env.GL_TOKEN].some(value => value !== undefined && value !== '')

  const forge = forgeOf(host.home)
  const expectedHosts = new Set([...(forge === undefined ? [] : [forge.host.toLowerCase()]), ...extraForgeHosts(host.home).map(each => each.toLowerCase())])

  if (forge !== undefined) {
    const matched = forgejoHosts.find(each => expectedHosts.has(each))

    if (matched !== undefined)
      return { check: 'forge', ok: true, detail: `token configured for ${matched} (direct HTTP)` }

    if (hasForgejoEnv)
      return { check: 'forge', ok: true, detail: `token set via environment for ${forge.host} (direct HTTP)` }

    return {
      check: 'forge',
      ok: true,
      warn: true,
      detail: `no token found for ${forge.host} (set FORGEJO_TOKEN/GITEA_TOKEN or add a login in ~/.config/tea/config.yml)`,
    }
  }

  const configured: string[] = []

  if (forgejoHosts.length > 0 || hasForgejoEnv)
    configured.push(forgejoHosts.length > 0 ? `forgejo (${forgejoHosts.join(', ')})` : 'forgejo (env)')

  if (githubHosts.length > 0 || hasGithubEnv)
    configured.push(githubHosts.length > 0 ? `github (${githubHosts.join(', ')})` : 'github (env)')

  if (gitlabHosts.length > 0 || hasGitlabEnv)
    configured.push(gitlabHosts.length > 0 ? `gitlab (${gitlabHosts.join(', ')})` : 'gitlab (env)')

  if (configured.length === 0) {
    return {
      check: 'forge',
      ok: true,
      detail: 'no forge token configured (public repos work; set FORGEJO_TOKEN/GITHUB_TOKEN/GITLAB_TOKEN or configure tea/gh/glab for private repos)',
    }
  }

  return { check: 'forge', ok: true, detail: `direct HTTP auth: ${configured.join(', ')}` }
}

const DL = '@kaynooo/cli-dl'

interface DlEntry { name: string, state: 'current' | 'changed' | 'unreachable', error?: string }

// The commands `dl --bin` installed whose source changed since, as the installed dl's `outdated` tells; a source it cannot reach is said, not failed, as the network is no fault of the install.
export async function checkDlBins(host: Host): Promise<Result> {
  const bin = ownBin(host, DL, 'dl')

  if (bin === undefined)
    return { check: 'dl-bins', ok: true, detail: 'dl is not installed' }

  const ran = await host.run(['bun', bin, 'outdated', '--bins', '--json'])
  const entries = readJsonText<DlEntry[]>(ran.stdout)

  if (!Array.isArray(entries))
    return { check: 'dl-bins', ok: true, detail: `the installed dl cannot tell: ${firstLine(ran.stderr) || `exit ${ran.code}`}` }

  const changed = entries.filter(entry => entry.state === 'changed').map(entry => entry.name)
  const unreachable = entries.filter(entry => entry.state === 'unreachable').map(entry => entry.name)
  const asked = unreachable.length > 0 ? `, the source of ${unreachable.join(', ')} did not answer` : ''

  if (changed.length > 0)
    return { check: 'dl-bins', ok: false, detail: `${changed.join(', ')} changed at the source${asked}`, fix: `dl update ${changed.join(' ')}`, fixAction: { kind: 'run', argv: ['dl', 'update', ...changed] } }

  return { check: 'dl-bins', ok: true, detail: entries.length === 0 ? 'dl installed no command' : `${entries.length - unreachable.length} commands dl installed are current${asked}` }
}
