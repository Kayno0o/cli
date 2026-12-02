import type { ExitRow } from '@kaynooo/cli-kit'
import { readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printJson, role } from '@kaynooo/cli-kit'
import { listFiles, MAX_SIZE_OPTION, readText, unreadableReason, useMaxSize } from './files'

const USAGE = `src deps <file|folder>... [--json]: inspects the local dependency graph of JS/TS files

Shows what local files each imports (following relative imports and tsconfig.json paths/baseUrl aliases), which files in the repo import it, any circular dependency cycles through it, and any exports unused by other files in the repository. A folder stands for the JS/TS files under it, one report per file.`
const EXITS: ExitRow[] = [[0, 'it inspected the file'], [1, 'a file could not be read, or a folder has no JS/TS file'], [2, 'a usage error']]

const OPTIONS = {
  json: jsonOption('one file {file, imports: string[], importers: string[], cycles: string[][], unusedExports: string[]}, several files or a folder an array of them'),
  ...MAX_SIZE_OPTION,
} as const

const CODE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const LOADER_BY_EXT: Record<string, 'ts' | 'tsx' | 'js' | 'jsx'> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
}
const EXPORT_DECL = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:type|interface|enum|class|function\*?|const|let|var)\s+([A-Za-z_$][\w$]*)/gm
const EXPORT_LIST = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gm
const IMPORT_FROM = /^\s*(?:import|export)\s[^\n'"]+\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm
const IMPORT_BRACED_FROM = /^\s*(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s+['"]([^'"]+)['"]/gm
const STAR_REEXPORT = /^\s*export\s+(?:type\s+)?\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s+['"]([^'"]+)['"]/gm
const AS_ALIAS = /\s+as\s+([A-Za-z_$][\w$]*)$/
const TYPE_PREFIX = /^type\s+/
const JS_EXT = /\.[cm]?[jt]sx?$/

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

export interface RepoGraph {
  allFiles: string[]
  codeFiles: string[]
  fileTexts: Map<string, string>
  exportsByFile: Map<string, string[]>
  importsByFile: Map<string, string[]>
  importersByFile: Map<string, string[]>
  starReExportsByFile: Map<string, string[]>
}

export interface DepsReport {
  file: string
  imports: string[]
  importers: string[]
  cycles: string[][]
  unusedExports: string[]
}

export function isCodeFile(file: string): boolean {
  return LOADER_BY_EXT[extname(file).toLowerCase()] !== undefined
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

// Strips // line comments, /* block comments */, and trailing commas outside strings so JSONC tsconfigs parse cleanly.
export function parseJsonc(text: string): unknown {
  let out = ''
  let i = 0
  const len = text.length

  while (i < len) {
    const ch = text[i]!

    if (ch === '"') {
      out += ch
      i++

      while (i < len) {
        const cur = text[i]!

        out += cur
        i++

        if (cur === '\\' && i < len) {
          out += text[i]!
          i++
        }
        else if (cur === '"') {
          break
        }
      }

      continue
    }

    if (ch === '/' && text[i + 1] === '/') {
      i += 2

      while (i < len && text[i] !== '\n')
        i++

      continue
    }

    if (ch === '/' && text[i + 1] === '*') {
      i += 2

      while (i < len && !(text[i] === '*' && text[i + 1] === '/'))
        i++

      i += 2

      continue
    }

    if (ch === ',') {
      let j = i + 1

      while (j < len) {
        const next = text[j]!

        if (next === ' ' || next === '\t' || next === '\r' || next === '\n') {
          j++
        }
        else if (next === '/' && text[j + 1] === '/') {
          j += 2

          while (j < len && text[j] !== '\n')
            j++
        }
        else if (next === '/' && text[j + 1] === '*') {
          j += 2

          while (j < len && !(text[j] === '*' && text[j + 1] === '/'))
            j++

          j += 2
        }
        else {
          break
        }
      }

      if (text[j] === '}' || text[j] === ']') {
        i++

        continue
      }
    }

    out += ch
    i++
  }

  return JSON.parse(out)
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

export function scanModule(text: string, path: string): { specifiers: string[], exports: string[], starReExports: string[] } {
  const loader = LOADER_BY_EXT[extname(path).toLowerCase()]
  const specifiers = new Set<string>()
  const exports = new Set<string>()
  const starReExports = new Set<string>()

  if (loader !== undefined) {
    try {
      const transpiler = new Bun.Transpiler({ loader })
      const scanned = transpiler.scan(text)

      for (const imp of scanned.imports)
        specifiers.add(imp.path)

      for (const exp of scanned.exports) {
        if (exp !== 'default')
          exports.add(exp)
      }
    }
    catch {}
  }

  // Catch type-only imports/exports that the transpiler erases.
  for (const match of text.matchAll(IMPORT_FROM)) {
    const spec = match[1] ?? match[2]

    if (spec !== undefined)
      specifiers.add(spec)
  }

  for (const match of text.matchAll(IMPORT_BRACED_FROM)) {
    if (match[1] !== undefined)
      specifiers.add(match[1])
  }

  for (const match of text.matchAll(STAR_REEXPORT)) {
    if (match[1] !== undefined)
      starReExports.add(match[1])
  }

  for (const match of text.matchAll(EXPORT_DECL)) {
    if (match[1] !== undefined)
      exports.add(match[1])
  }

  for (const match of text.matchAll(EXPORT_LIST)) {
    for (const part of (match[1] ?? '').split(',')) {
      const clean = part.trim().replace(TYPE_PREFIX, '')

      if (clean === '')
        continue

      const aliased = AS_ALIAS.exec(clean)
      const name = aliased?.[1] ?? clean

      if (name !== '' && name !== 'default')
        exports.add(name)
    }
  }

  return { specifiers: [...specifiers], exports: [...exports], starReExports: [...starReExports] }
}

export async function buildRepoGraph(cwd: string, extraTexts?: ReadonlyMap<string, string>): Promise<RepoGraph> {
  const allFiles = await listFiles([], cwd)
  const codeFiles = allFiles.filter(isCodeFile)
  const fileTexts = new Map<string, string>()
  const exportsByFile = new Map<string, string[]>()
  const importsByFile = new Map<string, string[]>()
  const starReExportsByFile = new Map<string, string[]>()
  const resolver = new TsConfigResolver()

  function addToGraph(file: string, text: string): void {
    fileTexts.set(file, text)

    const scanned = scanModule(text, file)

    exportsByFile.set(file, scanned.exports)
    importsByFile.set(
      file,
      [...new Set(scanned.specifiers.map(spec => resolveLocal(file, spec, cwd, resolver)).filter((item): item is string => item !== undefined))].sort(),
    )
    starReExportsByFile.set(
      file,
      [...new Set(scanned.starReExports.map(spec => resolveLocal(file, spec, cwd, resolver)).filter((item): item is string => item !== undefined))].sort(),
    )
  }

  await Promise.all(codeFiles.map(async (file) => {
    const text = extraTexts?.get(file) ?? await readText(join(cwd, file))

    if (text !== undefined)
      addToGraph(file, text)
  }))

  if (extraTexts !== undefined) {
    for (const [file, text] of extraTexts) {
      if (!importsByFile.has(file))
        addToGraph(file, text)
    }
  }

  const importersSetByFile = new Map<string, Set<string>>()

  for (const [file, deps] of importsByFile) {
    for (const dep of deps) {
      if (dep === file)
        continue

      let set = importersSetByFile.get(dep)

      if (set === undefined) {
        set = new Set<string>()
        importersSetByFile.set(dep, set)
      }

      set.add(file)
    }
  }

  const importersByFile = new Map<string, string[]>()

  for (const [file, set] of importersSetByFile)
    importersByFile.set(file, [...set].sort())

  return { allFiles, codeFiles, fileTexts, exportsByFile, importsByFile, importersByFile, starReExportsByFile }
}

// Finds exports of `file` not referenced in any importer (including consumers through `export * from` barrels).
export function findUnusedExports(file: string, graph: RepoGraph, entrypoints?: ReadonlySet<string>): string[] {
  const exports = graph.exportsByFile.get(file) ?? []

  if (exports.length === 0)
    return []

  const effectiveImporters = new Set<string>()
  const visitedBarrels = new Set<string>([file])
  const queue: string[] = [file]

  while (queue.length > 0) {
    const current = queue.shift()!
    const importers = graph.importersByFile.get(current) ?? []

    for (const importer of importers) {
      effectiveImporters.add(importer)

      const reExports = graph.starReExportsByFile.get(importer) ?? []

      if (reExports.includes(current) && !visitedBarrels.has(importer)) {
        if (entrypoints?.has(importer) === true)
          return []

        visitedBarrels.add(importer)
        queue.push(importer)
      }
    }
  }

  const importerTexts = [...effectiveImporters].map(importer => graph.fileTexts.get(importer) ?? '')

  return exports.filter((name) => {
    const escaped = name.replaceAll('$', '\\$')
    const word = new RegExp(String.raw`(?<![\w$])${escaped}(?![\w$])`)

    return !importerTexts.some(text => word.test(text))
  }).sort()
}

function findCyclesFrom(start: string, graph: Map<string, string[]>): string[][] {
  const cycles: string[][] = []
  const seen = new Set<string>()
  const stack: string[] = [start]
  const onStack = new Set<string>([start])
  const visited = new Set<string>()

  function dfs(node: string): void {
    for (const next of graph.get(node) ?? []) {
      if (next === start) {
        const cycle = [...stack, start]
        const key = cycle.join(' -> ')

        if (!seen.has(key)) {
          seen.add(key)
          cycles.push(cycle)
        }

        continue
      }

      if (onStack.has(next) || visited.has(next))
        continue

      stack.push(next)
      onStack.add(next)
      dfs(next)
      stack.pop()
      onStack.delete(next)
    }

    visited.add(node)
  }

  dfs(start)

  return cycles
}

// One report per target, over a graph of the repository's JS/TS files built once.
export async function analyzeDeps(targetPaths: readonly string[], cwd: string): Promise<DepsReport[]> {
  const targets: string[] = []
  const targetTexts = new Map<string, string>()

  for (const targetPath of targetPaths) {
    const abs = resolve(cwd, targetPath)
    const target = relative(cwd, abs)
    const text = await readText(abs)

    if (text === undefined)
      fail(`cannot read ${targetPath} (${await unreadableReason(abs)})`, 1)

    targets.push(target)
    targetTexts.set(target, text)
  }

  const graph = await buildRepoGraph(cwd, targetTexts)

  return targets.map(target => ({
    file: target,
    imports: graph.importsByFile.get(target) ?? [],
    importers: graph.importersByFile.get(target) ?? [],
    cycles: findCyclesFrom(target, graph.importsByFile),
    unusedExports: findUnusedExports(target, graph),
  }))
}

// The files named, a folder standing for the JS/TS files under it; an explicit file is kept whatever its extension.
async function expandTargets(positionals: readonly string[], cwd: string): Promise<string[]> {
  const targets: string[] = []

  for (const positional of positionals) {
    if (statSync(resolve(cwd, positional), { throwIfNoEntry: false })?.isDirectory() !== true) {
      targets.push(positional)

      continue
    }

    const inside = (await listFiles([positional], cwd)).filter(isCodeFile)

    if (inside.length === 0)
      fail(`no JS/TS file under ${positional}`, 1)

    targets.push(...inside)
  }

  return [...new Set(targets)]
}

function printReport(report: DepsReport): void {
  const p = role('path', process.stdout)
  const label = role('label', process.stdout)
  const warnRole = role('warn', process.stdout)

  console.log(p(report.file))
  console.log(`${label('imports')} (${report.imports.length}):${report.imports.length === 0 ? ' none' : ''}`)

  for (const file of report.imports)
    console.log(`  ${file}`)

  console.log(`${label('importers')} (${report.importers.length}):${report.importers.length === 0 ? ' none' : ''}`)

  for (const file of report.importers)
    console.log(`  ${file}`)

  if (report.cycles.length > 0) {
    console.log(`${warnRole('cycles')} (${report.cycles.length}):`)

    for (const cycle of report.cycles)
      console.log(`  ${cycle.join(' -> ')}`)
  }

  if (report.unusedExports.length > 0) {
    console.log(`${warnRole('unused exports')} (${report.unusedExports.length}):`)
    console.log(`  ${report.unusedExports.join(', ')}`)
  }
}

export async function deps(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, { exits: EXITS, positionals: ['<file|folder>...'], examples: [['src deps packages/kit/src/args.ts', 'imports, importers, cycles and unused exports'], ['src deps src/a.ts src/b.ts', 'one report per file'], ['src deps packages/kit/src', 'one report per JS/TS file in the folder']] })

  if (positionals.length === 0)
    badUsage('give a file or a folder')

  useMaxSize(values['max-size'])

  const cwd = process.cwd()
  const reports = await analyzeDeps(await expandTargets(positionals, cwd), cwd)

  if (values.json === true) {
    // One explicit file keeps the single object it always printed.
    printJson(reports.length === 1 && positionals.length === 1 && reports[0]?.file === relative(cwd, resolve(cwd, positionals[0] ?? '')) ? reports[0] : reports)

    return 0
  }

  for (const [index, report] of reports.entries()) {
    if (index > 0)
      console.log()

    printReport(report)
  }

  return 0
}
