import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Exit, fail } from '@kaynooo/cli-kit'

export const PUBLIC_REGISTRY = 'https://registry.npmjs.org'
const DOWNLOADS_API = 'https://api.npmjs.org/downloads/point/last-week'
const TRAILING_SLASHES = /\/+$/
const REQUEST_TIMEOUT = 10_000
const PACKUMENT_CACHE_TTL_MS = 15 * 60_000
// The npm name grammar: an optional scope, then url-safe characters, no leading dot or underscore.
const PACKAGE_NAME = /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/

export interface Registry {
  url: string
  token?: string | undefined
  // The .npmrc key the token was read from, when it came from one.
  tokenKey?: string | undefined
  // Where a token kept off plain http was found: `the .npmrc key <key>` or `bunfig.toml`.
  withheldFrom?: string | undefined
  // The .npmrc token key matching this registry whose value reads an unset environment variable.
  unsetVariable?: { key: string, name: string } | undefined
}

export interface Version {
  version: string
  scripts?: Record<string, string>
  deprecated?: string
  license?: string | { type?: string }
  // trustedPublisher is set when CI published through npm trusted publishing (OIDC), named `GitHub Actions` or the like.
  _npmUser?: { name?: string, trustedPublisher?: unknown }
  dist?: { attestations?: unknown }
}

export interface Packument {
  'name': string
  'description'?: string
  'dist-tags'?: Record<string, string>
  'time'?: Record<string, string>
  'versions'?: Record<string, Version>
  'license'?: string | { type?: string }
  'repository'?: string | { url?: string }
  'homepage'?: string
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

export function isPublic(registry: Registry): boolean {
  return registry.url.replace(TRAILING_SLASHES, '') === PUBLIC_REGISTRY
}

// What a lookup that could not be made ends on: exit 2, which is "could not check" and never the 1 of "this package is blocked".
export function unreachable(message: string): never {
  return fail(`could not check: ${message}`, 2)
}

// A registry that refused the credentials sent: waiting longer cannot change the answer, so a poll does not retry it.
export class RegistryRefused extends Exit {
  constructor(message: string) {
    super(message, 2)
  }
}

// What became of the token: refused, kept off plain http, read from an unset variable or found nowhere.
function tokenFate(registry: Registry, host: string, pathname: string): string {
  if (registry.withheldFrom !== undefined)
    return `the token from ${registry.withheldFrom} was not sent over plain http`

  if (registry.unsetVariable !== undefined)
    return `no token was sent: the .npmrc key ${registry.unsetVariable.key} reads $${registry.unsetVariable.name}, which is not set`

  if (registry.token === undefined)
    return `no token was sent, none found under the .npmrc key //${host}${pathname.endsWith('/') ? pathname : `${pathname}/`}:_authToken`

  return `it refused the token read from ${registry.tokenKey === undefined ? 'bunfig.toml' : `the .npmrc key ${registry.tokenKey}`}`
}

function refusal(registry: Registry, status: number, name: string): string {
  const { host, pathname } = new URL(registry.url)

  return `${host} answered ${status} for ${name}, ${tokenFate(registry, host, pathname)}`
}

// The request options every registry call carries, a deadline included.
export function requestInit(token?: string): RequestInit {
  return { headers: { accept: 'application/json', ...token === undefined ? {} : { authorization: `Bearer ${token}` } }, signal: AbortSignal.timeout(REQUEST_TIMEOUT) }
}

async function get(fetcher: Fetcher, url: string, token?: string): Promise<Response> {
  try {
    return await fetcher(url, requestInit(token))
  }
  catch (error) {
    return unreachable(`cannot reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function isValidName(name: string): boolean {
  return PACKAGE_NAME.test(name) && name.length <= 214
}

function packumentCacheDir(): string {
  const base = process.env.XDG_CACHE_HOME

  return join(base !== undefined && base !== '' ? base : join(homedir(), '.cache'), 'kaynooo-cli', 'pkg', 'packuments')
}

function cacheFileFor(registryUrl: string, name: string): string {
  const hash = createHash('sha256').update(`${registryUrl}|${name}`).digest('hex').slice(0, 24)

  return join(packumentCacheDir(), `${hash}.json`)
}

async function readCachedPackument(registryUrl: string, name: string): Promise<Packument | undefined> {
  try {
    const file = Bun.file(cacheFileFor(registryUrl, name))

    if (!await file.exists())
      return undefined

    const entry = await file.json() as { savedAt?: number, packument?: Packument }

    if (typeof entry.savedAt !== 'number' || Date.now() - entry.savedAt > PACKUMENT_CACHE_TTL_MS)
      return undefined

    return entry.packument?.name === name ? entry.packument : undefined
  }
  catch {
    return undefined
  }
}

async function writeCachedPackument(registryUrl: string, name: string, packument: Packument): Promise<void> {
  try {
    const path = cacheFileFor(registryUrl, name)

    mkdirSync(packumentCacheDir(), { recursive: true })
    await Bun.write(path, JSON.stringify({ savedAt: Date.now(), packument }))
  }
  catch {
    // Cache writes are best-effort.
  }
}

// The full metadata document, which carries the publish times and licence that the abbreviated one leaves out; undefined when the registry has no such package. A cached one that `serves` refuses, lacking a version released since, is asked for again.
export async function fetchPackument(name: string, registry: Registry, fetcher: Fetcher = fetch, serves: (packument: Packument) => boolean = () => true): Promise<Packument | undefined> {
  if (!isValidName(name))
    fail(`${name} is not a valid npm package name`)

  const useCache = fetcher === fetch && process.env.PKG_NO_CACHE !== '1' && registry.token === undefined

  if (useCache) {
    const cached = await readCachedPackument(registry.url, name)

    if (cached !== undefined && serves(cached))
      return cached
  }

  const response = await get(fetcher, `${registry.url.replace(TRAILING_SLASHES, '')}/${encodeURIComponent(name).replace('%40', '@').replace('%2F', '%2f')}`, registry.token)

  if (response.status === 404)
    return undefined

  if (response.status === 401 || response.status === 403)
    throw new RegistryRefused(`could not check: ${refusal(registry, response.status, name)}`)

  if (!response.ok)
    unreachable(`${new URL(registry.url).host} answered ${response.status} for ${name}`)

  let packument

  try {
    packument = await response.json() as Packument
  }
  catch {
    return unreachable(`${new URL(registry.url).host} answered ${name} with something that is not JSON`)
  }

  if (packument?.name !== name)
    unreachable(`${new URL(registry.url).host} answered ${name} with the metadata of ${String(packument?.name)}`)

  if (useCache)
    await writeCachedPackument(registry.url, name, packument)

  return packument
}

// Weekly downloads from the public downloads API, undefined for a name it does not know or an answer it cannot read.
export async function fetchDownloads(name: string, fetcher: Fetcher = fetch): Promise<number | undefined> {
  const response = await get(fetcher, `${DOWNLOADS_API}/${encodeURIComponent(name)}`)

  if (!response.ok)
    return undefined

  try {
    return (await response.json() as { downloads?: number }).downloads
  }
  catch {
    return undefined
  }
}
