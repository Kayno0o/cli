import { readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'

const CODE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const JS_EXT = /\.[cm]?[jt]sx?$/

export const LOADER_BY_EXT: Record<string, 'ts' | 'tsx' | 'js' | 'jsx'> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
}

export interface PathMapping {
  pattern: string
  prefix: string
  suffix: string
  hasWildcard: boolean
  targets: string[]
  baseDir: string
}

export interface ResolvedTsConfig {
  baseUrl?: string
  paths: PathMapping[]
}

const EXTRA_CODE_EXTS = new Set(['.php', '.py'])

export function isCodeFile(file: string): boolean {
  const ext = extname(file).toLowerCase()

  return LOADER_BY_EXT[ext] !== undefined || EXTRA_CODE_EXTS.has(ext)
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

// Parses JSONC text (line/block comments and trailing commas) via Bun's native parser.
export function parseJsonc(text: string): unknown {
  return Bun.JSONC.parse(text)
}

function resolveExtendsPath(configDir: string, spec: string): string | undefined {
  const base = resolve(configDir, spec)
  const candidates = [base, `${base}.json`, join(base, 'tsconfig.json')]

  for (const candidate of candidates) {
    if (isFile(candidate))
      return candidate
  }

  return undefined
}

function compareMappings(a: PathMapping, b: PathMapping): number {
  if (a.hasWildcard !== b.hasWildcard)
    return a.hasWildcard ? 1 : -1

  return b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length || a.pattern.localeCompare(b.pattern)
}

function loadTsConfigFile(
  filePath: string,
  fileCache: Map<string, ResolvedTsConfig | null>,
  visiting = new Set<string>(),
): ResolvedTsConfig | null {
  const cached = fileCache.get(filePath)

  if (cached !== undefined)
    return cached

  if (visiting.has(filePath))
    return null

  visiting.add(filePath)

  try {
    const raw = parseJsonc(readFileSync(filePath, 'utf8'))

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      fileCache.set(filePath, null)

      return null
    }

    const record = raw as Record<string, unknown>
    const configDir = dirname(filePath)
    let baseUrl: string | undefined
    const pathsByPattern = new Map<string, PathMapping>()

    const rawExtends = record.extends
    let extendsList: string[] = []

    if (typeof rawExtends === 'string')
      extendsList = [rawExtends]
    else if (Array.isArray(rawExtends))
      extendsList = rawExtends.filter((item): item is string => typeof item === 'string')

    for (const ext of extendsList) {
      const parentPath = resolveExtendsPath(configDir, ext)

      if (parentPath === undefined)
        continue

      const parent = loadTsConfigFile(parentPath, fileCache, visiting)

      if (parent === null)
        continue

      if (parent.baseUrl !== undefined)
        baseUrl = parent.baseUrl

      for (const mapping of parent.paths)
        pathsByPattern.set(mapping.pattern, mapping)
    }

    const compilerOptions = record.compilerOptions

    if (compilerOptions !== null && typeof compilerOptions === 'object' && !Array.isArray(compilerOptions)) {
      const opts = compilerOptions as Record<string, unknown>
      let ownBaseUrl: string | undefined

      if (typeof opts.baseUrl === 'string' && opts.baseUrl !== '') {
        ownBaseUrl = resolve(configDir, opts.baseUrl)
        baseUrl = ownBaseUrl
      }

      const rawPaths = opts.paths

      if (rawPaths !== null && typeof rawPaths === 'object' && !Array.isArray(rawPaths)) {
        const pathsBaseDir = ownBaseUrl ?? configDir

        for (const [pattern, rawTargets] of Object.entries(rawPaths as Record<string, unknown>)) {
          if (!Array.isArray(rawTargets))
            continue

          const targets = rawTargets.filter((item): item is string => typeof item === 'string' && item !== '')

          if (targets.length === 0)
            continue

          const star = pattern.indexOf('*')
          const hasWildcard = star !== -1

          pathsByPattern.set(pattern, {
            pattern,
            prefix: hasWildcard ? pattern.slice(0, star) : pattern,
            suffix: hasWildcard ? pattern.slice(star + 1) : '',
            hasWildcard,
            targets,
            baseDir: pathsBaseDir,
          })
        }
      }
    }

    const resolved: ResolvedTsConfig = {
      ...(baseUrl === undefined ? {} : { baseUrl }),
      paths: [...pathsByPattern.values()].sort(compareMappings),
    }

    fileCache.set(filePath, resolved)

    return resolved
  }
  catch {
    fileCache.set(filePath, null)

    return null
  }
  finally {
    visiting.delete(filePath)
  }
}

