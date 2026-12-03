import type { ExitRow } from '@kaynooo/cli-kit'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, jsonOption, parse, printJson, role } from '@kaynooo/cli-kit'
import { buildRepoGraph, findUnusedExports, isCodeFile, resolveCandidate } from './deps'
import { MAX_SIZE_OPTION, useMaxSize } from './files'

const USAGE = `src dead [options] [path...]: finds unreferenced files and unused exports across JS/TS, PHP and Python

Scans JS/TS, PHP and Python files under the paths (here by default) against the repository's dependency graph, resolving relative imports, tsconfig.json paths/baseUrl aliases, composer.json PSR-4 namespaces and Python module/relative imports. Entrypoints (package.json bin/main/module/exports and composer.json bin targets, cli/index/main/__init__/__main__ files, tests, specs, configs, declaration files, and tests/ or scripts/ directories) are excluded. Pass --include-index to inspect index.*/__init__.py barrel files as well. Unused exports are reported on referenced non-entrypoint files.`

const EXITS: ExitRow[] = [
  [0, 'no unreferenced files or unused exports were found'],
  [1, 'unreferenced files or unused exports were found'],
  [2, 'a usage error'],
]

const OPTIONS = {
  'files': { type: 'boolean', description: 'show only unreferenced files' },
  'exports': { type: 'boolean', description: 'show only unused exports' },
  'include-index': { type: 'boolean', description: 'include index.* barrel files when checking for dead code' },
  'json': jsonOption('{unreferencedFiles: string[], unusedExports: [{file, exports: string[]}]}'),
  ...MAX_SIZE_OPTION,
} as const

const ENTRY_BASENAME = /^(?:(?:cli|main)\.[cm]?[jt]sx?|(?:cli|main|__main__|setup|conftest)\.py|(?:cli|main)\.php)$/i
const INDEX_BASENAME = /^(?:index\.[cm]?[jt]sx?|index\.php|__init__\.py)$/i
const TEST_OR_CONFIG = /\.(?:test|spec|config)\.[^/]+$|Test\.php$|^test_[^/]+\.py$|_test\.py$/i
const DECL_FILE = /\.d\.[cm]?ts$/i
const ENTRY_DIR = /(?:^|\/)(?:tests|Tests|__tests__|scripts)\//
const BUILD_DIR_PREFIX = /^(?:\.\/)?(?:dist|build|lib)\//
const JS_EXT = /\.[cm]?[jt]sx?$/
const TRAILING_SLASH = /\/$/

export interface UnusedExportEntry {
  file: string
  exports: string[]
}

export interface DeadReport {
  unreferencedFiles: string[]
  unusedExports: UnusedExportEntry[]
}

export interface DeadOptions {
  paths?: readonly string[]
  includeIndex?: boolean
}

function collectExportTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value !== '')
      out.push(value)

    return
  }

  if (Array.isArray(value)) {
    for (const item of value)
      collectExportTargets(item, out)

    return
  }

  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>))
      collectExportTargets(item, out)
  }
}

function addWildcardTarget(pkgDir: string, target: string, codeFiles: readonly string[], cwd: string, entries: Set<string>): void {
  const star = target.indexOf('*')
  const rawPrefix = target.slice(0, star)
  const rawSuffix = target.slice(star + 1)
  const prefixes = [rawPrefix]

  if (BUILD_DIR_PREFIX.test(rawPrefix)) {
    prefixes.push(rawPrefix.replace(BUILD_DIR_PREFIX, 'src/'))
    prefixes.push(rawPrefix.replace(BUILD_DIR_PREFIX, ''))
  }

  const strippedSuffix = JS_EXT.test(rawSuffix) ? '' : rawSuffix

  for (const prefix of prefixes) {
    const absPrefix = resolve(pkgDir, prefix)
    const relPrefix = relative(cwd, absPrefix)
    const normalized = relPrefix === '' ? '' : `${relPrefix.replace(TRAILING_SLASH, '')}/`

    for (const file of codeFiles) {
      if (file.startsWith(normalized) && (strippedSuffix === '' || file.endsWith(strippedSuffix)))
        entries.add(file)
    }
  }
}

