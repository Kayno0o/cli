import { extname, join } from 'node:path'
import { listFiles, readText } from './files'
import { isCodeFile, LOADER_BY_EXT, resolveLocal, TsConfigResolver } from './tsconfig'

const EXPORT_DECL = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:type|interface|enum|class|function\*?|const|let|var)\s+([A-Za-z_$][\w$]*)/gm
const EXPORT_LIST = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gm
const IMPORT_FROM = /^\s*(?:import|export)\s[^\n'"]+\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm
const IMPORT_BRACED_FROM = /^\s*(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s+['"]([^'"]+)['"]/gm
const STAR_REEXPORT = /^\s*export\s+(?:type\s+)?\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s+['"]([^'"]+)['"]/gm
const AS_ALIAS = /\s+as\s+([A-Za-z_$][\w$]*)$/
const TYPE_PREFIX = /^type\s+/
const MAX_CYCLES = 1000

export interface RepoGraph {
  allFiles: string[]
  codeFiles: string[]
  fileTexts: Map<string, string>
  exportsByFile: Map<string, string[]>
  importsByFile: Map<string, string[]>
  importersByFile: Map<string, string[]>
  starReExportsByFile: Map<string, string[]>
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

// Finds all distinct elementary cycles starting and ending at `start` (Johnson's unblock algorithm so shared intermediate nodes are revisited while dead subgraphs stay pruned).
export function findCyclesFrom(start: string, graph: ReadonlyMap<string, readonly string[]>, maxCycles = MAX_CYCLES): string[][] {
  const cycles: string[][] = []
  const seen = new Set<string>()
  const stack: string[] = [start]
  const blocked = new Set<string>()
  const blockedMap = new Map<string, Set<string>>()

  function unblock(node: string): void {
    blocked.delete(node)

    const dependents = blockedMap.get(node)

    if (dependents === undefined)
      return

    blockedMap.delete(node)

    for (const dependent of dependents) {
      if (blocked.has(dependent))
        unblock(dependent)
    }
  }

  function circuit(node: string): boolean {
    if (cycles.length >= maxCycles)
      return false

    let foundCycle = false

    blocked.add(node)

    for (const next of graph.get(node) ?? []) {
      if (cycles.length >= maxCycles)
        break

      if (next === start) {
        const cycle = [...stack, start]
        const key = cycle.join(' -> ')

        if (!seen.has(key)) {
          seen.add(key)
          cycles.push(cycle)
        }

        foundCycle = true

        continue
      }

      if (blocked.has(next))
        continue

      stack.push(next)

      if (circuit(next))
        foundCycle = true

      stack.pop()
    }

    if (foundCycle) {
      unblock(node)
    }
    else {
      for (const next of graph.get(node) ?? []) {
        let dependents = blockedMap.get(next)

        if (dependents === undefined) {
          dependents = new Set<string>()
          blockedMap.set(next, dependents)
        }

        dependents.add(node)
      }
    }

    return foundCycle
  }

  circuit(start)

  return cycles
}
