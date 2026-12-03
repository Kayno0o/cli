import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fail } from '@kaynooo/cli-kit'
import { parseSpec } from './analyze'

export type LockfileKind = 'bun.lock' | 'package-lock.json' | 'pnpm-lock.yaml' | 'yarn.lock' | 'composer.lock' | 'Cargo.lock' | 'uv.lock'

export const WHY_LOCKFILES: readonly LockfileKind[] = ['bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.lock', 'Cargo.lock', 'uv.lock']

export interface LockNode {
  id: string
  name: string
  version: string
  aliases?: string[] | undefined
  deps: string[]
}

export interface LockRoot {
  label: string
  deps: string[]
}

export interface LockGraph {
  lockfile: LockfileKind
  ecosystem: 'npm' | 'Packagist' | 'crates.io' | 'PyPI'
  roots: LockRoot[]
  nodes: Map<string, LockNode>
}

export interface WhyChain {
  root: string
  direct: boolean
  steps: { name: string, version: string }[]
}

export interface WhyResult {
  package: string
  requestedVersion?: string | undefined
  lockfile: LockfileKind
  found: boolean
  versions: string[]
  direct: boolean
  chains: WhyChain[]
  truncated: boolean
}

const DEPENDENCY_KINDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const
const RUNTIME_KINDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const
const VERSION_SEPARATOR = /(?<=.)@/
const NPM_ALIAS = 'npm:'
const NPM_PREFIX = /^npm:/
const LEADING_V = /^v/
const PEER_SUFFIX = /\([^)]*\)$/
const PYTHON_SEP = /[-_.]+/g
const QUOTES = /^["']|["']$/g
const CARGO_SECTION_SPLIT = /^\[/m
const CARGO_DEP_SECTION = /^(?:dev-|build-)?dependencies\]/i
const CARGO_DEP = /^([a-z0-9_-]+)\s*=/gm
const PYPROJECT_DEP = /"([\w.-]+)(?:\[[^\]]*\])?(?:[<>=!~;\s]|$)/g
const MAX_ENUMERATED_CHAINS = 200
const MAX_NODE_VISITS = 25

function readJsonSafe(path: string): Record<string, unknown> {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

function projectName(dir: string, manifestFile = 'package.json'): string {
  const manifest = readJsonSafe(join(dir, manifestFile))

  return typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : basename(dir) || 'app'
}

function normalizePythonName(name: string): string {
  return name.toLowerCase().replace(PYTHON_SEP, '-')
}

function parentBunKey(key: string): string | undefined {
  const parts = key.split('/')
  const drop = parts.length > 1 && parts.at(-2)?.startsWith('@') ? 2 : 1

  return parts.length > drop ? parts.slice(0, -drop).join('/') : undefined
}

function splitBunResolution(resolution: string): { name: string, version: string, alias?: string | undefined } | undefined {
  const at = resolution.search(VERSION_SEPARATOR)

  if (at === -1)
    return undefined

  const head = resolution.slice(0, at)
  const target = resolution.slice(at + 1)

  if (target.startsWith(NPM_ALIAS)) {
    const inner = splitBunResolution(target.slice(NPM_ALIAS.length))

    return inner === undefined ? undefined : { name: inner.name, version: inner.version, alias: head === inner.name ? undefined : head }
  }

  return { name: head, version: target }
}

interface BunLockEntry {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function resolveBunKey(depName: string, scope: string | undefined, packages: Record<string, unknown[]>): string | undefined {
  let current = scope
  let key = current === undefined ? depName : `${current}/${depName}`

  while (!(key in packages) && current !== undefined) {
    current = parentBunKey(current)
    key = current === undefined ? depName : `${current}/${depName}`
  }

  return key in packages ? key : undefined
}

function depNamesOf(entry: BunLockEntry | undefined, kinds: readonly (keyof BunLockEntry)[]): string[] {
  if (entry === undefined)
    return []

  const names = new Set<string>()

  for (const kind of kinds) {
    const section = entry[kind]

    if (typeof section === 'object' && section !== null) {
      for (const name of Object.keys(section))
        names.add(name)
    }
  }

  return [...names]
}

export function parseBunLockGraph(text: string, dir: string): LockGraph {
  let lock: { workspaces?: Record<string, BunLockEntry>, packages?: Record<string, unknown[]> } | null

  try {
    lock = Bun.JSONC.parse(text) as typeof lock
  }
  catch (error) {
    fail(`bun.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const packages = lock?.packages ?? {}
  const nodes = new Map<string, LockNode>()

  for (const [key, entry] of Object.entries(packages)) {
    const resolution = entry[0]

    if (typeof resolution !== 'string')
      continue

    const parsed = splitBunResolution(resolution)

    if (parsed === undefined)
      continue

    const info = (entry[2] ?? {}) as BunLockEntry
    const deps = depNamesOf(info, RUNTIME_KINDS).map(dep => resolveBunKey(dep, key, packages)).filter((id): id is string => id !== undefined)
    const aliases = parsed.alias === undefined ? undefined : [parsed.alias]

    nodes.set(key, { id: key, name: parsed.name, version: parsed.version, ...aliases === undefined ? {} : { aliases }, deps: [...new Set(deps)] })
  }

  const roots: LockRoot[] = []
  const workspaces = lock?.workspaces ?? {}

  for (const [wsPath, ws] of Object.entries(workspaces)) {
    const fallbackLabel = wsPath === '' ? projectName(dir) : wsPath
    const label = typeof ws.name === 'string' && ws.name !== '' ? ws.name : fallbackLabel
    const scope = typeof ws.name === 'string' && ws.name !== '' ? ws.name : undefined
    const deps = depNamesOf(ws, DEPENDENCY_KINDS).map(dep => resolveBunKey(dep, scope, packages) ?? resolveBunKey(dep, undefined, packages)).filter((id): id is string => id !== undefined)

    roots.push({ label, deps: [...new Set(deps)] })
  }

  if (roots.length === 0) {
    const manifest = readJsonSafe(join(dir, 'package.json')) as BunLockEntry
    const deps = depNamesOf(manifest, DEPENDENCY_KINDS).map(dep => resolveBunKey(dep, undefined, packages)).filter((id): id is string => id !== undefined)

    roots.push({ label: projectName(dir), deps: [...new Set(deps)] })
  }

  return { lockfile: 'bun.lock', ecosystem: 'npm', roots, nodes }
}

interface PackageLockV2Entry {
  name?: string
  version?: string
  link?: boolean
  resolved?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

interface PackageLockV1Entry {
  version?: string
  requires?: Record<string, string>
  dependencies?: Record<string, PackageLockV1Entry>
}

function resolvePackageLockKey(depName: string, fromKey: string, packages: Record<string, PackageLockV2Entry>): string | undefined {
  let prefix = fromKey

  while (true) {
    const candidate = prefix === '' ? `node_modules/${depName}` : `${prefix}/node_modules/${depName}`

    if (candidate in packages) {
      const entry = packages[candidate]

      return entry?.link === true && typeof entry.resolved === 'string' ? entry.resolved : candidate
    }

    if (prefix === '')
      return undefined

    const marker = prefix.lastIndexOf('/node_modules/')

    if (marker !== -1) {
      prefix = prefix.slice(0, marker)
    }
    else if (prefix.startsWith('node_modules/')) {
      prefix = ''
    }
    else {
      const slash = prefix.lastIndexOf('/')

      prefix = slash === -1 ? '' : prefix.slice(0, slash)
    }
  }
}

export function parsePackageLockGraph(text: string, dir: string): LockGraph {
  let lock: { name?: string, packages?: Record<string, PackageLockV2Entry>, dependencies?: Record<string, PackageLockV1Entry> }

  try {
    lock = JSON.parse(text) as typeof lock
  }
  catch (error) {
    fail(`package-lock.json cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const nodes = new Map<string, LockNode>()
  const roots: LockRoot[] = []

  if (lock.packages !== undefined) {
    const packages = lock.packages

    for (const [key, entry] of Object.entries(packages)) {
      if (key === '' || !key.includes('node_modules/'))
        continue

      if (entry.link === true)
        continue

      const marker = key.lastIndexOf('node_modules/')
      const keyName = key.slice(marker + 'node_modules/'.length)

      if (keyName === '')
        continue

      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : keyName
      const aliases = name === keyName ? undefined : [keyName]
      const deps = depNamesOf(entry, RUNTIME_KINDS).map(dep => resolvePackageLockKey(dep, key, packages)).filter((id): id is string => id !== undefined)

      nodes.set(key, { id: key, name, version: entry.version ?? '', ...aliases === undefined ? {} : { aliases }, deps: [...new Set(deps)] })
    }

    for (const [key, entry] of Object.entries(packages)) {
      if (key.includes('node_modules/'))
        continue

      const fallbackLabel = key === '' ? (lock.name ?? projectName(dir)) : key
      const label = typeof entry.name === 'string' && entry.name !== '' ? entry.name : fallbackLabel
      const deps = depNamesOf(entry, DEPENDENCY_KINDS).map(dep => resolvePackageLockKey(dep, key, packages)).filter((id): id is string => id !== undefined)

      roots.push({ label, deps: [...new Set(deps)] })
    }
  }
  else if (lock.dependencies !== undefined) {
    const rawEntries = new Map<string, PackageLockV1Entry>()

    const register = (entries: Record<string, PackageLockV1Entry>, prefix: string) => {
      for (const [name, entry] of Object.entries(entries)) {
        const id = prefix === '' ? name : `${prefix}/${name}`

        rawEntries.set(id, entry)
        nodes.set(id, { id, name, version: entry.version ?? '', deps: [] })

        if (entry.dependencies !== undefined)
          register(entry.dependencies, id)
      }
    }

    register(lock.dependencies, '')

    const resolveV1 = (depName: string, scope: string | undefined): string | undefined => {
      let current = scope

      while (true) {
        const candidate = current === undefined ? depName : `${current}/${depName}`

        if (nodes.has(candidate))
          return candidate

        if (current === undefined)
          return undefined

        current = parentBunKey(current)
      }
    }

    for (const [id, entry] of rawEntries) {
      const node = nodes.get(id)!
      const required = new Set([...Object.keys(entry.requires ?? {}), ...Object.keys(entry.dependencies ?? {})])

      node.deps = [...required].map(dep => resolveV1(dep, id)).filter((target): target is string => target !== undefined)
    }

    const manifest = readJsonSafe(join(dir, 'package.json')) as BunLockEntry
    const direct = depNamesOf(manifest, DEPENDENCY_KINDS)
    const rootDeps = (direct.length > 0 ? direct : Object.keys(lock.dependencies)).map(dep => resolveV1(dep, undefined)).filter((target): target is string => target !== undefined)

    roots.push({ label: lock.name ?? projectName(dir), deps: [...new Set(rootDeps)] })
  }

  return { lockfile: 'package-lock.json', ecosystem: 'npm', roots, nodes }
}

function parsePnpmPackageKey(rawKey: string): { name: string, version: string } | undefined {
  const clean = rawKey.startsWith('/') ? rawKey.slice(1) : rawKey
  const stripped = clean.replace(PEER_SUFFIX, '')
  const at = stripped.search(VERSION_SEPARATOR)

  if (at !== -1)
    return { name: stripped.slice(0, at), version: stripped.slice(at + 1) }

  // pnpm v5 format: `@scope/pkg/1.2.3` or `pkg/1.2.3`
  const parts = stripped.split('/')

  if (parts.length >= 2) {
    const version = parts.at(-1)!
    const name = parts.slice(0, -1).join('/')

    return { name, version }
  }

  return undefined
}

interface PnpmEntry {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

interface PnpmImporter {
  dependencies?: Record<string, string | { specifier?: string, version?: string }> | undefined
  devDependencies?: Record<string, string | { specifier?: string, version?: string }> | undefined
  optionalDependencies?: Record<string, string | { specifier?: string, version?: string }> | undefined
  peerDependencies?: Record<string, string | { specifier?: string, version?: string }> | undefined
}

export function parsePnpmLockGraph(text: string, dir: string): LockGraph {
  let lock: {
    importers?: Record<string, PnpmImporter>
    dependencies?: PnpmImporter['dependencies']
    devDependencies?: PnpmImporter['devDependencies']
    optionalDependencies?: PnpmImporter['optionalDependencies']
    snapshots?: Record<string, PnpmEntry>
    packages?: Record<string, PnpmEntry>
  } | null

  try {
    lock = Bun.YAML.parse(text) as typeof lock
  }
  catch (error) {
    fail(`pnpm-lock.yaml cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const nodes = new Map<string, LockNode>()
  const byNameVersion = new Map<string, string>()
  const byName = new Map<string, string[]>()
  const rawNodes = new Map<string, PnpmEntry>()

  const addSource = (record: Record<string, PnpmEntry> | undefined) => {
    for (const [key, entry] of Object.entries(record ?? {})) {
      const parsed = parsePnpmPackageKey(key)

      if (parsed === undefined || parsed.version.startsWith('link:') || parsed.version.startsWith('file:'))
        continue

      const id = key.startsWith('/') ? key.slice(1) : key

      rawNodes.set(id, { ...rawNodes.get(id), ...entry })

      if (!nodes.has(id)) {
        nodes.set(id, { id, name: parsed.name, version: parsed.version, deps: [] })
        byNameVersion.set(`${parsed.name}@${parsed.version}`, id)
        byName.set(parsed.name, [...byName.get(parsed.name) ?? [], id])
      }
    }
  }

  // `packages` first, then `snapshots` overrides with v9 dependency edges.
  addSource(lock?.packages)
  addSource(lock?.snapshots)

  const resolvePnpmDep = (depName: string, depVer: string): string | undefined => {
    const clean = depVer.startsWith('/') ? depVer.slice(1) : depVer

    if (clean.startsWith('link:') || clean.startsWith('file:'))
      return undefined

    if (nodes.has(clean))
      return clean

    const exact = `${depName}@${clean}`

    if (nodes.has(exact))
      return exact

    const strippedVer = clean.replace(PEER_SUFFIX, '')
    const parsedDirect = parsePnpmPackageKey(clean)

    if (parsedDirect !== undefined && byNameVersion.has(`${parsedDirect.name}@${parsedDirect.version}`))
      return byNameVersion.get(`${parsedDirect.name}@${parsedDirect.version}`)

    return byNameVersion.get(`${depName}@${strippedVer}`) ?? byName.get(depName)?.[0]
  }

  for (const [id, entry] of rawNodes) {
    const node = nodes.get(id)!
    const deps: string[] = []

    for (const section of [entry.dependencies, entry.optionalDependencies]) {
      for (const [depName, depVer] of Object.entries(section ?? {})) {
        if (typeof depVer !== 'string')
          continue

        const target = resolvePnpmDep(depName, depVer)

        if (target !== undefined)
          deps.push(target)
      }
    }

    node.deps = [...new Set(deps)]
  }

  const roots: LockRoot[] = []
  let importers: Record<string, PnpmImporter> = {}

  if (lock?.importers !== undefined)
    importers = lock.importers
  else if (lock?.dependencies !== undefined || lock?.devDependencies !== undefined || lock?.optionalDependencies !== undefined)
    importers = { '.': { dependencies: lock.dependencies, devDependencies: lock.devDependencies, optionalDependencies: lock.optionalDependencies } }

  for (const [impKey, importer] of Object.entries(importers)) {
    const label = impKey === '.' ? projectName(dir) : impKey
    const deps: string[] = []

    for (const kind of DEPENDENCY_KINDS) {
      const section = importer[kind]

      for (const [depName, spec] of Object.entries(section ?? {})) {
        const version = typeof spec === 'string' ? spec : spec?.version

        if (typeof version !== 'string')
          continue

        const target = resolvePnpmDep(depName, version)

        if (target !== undefined)
          deps.push(target)
      }
    }

    roots.push({ label, deps: [...new Set(deps)] })
  }

  return { lockfile: 'pnpm-lock.yaml', ecosystem: 'npm', roots, nodes }
}

interface YarnParsedEntry {
  descriptors: string[]
  name: string
  version: string
  deps: [name: string, range: string][]
}

function parseYarnDescriptor(raw: string): { name: string, descriptor: string } | undefined {
  const cleaned = raw.trim().replace(QUOTES, '')
  const at = cleaned.search(VERSION_SEPARATOR)

  return at === -1 ? undefined : { name: cleaned.slice(0, at), descriptor: cleaned }
}

function parseYarnBerry(text: string): YarnParsedEntry[] {
  const parsed = Bun.YAML.parse(text) as Record<string, { version?: string | number, dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }> | null
  const entries: YarnParsedEntry[] = []

  for (const [header, body] of Object.entries(parsed ?? {})) {
    if (header === '__metadata' || typeof body !== 'object' || body === null)
      continue

    const descriptors = header.split(',').map(part => parseYarnDescriptor(part)).filter((each): each is { name: string, descriptor: string } => each !== undefined)
    const first = descriptors[0]

    if (first === undefined || body.version === undefined)
      continue

    const deps: [string, string][] = [
      ...Object.entries(body.dependencies ?? {}),
      ...Object.entries(body.optionalDependencies ?? {}),
    ].map(([name, range]) => [name, String(range)])

    entries.push({ descriptors: descriptors.map(d => d.descriptor), name: first.name, version: String(body.version), deps })
  }

  return entries
}

function parseYarnClassic(text: string): YarnParsedEntry[] {
  const entries: YarnParsedEntry[] = []
  const lines = text.split('\n')
  let index = 0

  while (index < lines.length) {
    const line = lines[index]!

    if (line.trim() === '' || line.startsWith('#') || line.startsWith(' ')) {
      index++

      continue
    }

    // Collect header lines ending with `:`
    let header = line.trim()

    while (!header.endsWith(':') && index + 1 < lines.length) {
      index++
      header += ` ${lines[index]!.trim()}`
    }

    header = header.slice(0, -1)
    index++

    let version: string | undefined
    const deps: [string, string][] = []
    let section: 'none' | 'deps' = 'none'

    while (index < lines.length && (lines[index]!.startsWith(' ') || lines[index]!.trim() === '')) {
      const current = lines[index]!
      const trimmed = current.trim()

      index++

      if (trimmed === '') {
        section = 'none'

        continue
      }

      if (current.startsWith('  ') && !current.startsWith('    ')) {
        if (trimmed === 'dependencies:' || trimmed === 'optionalDependencies:') {
          section = 'deps'
        }
        else {
          section = 'none'

          if (trimmed.startsWith('version '))
            version = trimmed.slice('version '.length).trim().replace(QUOTES, '')
        }
      }
      else if (section === 'deps' && current.startsWith('    ')) {
        const space = trimmed.indexOf(' ')

        if (space !== -1) {
          const depName = trimmed.slice(0, space).replace(QUOTES, '')
          const depRange = trimmed.slice(space + 1).trim().replace(QUOTES, '')

          deps.push([depName, depRange])
        }
      }
    }

    const descriptors = header.split(',').map(part => parseYarnDescriptor(part)).filter((each): each is { name: string, descriptor: string } => each !== undefined)
    const first = descriptors[0]

    if (first !== undefined && version !== undefined)
      entries.push({ descriptors: descriptors.map(d => d.descriptor), name: first.name, version, deps })
  }

  return entries
}

function workspacePackageJsons(dir: string): { label: string, manifest: BunLockEntry }[] {
  const rootManifest = readJsonSafe(join(dir, 'package.json'))
  const results: { label: string, manifest: BunLockEntry }[] = [{ label: projectName(dir), manifest: rootManifest }]
  const raw = rootManifest.workspaces
  let patterns: unknown[] = []

  if (Array.isArray(raw))
    patterns = raw
  else if (typeof raw === 'object' && raw !== null && Array.isArray((raw as { packages?: unknown }).packages))
    patterns = (raw as { packages: unknown[] }).packages

  for (const pattern of patterns) {
    if (typeof pattern !== 'string')
      continue

    const dirs: string[] = []

    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2)

      try {
        for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
          if (entry.isDirectory())
            dirs.push(join(base, entry.name))
        }
      }
      catch {}
    }
    else {
      dirs.push(pattern)
    }

    for (const sub of dirs) {
      const manifest = readJsonSafe(join(dir, sub, 'package.json')) as BunLockEntry

      if (Object.keys(manifest).length > 0)
        results.push({ label: typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : sub, manifest })
    }
  }

  return results
}

export function parseYarnLockGraph(text: string, dir: string): LockGraph {
  let entries: YarnParsedEntry[]

  try {
    entries = text.includes('__metadata:') ? parseYarnBerry(text) : parseYarnClassic(text)
  }
  catch (error) {
    fail(`yarn.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const nodes = new Map<string, LockNode>()
  const byDescriptor = new Map<string, string>()
  const byName = new Map<string, string[]>()

  for (const entry of entries) {
    const id = `${entry.name}@${entry.version}`

    if (!nodes.has(id)) {
      nodes.set(id, { id, name: entry.name, version: entry.version, deps: [] })
      byName.set(entry.name, [...byName.get(entry.name) ?? [], id])
    }

    for (const descriptor of entry.descriptors) {
      byDescriptor.set(descriptor, id)
      const normalized = descriptor.replace('@npm:', '@')

      if (normalized !== descriptor)
        byDescriptor.set(normalized, id)
    }
  }

  const resolveYarnDep = (depName: string, range: string): string | undefined =>
    byDescriptor.get(`${depName}@${range}`)
    ?? byDescriptor.get(`${depName}@npm:${range}`)
    ?? byDescriptor.get(`${depName}@${range.replace(NPM_PREFIX, '')}`)
    ?? byName.get(depName)?.[0]

  for (const entry of entries) {
    const id = `${entry.name}@${entry.version}`
    const node = nodes.get(id)!
    const deps = entry.deps.map(([depName, range]) => resolveYarnDep(depName, range)).filter((target): target is string => target !== undefined)

    node.deps = [...new Set([...node.deps, ...deps])]
  }

  const roots: LockRoot[] = []

  for (const { label, manifest } of workspacePackageJsons(dir)) {
    const deps: string[] = []

    for (const kind of DEPENDENCY_KINDS) {
      const section = manifest[kind]

      for (const [depName, range] of Object.entries(section ?? {})) {
        if (typeof range !== 'string')
          continue

        const target = resolveYarnDep(depName, range)

        if (target !== undefined)
          deps.push(target)
      }
    }

    if (deps.length > 0 || roots.length === 0)
      roots.push({ label, deps: [...new Set(deps)] })
  }

  return { lockfile: 'yarn.lock', ecosystem: 'npm', roots, nodes }
}

interface ComposerPackage {
  name: string
  version: string
  require?: Record<string, string>
}

export function parseComposerLockGraph(text: string, dir: string): LockGraph {
  let lock: { 'packages'?: ComposerPackage[], 'packages-dev'?: ComposerPackage[] }

  try {
    lock = JSON.parse(text) as typeof lock
  }
  catch (error) {
    fail(`composer.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const all = [...lock.packages ?? [], ...lock['packages-dev'] ?? []]
  const nodes = new Map<string, LockNode>()

  for (const pkg of all)
    nodes.set(pkg.name, { id: pkg.name, name: pkg.name, version: pkg.version.replace(LEADING_V, ''), deps: [] })

  for (const pkg of all) {
    const node = nodes.get(pkg.name)!

    node.deps = Object.keys(pkg.require ?? {}).filter(dep => nodes.has(dep))
  }

  const manifest = readJsonSafe(join(dir, 'composer.json')) as { 'name'?: string, 'require'?: Record<string, string>, 'require-dev'?: Record<string, string> }
  const direct = [...Object.keys(manifest.require ?? {}), ...Object.keys(manifest['require-dev'] ?? {})].filter(dep => nodes.has(dep))
  const label = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : projectName(dir, 'composer.json')

  return { lockfile: 'composer.lock', ecosystem: 'Packagist', roots: [{ label, deps: [...new Set(direct)] }], nodes }
}

interface CargoPackage {
  name?: string
  version?: string
  source?: string
  dependencies?: string[]
}

function cargoManifestDeps(dir: string): string[] {
  const path = join(dir, 'Cargo.toml')

  if (!existsSync(path))
    return []

  const names = new Set<string>()
  const text = readFileSync(path, 'utf8')

  for (const sec of text.split(CARGO_SECTION_SPLIT)) {
    if (CARGO_DEP_SECTION.test(sec)) {
      for (const match of sec.matchAll(CARGO_DEP)) {
        if (match[1] !== undefined)
          names.add(match[1])
      }
    }
  }

  return [...names]
}

export function parseCargoLockGraph(text: string, dir: string): LockGraph {
  let lock: { package?: CargoPackage[] }

  try {
    lock = Bun.TOML.parse(text)
  }
  catch (error) {
    fail(`Cargo.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const packages = lock.package ?? []
  const nodes = new Map<string, LockNode>()
  const byName = new Map<string, string[]>()

  for (const pkg of packages) {
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string')
      continue

    const id = `${pkg.name}@${pkg.version}`

    nodes.set(id, { id, name: pkg.name, version: pkg.version, deps: [] })
    byName.set(pkg.name, [...byName.get(pkg.name) ?? [], id])
  }

  const resolveCargoDep = (spec: string): string | undefined => {
    const parts = spec.trim().split(' ')
    const depName = parts[0]

    if (depName === undefined)
      return undefined

    const depVer = parts[1]

    return depVer !== undefined && nodes.has(`${depName}@${depVer}`) ? `${depName}@${depVer}` : byName.get(depName)?.[0]
  }

  const roots: LockRoot[] = []

  for (const pkg of packages) {
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string')
      continue

    const id = `${pkg.name}@${pkg.version}`
    const deps = [...new Set((pkg.dependencies ?? []).map(resolveCargoDep).filter((target): target is string => target !== undefined))]

    nodes.get(id)!.deps = deps

    if (pkg.source === undefined)
      roots.push({ label: pkg.name, deps })
  }

  if (roots.length === 0) {
    const direct = cargoManifestDeps(dir).map(dep => byName.get(dep)?.[0]).filter((target): target is string => target !== undefined)

    roots.push({ label: basename(dir) || 'crate', deps: [...new Set(direct)] })
  }

  return { lockfile: 'Cargo.lock', ecosystem: 'crates.io', roots, nodes }
}

interface UvDep {
  name?: string
  version?: string
}

interface UvPackage {
  'name'?: string
  'version'?: string
  'source'?: { virtual?: string, editable?: string, registry?: string }
  'dependencies'?: UvDep[]
  'dev-dependencies'?: Record<string, UvDep[]>
  'optional-dependencies'?: Record<string, UvDep[]>
}

function pyprojectDeps(dir: string): string[] {
  const path = join(dir, 'pyproject.toml')

  if (!existsSync(path))
    return []

  const names = new Set<string>()
  const text = readFileSync(path, 'utf8')

  for (const match of text.matchAll(PYPROJECT_DEP)) {
    if (match[1] !== undefined)
      names.add(normalizePythonName(match[1]))
  }

  return [...names]
}

export function parseUvLockGraph(text: string, dir: string): LockGraph {
  let lock: { package?: UvPackage[] }

  try {
    lock = Bun.TOML.parse(text)
  }
  catch (error) {
    fail(`uv.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const packages = lock.package ?? []
  const nodes = new Map<string, LockNode>()
  const byNormName = new Map<string, string[]>()

  for (const pkg of packages) {
    if (typeof pkg.name !== 'string')
      continue

    const version = pkg.version ?? ''
    const norm = normalizePythonName(pkg.name)
    const id = `${norm}@${version}`

    nodes.set(id, { id, name: pkg.name, version, deps: [] })
    byNormName.set(norm, [...byNormName.get(norm) ?? [], id])
  }

  const resolveUvDep = (dep: UvDep): string | undefined => {
    if (typeof dep.name !== 'string')
      return undefined

    const norm = normalizePythonName(dep.name)

    if (dep.version !== undefined && nodes.has(`${norm}@${dep.version}`))
      return `${norm}@${dep.version}`

    return byNormName.get(norm)?.[0]
  }

  const roots: LockRoot[] = []

  for (const pkg of packages) {
    if (typeof pkg.name !== 'string')
      continue

    const norm = normalizePythonName(pkg.name)
    const id = `${norm}@${pkg.version ?? ''}`
    const allDeps: UvDep[] = [
      ...pkg.dependencies ?? [],
      ...Object.values(pkg['dev-dependencies'] ?? {}).flat(),
      ...Object.values(pkg['optional-dependencies'] ?? {}).flat(),
    ]
    const deps = [...new Set(allDeps.map(resolveUvDep).filter((target): target is string => target !== undefined))]

    nodes.get(id)!.deps = deps

    if (pkg.source?.virtual !== undefined || pkg.source?.editable !== undefined || pkg.source?.registry === undefined)
      roots.push({ label: pkg.name, deps })
  }

  if (roots.length === 0) {
    const direct = pyprojectDeps(dir).map(dep => byNormName.get(dep)?.[0]).filter((target): target is string => target !== undefined)

    roots.push({ label: basename(dir) || 'project', deps: [...new Set(direct)] })
  }

  return { lockfile: 'uv.lock', ecosystem: 'PyPI', roots, nodes }
}

export function detectWhyLockfile(dir: string): LockfileKind | undefined {
  return WHY_LOCKFILES.find(file => existsSync(join(dir, file)))
}

export function parseLockGraph(lockfile: LockfileKind, text: string, dir: string): LockGraph {
  switch (lockfile) {
    case 'bun.lock':
      return parseBunLockGraph(text, dir)
    case 'package-lock.json':
      return parsePackageLockGraph(text, dir)
    case 'pnpm-lock.yaml':
      return parsePnpmLockGraph(text, dir)
    case 'yarn.lock':
      return parseYarnLockGraph(text, dir)
    case 'composer.lock':
      return parseComposerLockGraph(text, dir)
    case 'Cargo.lock':
      return parseCargoLockGraph(text, dir)
    case 'uv.lock':
      return parseUvLockGraph(text, dir)
  }
}

function matchesTarget(node: LockNode, targetName: string, requestedVersion: string | undefined, isPython: boolean): boolean {
  const nameMatches = isPython
    ? normalizePythonName(node.name) === normalizePythonName(targetName)
    : node.name === targetName || (node.aliases?.includes(targetName) ?? false)

  if (!nameMatches)
    return false

  return requestedVersion === undefined || node.version === requestedVersion
}

// Nodes that can reach at least one target node, computed by reverse BFS to prune dead branches before enumerating chains.
function nodesReachingTargets(graph: LockGraph, targetIds: ReadonlySet<string>): Set<string> {
  const reverse = new Map<string, string[]>()

  for (const [id, node] of graph.nodes) {
    for (const dep of node.deps)
      reverse.set(dep, [...reverse.get(dep) ?? [], id])
  }

  const canReach = new Set<string>(targetIds)
  const queue = [...targetIds]

  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    for (const parent of reverse.get(current) ?? []) {
      if (!canReach.has(parent)) {
        canReach.add(parent)
        queue.push(parent)
      }
    }
  }

  return canReach
}

export function traceWhy(graph: LockGraph, query: string, maxChains = MAX_ENUMERATED_CHAINS): WhyResult {
  const spec = parseSpec(query)
  const isPython = graph.ecosystem === 'PyPI'
  const targets = [...graph.nodes.values()].filter(node => matchesTarget(node, spec.name, spec.request, isPython))
  const versions = [...new Set(targets.map(node => node.version).filter(v => v !== ''))].toSorted((a, b) => {
    try {
      return Bun.semver.order(a, b)
    }
    catch {
      return a.localeCompare(b)
    }
  })

  if (targets.length === 0) {
    return {
      package: spec.name,
      ...spec.request === undefined ? {} : { requestedVersion: spec.request },
      lockfile: graph.lockfile,
      found: false,
      versions: [],
      direct: false,
      chains: [],
      truncated: false,
    }
  }

  const targetIds = new Set(targets.map(node => node.id))
  const canReach = nodesReachingTargets(graph, targetIds)
  const chains: WhyChain[] = []
  const seenChains = new Set<string>()
  const visits = new Map<string, number>()
  let truncated = false

  // BFS from all roots simultaneously so shortest (direct) chains come first.
  const queue: { root: string, path: string[] }[] = []

  for (const root of graph.roots) {
    for (const dep of root.deps) {
      if (canReach.has(dep))
        queue.push({ root: root.label, path: [dep] })
    }
  }

  let head = 0

  while (head < queue.length) {
    const item = queue[head++]!
    const currentId = item.path.at(-1)!

    if (targetIds.has(currentId)) {
      const steps = item.path.map((id) => {
        const node = graph.nodes.get(id)!

        return { name: node.name, version: node.version }
      })
      const sig = `${item.root}|${steps.map(step => `${step.name}@${step.version}`).join('->')}`

      if (!seenChains.has(sig)) {
        if (chains.length >= maxChains) {
          truncated = true

          break
        }

        seenChains.add(sig)
        chains.push({ root: item.root, direct: steps.length === 1, steps })
      }

      continue
    }

    const count = (visits.get(currentId) ?? 0) + 1

    if (count > MAX_NODE_VISITS) {
      truncated = true

      continue
    }

    visits.set(currentId, count)

    const node = graph.nodes.get(currentId)

    if (node === undefined)
      continue

    for (const next of node.deps) {
      if (!canReach.has(next) || item.path.includes(next))
        continue

      queue.push({ root: item.root, path: [...item.path, next] })
    }
  }

  return {
    package: spec.name,
    ...spec.request === undefined ? {} : { requestedVersion: spec.request },
    lockfile: graph.lockfile,
    found: true,
    versions,
    direct: chains.some(chain => chain.direct),
    chains,
    truncated,
  }
}
