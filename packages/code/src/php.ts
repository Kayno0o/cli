import { readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export interface Psr4Mapping {
  prefix: string
  dirs: string[]
}

export interface PhpUse {
  fqcn: string
  kind: 'class' | 'function' | 'const'
}

export interface PhpModuleScan {
  namespace: string
  uses: PhpUse[]
  requires: string[]
  fqcnRefs: string[]
  exports: string[]
  codeText: string
}

const LEADING_BACKSLASH = /^\\+/
const TRAILING_BACKSLASH = /\\+$/
const TRAILING_SLASH = /\/+$/
const NAMESPACE_DECL = /\bnamespace\s+([a-z_][\w\\]*)\s*[;{]/i
const USE_STMT = /\buse\s+(?:(function|const)\s+)?([^\s;][^;]*);/g
const GROUP_USE = /^\\?([a-z_][\w\\]*)\\\{([^}]+)\}$/i
const USE_PART = /^(?:(function|const)\s+)?\\?([a-z_][\w\\]*)(?:\s+as\s+[a-z_]\w*)?$/i
const REQUIRE_STMT = /\b(?:require|require_once|include|include_once)(?:\s*\(\s*|\s+)(?:__DIR__\s*\.\s*)?['"]([^'"]+\.php)['"]\s*\)?/g
const TYPE_DECL = /\b(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([a-z_]\w*)\b/i
const FUNC_DECL = /\bfunction\s+(?:&\s*)?([a-z_]\w*)\s*\(/i
const EXPLICIT_FQCN = /(?<![\w\\])\\([a-z_]\w*(?:\\[a-z_]\w*)+)\b/gi
const WHITESPACE = /\s+/g

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

function normalizeNamespace(raw: string): string {
  return raw.replace(LEADING_BACKSLASH, '').replace(TRAILING_BACKSLASH, '')
}

function loadComposerPsr4(filePath: string, cache: Map<string, Psr4Mapping[]>): Psr4Mapping[] {
  const cached = cache.get(filePath)

  if (cached !== undefined)
    return cached

  const mappings: Psr4Mapping[] = []

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    const baseDir = dirname(filePath)
    const byPrefix = new Map<string, string[]>()

    for (const sectionName of ['autoload', 'autoload-dev']) {
      const section = raw[sectionName]

      if (section === null || typeof section !== 'object' || Array.isArray(section))
        continue

      const psr4 = (section as Record<string, unknown>)['psr-4']

      if (psr4 === null || typeof psr4 !== 'object' || Array.isArray(psr4))
        continue

      for (const [rawPrefix, rawDirs] of Object.entries(psr4 as Record<string, unknown>)) {
        const prefix = rawPrefix.replace(LEADING_BACKSLASH, '')
        let dirs: string[] = []

        if (typeof rawDirs === 'string')
          dirs = [rawDirs]
        else if (Array.isArray(rawDirs))
          dirs = rawDirs.filter((item): item is string => typeof item === 'string')

        if (dirs.length === 0)
          continue

        const resolved = dirs.map(dir => resolve(baseDir, dir.replace(TRAILING_SLASH, '')))
        const existing = byPrefix.get(prefix) ?? []

        byPrefix.set(prefix, [...new Set([...existing, ...resolved])])
      }
    }

    for (const [prefix, dirs] of byPrefix)
      mappings.push({ prefix, dirs })

    // Longest prefix wins, matching Composer's PSR-4 lookup order.
    mappings.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix))
  }
  catch {}

  cache.set(filePath, mappings)

  return mappings
}

// Walks up from a directory to the nearest composer.json, caching PSR-4 mappings per directory.
export class ComposerResolver {
  private readonly byDir = new Map<string, Psr4Mapping[]>()
  private readonly byFile = new Map<string, Psr4Mapping[]>()

  findForDir(startDir: string): Psr4Mapping[] {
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

      const candidate = join(dir, 'composer.json')

      if (isFile(candidate)) {
        const loaded = loadComposerPsr4(candidate, this.byFile)

        for (const entry of visited)
          this.byDir.set(entry, loaded)

        return loaded
      }

      const parent = dirname(dir)

      if (parent === dir) {
        for (const entry of visited)
          this.byDir.set(entry, [])

        return []
      }

      dir = parent
    }
  }
}

// Replaces PHP comments and string literals with spaces while preserving line breaks, so brace depth and declarations stay aligned.
function stripPhpNonCode(text: string): string {
  const out: string[] = []
  let i = 0

  while (i < text.length) {
    const ch = text[i]!
    const next = text[i + 1]

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out.push(' ')
        i++
      }

      continue
    }

    if (ch === '#' && next !== '[') {
      while (i < text.length && text[i] !== '\n') {
        out.push(' ')
        i++
      }

      continue
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ')
      i += 2

      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out.push(text[i] === '\n' ? '\n' : ' ')
        i++
      }

      if (i < text.length) {
        out.push(' ', ' ')
        i += 2
      }

      continue
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch

      out.push(' ')
      i++

      while (i < text.length) {
        const curr = text[i]!

        if (curr === '\\' && i + 1 < text.length) {
          out.push(' ', text[i + 1] === '\n' ? '\n' : ' ')
          i += 2

          continue
        }

        out.push(curr === '\n' ? '\n' : ' ')
        i++

        if (curr === quote)
          break
      }

      continue
    }

    out.push(ch)
    i++
  }

  return out.join('')
}

