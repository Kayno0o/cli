import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { extname, join, relative } from 'node:path'
import { fail, ignoredFolders } from '@kaynooo/cli-kit'

export interface UndeclaredImport {
  name: string
  files: string[]
}

export interface UnusedReport {
  dir: string
  unusedDependencies: string[]
  unusedDevDependencies: string[]
  undeclared: UndeclaredImport[]
  scannedFiles: number
}

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const SFC_EXTS = new Set(['.vue', '.svelte'])
const ASTRO_EXT = '.astro'
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', 'vendor', 'target', '.venv'])

const NODE_PREFIX = /^node:/
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(name => name.replace(NODE_PREFIX, '')),
  'bun',
])

const VALID_PKG_NAME = /^(?:@[a-z0-9-~][\w.~-]*\/)?[a-z0-9-~][\w.~-]*$/i
const PROTOCOL = /^[a-z][a-z0-9+.-]*:/i
const TRIPLE_SLASH_TYPES = /\/\/\/\s*<reference\s+types=["']([^"']+)["']\s*\/>/g
const STATIC_FROM = /\b(?:import|export)(?:\s|(?=[*{]))[^'"`;()=]+(?<=[\s}*])from\s*(['"])([^'"\n]+)\1/g
const SIDE_EFFECT_IMPORT = /(?:^|[;\n])\s*import\s+(['"])([^'"\n]+)\1/g
const DYNAMIC_IMPORT = /(?<![.\w$])import\s*\(\s*(['"`])([^'"`${}\n]+)\1\s*\)/g
const REQUIRE_CALL = /(?<![.\w$])require(?:\.resolve)?\s*\(\s*(['"`])([^'"`${}\n]+)\1\s*\)/g
const SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/gi
const ASTRO_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/
const SHELL_SPLIT = /(?:&&|\|\||[;|&\s])+/
const STRIP_QUOTES = /^['"]|['"]$/g
const BUN_GLOBAL = /\bBun\s*\./
const SPECIFIER_CONTEXT = /(?:\bfrom|\bimport|\bimport\s*\(|(?<![.\w$])require(?:\.resolve)?\s*\()\s*$/

// Common CLI binary -> package name fallbacks when node_modules is absent.
const KNOWN_BINS: Record<string, string[]> = {
  'tsc': ['typescript'],
  'tsserver': ['typescript'],
  'keslint': ['@kaynooo/eslint'],
  'biome': ['@biomejs/biome'],
  'playwright': ['@playwright/test', 'playwright'],
  'svelte-kit': ['@sveltejs/kit'],
  'changeset': ['@changesets/cli'],
  'tailwindcss': ['tailwindcss', '@tailwindcss/cli'],
  'drizzle-kit': ['drizzle-kit'],
  'lint-staged': ['lint-staged'],
  'semantic-release': ['semantic-release'],
}

// Strips JS/TS line and block comments while keeping string and template literals intact.
export function stripComments(source: string): string {
  let out = ''
  let i = 0
  const len = source.length

  while (i < len) {
    const ch = source[i]!
    const next = source[i + 1]

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch

      out += ch
      i++

      while (i < len) {
        const cur = source[i]!

        out += cur
        i++

        if (cur === '\\' && i < len) {
          out += source[i]!
          i++

          continue
        }

        if (cur === quote)
          break
      }

      continue
    }

    if (ch === '/' && next === '/') {
      i += 2

      while (i < len && source[i] !== '\n')
        i++

      continue
    }

    if (ch === '/' && next === '*') {
      i += 2

      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n')
          out += '\n'

        i++
      }

      i += 2
      out += ' '

      continue
    }

    out += ch
    i++
  }

  return out
}

// Blanks out string and template literal contents unless they sit directly in an import/export/require specifier position, preventing code snippets inside strings from triggering false imports.
function maskNonSpecifierStrings(clean: string): string {
  let out = ''
  let i = 0
  const len = clean.length

  while (i < len) {
    const ch = clean[i]!

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      const keep = SPECIFIER_CONTEXT.test(out.slice(-40))
      let end = i + 1

      while (end < len) {
        const cur = clean[end]!

        end++

        if (cur === '\\' && end < len) {
          end++

          continue
        }

        if (cur === quote)
          break
      }

      out += keep ? clean.slice(i, end) : `${quote}${quote}`
      i = end

      continue
    }

    out += ch
    i++
  }

  return out
}

export function extractSpecifiers(source: string): { specifiers: string[], referenceTypes: string[], usesBunGlobal: boolean } {
  const referenceTypes: string[] = []

  for (const match of source.matchAll(TRIPLE_SLASH_TYPES)) {
    if (match[1] !== undefined)
      referenceTypes.push(match[1])
  }

  const clean = maskNonSpecifierStrings(stripComments(source))
  const specifiers: string[] = []

  for (const regex of [STATIC_FROM, SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT, REQUIRE_CALL]) {
    for (const match of clean.matchAll(regex)) {
      if (match[2] !== undefined)
        specifiers.push(match[2].trim())
    }
  }

  return { specifiers, referenceTypes, usesBunGlobal: BUN_GLOBAL.test(clean) }
}

export function packageNameFromSpecifier(specifier: string, pathAliases: readonly ((spec: string) => boolean)[] = []): string | undefined {
  if (specifier === '' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#'))
    return undefined

  if (specifier.startsWith('node:') || specifier.startsWith('bun:'))
    return undefined

  if (PROTOCOL.test(specifier))
    return undefined

  if (pathAliases.some(match => match(specifier)))
    return undefined

  let name: string

  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')

    if (parts.length < 2 || parts[1] === '')
      return undefined

    name = `${parts[0]}/${parts[1]}`
  }
  else {
    const slash = specifier.indexOf('/')

    name = slash === -1 ? specifier : specifier.slice(0, slash)
  }

  return BUILTINS.has(name) || !VALID_PKG_NAME.test(name) ? undefined : name
}

function isBuiltinSpecifier(specifier: string): 'node' | 'bun' | undefined {
  if (specifier === 'bun' || specifier.startsWith('bun:'))
    return 'bun'

  if (specifier.startsWith('node:'))
    return 'node'

  const slash = specifier.indexOf('/')
  const first = slash === -1 ? specifier : specifier.slice(0, slash)

  return BUILTINS.has(first) ? 'node' : undefined
}

function readJsoncSafe(path: string): Record<string, unknown> | undefined {
  try {
    return existsSync(path) ? Bun.JSONC.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : undefined
  }
  catch {
    return undefined
  }
}

function compilePathAlias(pattern: string): (spec: string) => boolean {
  if (!pattern.includes('*'))
    return spec => spec === pattern

  const [prefix = '', suffix = ''] = pattern.split('*')

  return spec => spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length
}

interface TsconfigInfo {
  aliases: ((spec: string) => boolean)[]
  referencedPackages: Set<string>
}

function readTsconfigInfo(dir: string): TsconfigInfo {
  const aliases: ((spec: string) => boolean)[] = []
  const referencedPackages = new Set<string>()

  for (const file of ['tsconfig.json', 'jsconfig.json']) {
    const data = readJsoncSafe(join(dir, file))

    if (data === undefined)
      continue

    const extendsField = data.extends
    let extendsList: string[] = []

    if (typeof extendsField === 'string')
      extendsList = [extendsField]
    else if (Array.isArray(extendsField))
      extendsList = extendsField.filter((x): x is string => typeof x === 'string')

    for (const ext of extendsList) {
      const pkg = packageNameFromSpecifier(ext)

      if (pkg !== undefined)
        referencedPackages.add(pkg)
    }

    const opts = typeof data.compilerOptions === 'object' && data.compilerOptions !== null
      ? data.compilerOptions as { paths?: Record<string, unknown>, types?: unknown, jsxImportSource?: unknown }
      : undefined

    if (opts?.paths !== undefined && typeof opts.paths === 'object' && opts.paths !== null) {
      for (const pattern of Object.keys(opts.paths))
        aliases.push(compilePathAlias(pattern))
    }

    if (Array.isArray(opts?.types)) {
      for (const entry of opts.types) {
        if (typeof entry === 'string' && entry !== '') {
          referencedPackages.add(entry)
          referencedPackages.add(`@types/${entry}`)
        }
      }
    }

    if (typeof opts?.jsxImportSource === 'string') {
      const pkg = packageNameFromSpecifier(opts.jsxImportSource)

      if (pkg !== undefined)
        referencedPackages.add(pkg)
    }
  }

  return { aliases, referencedPackages }
}

function discoverBinMap(dir: string, declared: readonly string[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  const add = (bin: string, pkg: string) => {
    const set = map.get(bin) ?? new Set<string>()

    set.add(pkg)
    map.set(bin, set)
  }

  for (const [bin, pkgs] of Object.entries(KNOWN_BINS)) {
    for (const pkg of pkgs)
      add(bin, pkg)
  }

  for (const dep of declared) {
    const unscoped = dep.includes('/') ? dep.slice(dep.lastIndexOf('/') + 1) : dep

    add(unscoped, dep)
    add(dep, dep)

    for (const base of [dir, join(dir, '..'), join(dir, '..', '..')]) {
      const manifestPath = join(base, 'node_modules', dep, 'package.json')

      if (!existsSync(manifestPath))
        continue

      const manifest = readJsoncSafe(manifestPath)
      const bin = manifest?.bin

      if (typeof bin === 'string') {
        add(unscoped, dep)
      }
      else if (typeof bin === 'object' && bin !== null) {
        for (const name of Object.keys(bin))
          add(name, dep)
      }

      break
    }
  }

  return map
}

function collectScriptReferences(scripts: Record<string, unknown> | undefined, binMap: Map<string, Set<string>>, declaredSet: ReadonlySet<string>): Set<string> {
  const used = new Set<string>()

  for (const value of Object.values(scripts ?? {})) {
    if (typeof value !== 'string')
      continue

    const tokens = value.split(SHELL_SPLIT).map(token => token.replace(STRIP_QUOTES, '')).filter(token => token !== '')

    for (const token of tokens) {
      const pkgs = binMap.get(token)

      if (pkgs !== undefined) {
        for (const pkg of pkgs) {
          if (declaredSet.has(pkg))
            used.add(pkg)
        }
      }

      const fromSpec = packageNameFromSpecifier(token)

      if (fromSpec !== undefined && declaredSet.has(fromSpec))
        used.add(fromSpec)
    }
  }

  return used
}

function collectJsonConfigStrings(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    out.add(value)

    return
  }

  if (Array.isArray(value)) {
    for (const item of value)
      collectJsonConfigStrings(item, out)

    return
  }

  if (typeof value === 'object' && value !== null) {
    for (const [key, val] of Object.entries(value)) {
      out.add(key)
      collectJsonConfigStrings(val, out)
    }
  }
}

function collectConfigReferences(dir: string, manifest: Record<string, unknown>, declaredSet: ReadonlySet<string>): Set<string> {
  const strings = new Set<string>()
  const jsonConfigs = ['.babelrc', '.babelrc.json', 'babel.config.json', '.eslintrc', '.eslintrc.json', '.prettierrc', '.prettierrc.json', 'postcss.config.json']

  for (const file of jsonConfigs) {
    const parsed = readJsoncSafe(join(dir, file))

    if (parsed !== undefined)
      collectJsonConfigStrings(parsed, strings)
  }

  for (const field of ['babel', 'eslintConfig', 'prettier', 'postcss']) {
    if (manifest[field] !== undefined)
      collectJsonConfigStrings(manifest[field], strings)
  }

  const used = new Set<string>()

  for (const raw of strings) {
    const pkg = packageNameFromSpecifier(raw)

    if (pkg !== undefined && declaredSet.has(pkg))
      used.add(pkg)

    for (const prefix of ['eslint-plugin-', 'eslint-config-', 'babel-plugin-', 'babel-preset-', 'postcss-']) {
      if (declaredSet.has(`${prefix}${raw}`))
        used.add(`${prefix}${raw}`)
    }
  }

  return used
}

function sourceFilesOf(root: string, ignored: ReadonlySet<string>): string[] {
  const files: string[] = []

  const walk = (dir: string, isRoot: boolean) => {
    let entries

    try {
      entries = readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }

    if (!isRoot && existsSync(join(dir, 'package.json')))
      return

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || ignored.has(entry.name) || entry.name.startsWith('.'))
          continue

        walk(join(dir, entry.name), false)
      }
      else if (entry.isFile()) {
        const ext = extname(entry.name)

        if (SOURCE_EXTS.has(ext) || SFC_EXTS.has(ext) || ext === ASTRO_EXT)
          files.push(join(dir, entry.name))
      }
    }
  }

  walk(root, true)

  return files.toSorted()
}

function extractFileCode(path: string): string {
  const text = readFileSync(path, 'utf8')
  const ext = extname(path)

  if (SFC_EXTS.has(ext))
    return [...text.matchAll(SCRIPT_BLOCK)].map(match => match[1] ?? '').join('\n')

  if (ext === ASTRO_EXT) {
    const front = ASTRO_FRONTMATTER.exec(text)?.[1] ?? ''
    const scripts = [...text.matchAll(SCRIPT_BLOCK)].map(match => match[1] ?? '')

    return [front, ...scripts].join('\n')
  }

  return text
}

function binEntryFiles(dir: string, binField: unknown): string[] {
  let raw: string[] = []

  if (typeof binField === 'string')
    raw = [binField]
  else if (typeof binField === 'object' && binField !== null)
    raw = Object.values(binField).filter((v): v is string => typeof v === 'string')

  return raw.map(rel => join(dir, rel)).filter(path => existsSync(path))
}

function matchesIgnore(name: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => pattern === name || new Bun.Glob(pattern).match(name))
}

// DefinitelyTyped maps `@scope/pkg` to `@types/scope__pkg` and `pkg` to `@types/pkg`.
function typesOwnerOf(typesPkg: string): string | undefined {
  if (!typesPkg.startsWith('@types/'))
    return undefined

  const rest = typesPkg.slice('@types/'.length)

  if (rest.includes('__')) {
    const [scope, name] = rest.split('__')

    return scope !== undefined && name !== undefined ? `@${scope}/${name}` : undefined
  }

  return rest
}

export function findUnused(dir: string, ignore: readonly string[] = []): UnusedReport {
  const manifestPath = join(dir, 'package.json')

  if (!existsSync(manifestPath))
    fail(`no package.json found in ${dir}`)

  let manifest: Record<string, unknown>

  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  }
  catch (error) {
    fail(`package.json cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const recordKeys = (key: string): string[] => {
    const section = manifest[key]

    return typeof section === 'object' && section !== null ? Object.keys(section) : []
  }

  const deps = recordKeys('dependencies')
  const devDeps = recordKeys('devDependencies')
  const peerDeps = recordKeys('peerDependencies')
  const optionalDeps = recordKeys('optionalDependencies')
  const manifestName = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : undefined
  const allDeclared = new Set([...deps, ...devDeps, ...peerDeps, ...optionalDeps, ...manifestName === undefined ? [] : [manifestName]])
  const checkedDeclared = new Set([...deps, ...devDeps])

  const { aliases, referencedPackages } = readTsconfigInfo(dir)
  const binMap = discoverBinMap(dir, [...checkedDeclared])
  const used = new Set<string>([
    ...referencedPackages,
    ...collectScriptReferences(typeof manifest.scripts === 'object' && manifest.scripts !== null ? manifest.scripts as Record<string, unknown> : undefined, binMap, checkedDeclared),
    ...collectConfigReferences(dir, manifest, checkedDeclared),
  ])

  const files = [...new Set([...sourceFilesOf(dir, ignoredFolders()), ...binEntryFiles(dir, manifest.bin)])]
  const undeclaredMap = new Map<string, Set<string>>()
  let usesNodeBuiltin = false
  let usesBun = false

  for (const file of files) {
    const code = extractFileCode(file)
    const { specifiers, referenceTypes, usesBunGlobal } = extractSpecifiers(code)
    const rel = relative(dir, file)

    if (usesBunGlobal)
      usesBun = true

    for (const ref of referenceTypes) {
      used.add(ref)
      used.add(`@types/${ref}`)
    }

    for (const spec of specifiers) {
      const builtin = isBuiltinSpecifier(spec)

      if (builtin === 'node') {
        usesNodeBuiltin = true

        continue
      }

      if (builtin === 'bun') {
        usesBun = true

        continue
      }

      const pkg = packageNameFromSpecifier(spec, aliases)

      if (pkg === undefined)
        continue

      used.add(pkg)

      if (!allDeclared.has(pkg) && !matchesIgnore(pkg, ignore)) {
        const set = undeclaredMap.get(pkg) ?? new Set<string>()

        set.add(rel)
        undeclaredMap.set(pkg, set)
      }
    }
  }

  // Mark `@types/*` packages as used when their backing package or runtime is used.
  for (const pkg of checkedDeclared) {
    const owner = typesOwnerOf(pkg)

    if (owner === undefined)
      continue

    if (used.has(owner) || (owner === 'node' && usesNodeBuiltin) || (owner === 'bun' && usesBun))
      used.add(pkg)
  }

  const unusedDependencies = deps.filter(pkg => !used.has(pkg) && !matchesIgnore(pkg, ignore)).toSorted()
  const unusedDevDependencies = devDeps.filter(pkg => !used.has(pkg) && !matchesIgnore(pkg, ignore)).toSorted()
  const undeclared: UndeclaredImport[] = [...undeclaredMap.entries()]
    .map(([name, fileSet]) => ({ name, files: [...fileSet].toSorted() }))
    .toSorted((a, b) => a.name.localeCompare(b.name))

  return {
    dir,
    unusedDependencies,
    unusedDevDependencies,
    undeclared,
    scannedFiles: files.length,
  }
}