// Walks up from a directory to the nearest tsconfig.json, caching every visited directory and parsed config.
export class TsConfigResolver {
  private readonly byDir = new Map<string, ResolvedTsConfig | null>()
  private readonly byFile = new Map<string, ResolvedTsConfig | null>()

  findForDir(startDir: string): ResolvedTsConfig | null {
    const cached = this.byDir.get(startDir)

    if (cached !== undefined)
      return cached

    const visited: string[] = []
    let dir = startDir

    while (true) {
      const hit = this.byDir.get(dir)

      if (hit !== undefined) {
        for (const entry of visited)
          this.byDir.set(entry, hit)

        return hit
      }

      visited.push(dir)

      const candidate = join(dir, 'tsconfig.json')

      if (isFile(candidate)) {
        const loaded = loadTsConfigFile(candidate, this.byFile)

        for (const entry of visited)
          this.byDir.set(entry, loaded)

        return loaded
      }

      const parent = dirname(dir)

      if (parent === dir) {
        for (const entry of visited)
          this.byDir.set(entry, null)

        return null
      }

      dir = parent
    }
  }
}

export function resolveCandidate(base: string, cwd: string): string | undefined {
  const stripped = JS_EXT.test(base) ? base.replace(JS_EXT, '') : base
  const candidates = [
    base,
    ...CODE_EXTS.map(ext => `${stripped}${ext}`),
    ...CODE_EXTS.map(ext => join(base, `index${ext}`)),
  ]

  for (const candidate of candidates) {
    if (!isFile(candidate))
      continue

    const rel = relative(cwd, candidate)

    if (!rel.split('/').includes('node_modules'))
      return rel
  }

  return undefined
}

export function resolveLocal(fromFile: string, specifier: string, cwd: string, resolver?: TsConfigResolver): string | undefined {
  if (specifier.startsWith('.'))
    return resolveCandidate(resolve(cwd, dirname(fromFile), specifier), cwd)

  if (specifier.startsWith('node:') || specifier.startsWith('bun:'))
    return undefined

  const config = (resolver ?? new TsConfigResolver()).findForDir(dirname(resolve(cwd, fromFile)))

  if (config === null)
    return undefined

  for (const mapping of config.paths) {
    let matched: string | undefined

    if (!mapping.hasWildcard) {
      if (specifier === mapping.pattern)
        matched = ''
    }
    else if (
      specifier.length >= mapping.prefix.length + mapping.suffix.length
      && specifier.startsWith(mapping.prefix)
      && specifier.endsWith(mapping.suffix)
    ) {
      matched = specifier.slice(mapping.prefix.length, specifier.length - mapping.suffix.length)
    }

    if (matched === undefined)
      continue

    for (const target of mapping.targets) {
      const replaced = mapping.hasWildcard ? target.replace('*', matched) : target
      const found = resolveCandidate(resolve(mapping.baseDir, replaced), cwd)
        ?? (config.baseUrl !== undefined && config.baseUrl !== mapping.baseDir
          ? resolveCandidate(resolve(config.baseUrl, replaced), cwd)
          : undefined)

      if (found !== undefined)
        return found
    }
  }

  if (config.baseUrl !== undefined) {
    const found = resolveCandidate(resolve(config.baseUrl, specifier), cwd)

    if (found !== undefined)
      return found
  }

  return undefined
}