export function collectPackageEntrypoints(allFiles: readonly string[], codeFiles: readonly string[], cwd: string): Set<string> {
  const entries = new Set<string>()
  const pkgFiles = new Set(allFiles.filter(file => file === 'package.json' || file.endsWith('/package.json')))

  if (existsSync(join(cwd, 'package.json')))
    pkgFiles.add('package.json')

  for (const pkgFile of pkgFiles) {
    let parsed: unknown

    try {
      parsed = JSON.parse(readFileSync(join(cwd, pkgFile), 'utf8'))
    }
    catch {
      continue
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      continue

    const pkg = parsed as Record<string, unknown>
    const targets: string[] = []

    if (typeof pkg.main === 'string' && pkg.main !== '')
      targets.push(pkg.main)

    if (typeof pkg.module === 'string' && pkg.module !== '')
      targets.push(pkg.module)

    if (typeof pkg.bin === 'string' && pkg.bin !== '') {
      targets.push(pkg.bin)
    }
    else if (pkg.bin !== null && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
      for (const value of Object.values(pkg.bin as Record<string, unknown>)) {
        if (typeof value === 'string' && value !== '')
          targets.push(value)
      }
    }

    if (pkg.exports !== undefined)
      collectExportTargets(pkg.exports, targets)

    const pkgDir = dirname(join(cwd, pkgFile))

    for (const target of targets) {
      if (target.startsWith('#'))
        continue

      if (target.includes('*')) {
        addWildcardTarget(pkgDir, target, codeFiles, cwd, entries)

        continue
      }

      const direct = resolveCandidate(resolve(pkgDir, target), cwd)

      if (direct !== undefined)
        entries.add(direct)

      if (BUILD_DIR_PREFIX.test(target)) {
        const fromSrc = resolveCandidate(resolve(pkgDir, target.replace(BUILD_DIR_PREFIX, 'src/')), cwd)

        if (fromSrc !== undefined)
          entries.add(fromSrc)

        const fromRoot = resolveCandidate(resolve(pkgDir, target.replace(BUILD_DIR_PREFIX, '')), cwd)

        if (fromRoot !== undefined)
          entries.add(fromRoot)
      }
    }
  }

  const composerFiles = new Set(allFiles.filter(file => file === 'composer.json' || file.endsWith('/composer.json')))

  if (existsSync(join(cwd, 'composer.json')))
    composerFiles.add('composer.json')

  for (const composerFile of composerFiles) {
    let parsed: unknown

    try {
      parsed = JSON.parse(readFileSync(join(cwd, composerFile), 'utf8'))
    }
    catch {
      continue
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      continue

    const composer = parsed as Record<string, unknown>
    let bins: string[] = []

    if (typeof composer.bin === 'string')
      bins = [composer.bin]
    else if (Array.isArray(composer.bin))
      bins = composer.bin.filter((item): item is string => typeof item === 'string' && item !== '')

    const composerDir = dirname(join(cwd, composerFile))

    for (const binTarget of bins) {
      const abs = resolve(composerDir, binTarget)

      if (statSync(abs, { throwIfNoEntry: false })?.isFile() === true)
        entries.add(relative(cwd, abs))
    }
  }

  return entries
}

export function isEntrypoint(file: string, packageEntrypoints: ReadonlySet<string>, includeIndex: boolean): boolean {
  if (packageEntrypoints.has(file))
    return true

  const name = basename(file)

  if (ENTRY_BASENAME.test(name))
    return true

  if (!includeIndex && INDEX_BASENAME.test(name))
    return true

  if (TEST_OR_CONFIG.test(name) || DECL_FILE.test(name))
    return true

  return ENTRY_DIR.test(file)
}

function selectScannedFiles(codeFiles: readonly string[], paths: readonly string[], cwd: string): string[] {
  if (paths.length === 0)
    return [...codeFiles]

  const selected = new Set<string>()

  for (const input of paths) {
    const abs = resolve(cwd, input)
    const stat = statSync(abs, { throwIfNoEntry: false })

    if (stat === undefined)
      badUsage(`path not found: ${input}`)

    const rel = relative(cwd, abs)

    if (rel === '..' || rel.startsWith('../'))
      badUsage(`path outside workspace: ${input}`)

    if (rel === '' || rel === '.') {
      for (const file of codeFiles)
        selected.add(file)

      continue
    }

    if (stat.isDirectory()) {
      const prefix = `${rel}/`

      for (const file of codeFiles) {
        if (file === rel || file.startsWith(prefix))
          selected.add(file)
      }
    }
    else if (isCodeFile(rel)) {
      selected.add(rel)
    }
  }

  return [...selected].sort()
}

export async function analyzeDead(cwd: string, options: DeadOptions = {}): Promise<DeadReport> {
  const includeIndex = options.includeIndex === true
  const paths = options.paths ?? []
  const graph = await buildRepoGraph(cwd)
  const scannedFiles = selectScannedFiles(graph.codeFiles, paths, cwd)
  const packageEntrypoints = collectPackageEntrypoints(graph.allFiles, graph.codeFiles, cwd)
  const entrypoints = new Set(graph.codeFiles.filter(file => isEntrypoint(file, packageEntrypoints, includeIndex)))

  const unreferencedFiles: string[] = []
  const unusedExports: UnusedExportEntry[] = []

  for (const file of scannedFiles) {
    if (entrypoints.has(file))
      continue

    const importers = graph.importersByFile.get(file) ?? []

    if (importers.length === 0) {
      unreferencedFiles.push(file)

      continue
    }

    const unused = findUnusedExports(file, graph, entrypoints)

    if (unused.length > 0)
      unusedExports.push({ file, exports: unused })
  }

  return { unreferencedFiles, unusedExports }
}

export async function dead(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    exits: EXITS,
    positionals: ['[path...]'],
    examples: [
      ['src dead', 'unreferenced files and unused exports across the repository'],
      ['src dead src --files', 'only unreferenced files under src'],
      ['src dead src --exports --json', 'only unused exports as JSON'],
    ],
  })

  useMaxSize(values['max-size'])

  const cwd = process.cwd()
  const report = await analyzeDead(cwd, {
    paths: positionals,
    includeIndex: values['include-index'] === true,
  })

  const showFiles = values.files === true || values.exports !== true
  const showExports = values.exports === true || values.files !== true
  const filtered: DeadReport = {
    unreferencedFiles: showFiles ? report.unreferencedFiles : [],
    unusedExports: showExports ? report.unusedExports : [],
  }
  const hasDead = filtered.unreferencedFiles.length > 0 || filtered.unusedExports.length > 0

  if (values.json === true) {
    printJson(filtered)

    return hasDead ? 1 : 0
  }

  if (!hasDead) {
    const ok = role('ok', process.stdout)

    console.log(ok('no dead files or unused exports found'))

    return 0
  }

  const p = role('path', process.stdout)
  const warnRole = role('warn', process.stdout)
  let printedSection = false

  if (showFiles && filtered.unreferencedFiles.length > 0) {
    console.log(`${warnRole('unreferenced files')} (${filtered.unreferencedFiles.length}):`)

    for (const file of filtered.unreferencedFiles)
      console.log(`  ${p(file)}`)

    printedSection = true
  }

  if (showExports && filtered.unusedExports.length > 0) {
    if (printedSection)
      console.log()

    const totalExports = filtered.unusedExports.reduce((sum, entry) => sum + entry.exports.length, 0)

    console.log(`${warnRole('unused exports')} (${totalExports} in ${filtered.unusedExports.length} ${filtered.unusedExports.length === 1 ? 'file' : 'files'}):`)

    for (const entry of filtered.unusedExports)
      console.log(`  ${p(entry.file)}: ${entry.exports.join(', ')}`)
  }

  return 1
}