function parseUses(code: string): PhpUse[] {
  const uses: PhpUse[] = []

  // Only inspect top-level `use` statements (brace depth 0 or 1 inside braced namespace), skipping class trait `use` and closure `use ($var)`.
  const topLevelChunks: string[] = []
  let depth = 0
  let inTypeBody = false
  let typeBodyDepth = -1
  let chunkStart = 0

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]

    if (ch === '{') {
      const before = code.slice(Math.max(0, i - 160), i)

      if (!inTypeBody && TYPE_DECL.test(before)) {
        topLevelChunks.push(code.slice(chunkStart, i))
        inTypeBody = true
        typeBodyDepth = depth
      }

      depth++
    }
    else if (ch === '}') {
      depth = Math.max(0, depth - 1)

      if (inTypeBody && depth === typeBodyDepth) {
        inTypeBody = false
        typeBodyDepth = -1
        chunkStart = i + 1
      }
    }
  }

  if (!inTypeBody)
    topLevelChunks.push(code.slice(chunkStart))

  const topCode = topLevelChunks.join('\n')

  for (const match of topCode.matchAll(USE_STMT)) {
    const outerKind = (match[1] as 'function' | 'const' | undefined) ?? 'class'
    const body = (match[2] ?? '').trim()

    // Closure `function () use ($x)` starts with `(`.
    if (body === '' || body.startsWith('('))
      continue

    const grouped = GROUP_USE.exec(body.replace(WHITESPACE, ' '))

    if (grouped !== null) {
      const prefix = normalizeNamespace(grouped[1]!)

      for (const rawItem of grouped[2]!.split(',')) {
        const item = rawItem.trim()

        if (item === '')
          continue

        const part = USE_PART.exec(item)

        if (part === null)
          continue

        const kind = (part[1] as 'function' | 'const' | undefined) ?? outerKind
        const fqcn = `${prefix}\\${normalizeNamespace(part[2]!)}`

        uses.push({ fqcn, kind })
      }

      continue
    }

    for (const rawItem of body.split(',')) {
      const item = rawItem.trim().replace(WHITESPACE, ' ')

      if (item === '')
        continue

      const part = USE_PART.exec(item)

      if (part === null)
        continue

      const kind = (part[1] as 'function' | 'const' | undefined) ?? outerKind

      uses.push({ fqcn: normalizeNamespace(part[2]!), kind })
    }
  }

  return uses
}

function parseExports(code: string): string[] {
  const exports = new Set<string>()
  let depth = 0
  let inTypeBody = false
  let typeBodyDepth = -1

  for (const line of code.split('\n')) {
    if (!inTypeBody) {
      const typeMatch = TYPE_DECL.exec(line)

      if (typeMatch?.[1] !== undefined)
        exports.add(typeMatch[1])

      const funcMatch = FUNC_DECL.exec(line)

      if (funcMatch?.[1] !== undefined && depth <= 1)
        exports.add(funcMatch[1])
    }

    for (let i = 0; i < line.length; i++) {
      const ch = line[i]

      if (ch === '{') {
        if (!inTypeBody && TYPE_DECL.test(line.slice(0, i))) {
          inTypeBody = true
          typeBodyDepth = depth
        }

        depth++
      }
      else if (ch === '}') {
        depth = Math.max(0, depth - 1)

        if (inTypeBody && depth === typeBodyDepth) {
          inTypeBody = false
          typeBodyDepth = -1
        }
      }
    }
  }

  return [...exports]
}

export function scanPhpModule(text: string): PhpModuleScan {
  const codeText = stripPhpNonCode(text)
  const namespace = normalizeNamespace(NAMESPACE_DECL.exec(codeText)?.[1] ?? '')
  const uses = parseUses(codeText)
  const exports = parseExports(codeText)
  const fqcnRefs = [...new Set([...codeText.matchAll(EXPLICIT_FQCN)].map(match => normalizeNamespace(match[1]!)))]
  const requires = [...new Set([...text.matchAll(REQUIRE_STMT)].map(match => match[1]!))]

  return { namespace, uses, requires, fqcnRefs, exports, codeText }
}

export function resolvePsr4(
  fqcn: string,
  fromFile: string,
  cwd: string,
  resolver: ComposerResolver,
): string | undefined {
  const normalized = normalizeNamespace(fqcn)

  if (normalized === '')
    return undefined

  const mappings = resolver.findForDir(dirname(resolve(cwd, fromFile)))

  for (const mapping of mappings) {
    if (mapping.prefix !== '' && !normalized.startsWith(mapping.prefix))
      continue

    const rest = normalized.slice(mapping.prefix.length).replaceAll('\\', '/')

    if (rest === '')
      continue

    for (const dir of mapping.dirs) {
      const candidate = resolve(dir, `${rest}.php`)

      if (!isFile(candidate))
        continue

      const rel = relative(cwd, candidate)

      if (!rel.startsWith('..') && !rel.split('/').includes('vendor'))
        return rel
    }
  }

  return undefined
}

export function resolvePhpRequire(fromFile: string, spec: string, cwd: string): string | undefined {
  const cleaned = spec.startsWith('/') ? `.${spec}` : spec
  const candidate = resolve(cwd, dirname(fromFile), cleaned)

  if (!isFile(candidate))
    return undefined

  const rel = relative(cwd, candidate)

  return rel.startsWith('..') || rel.split('/').includes('vendor') ? undefined : rel
}
