import { statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export type PythonImport
  = | { kind: 'import', module: string }
    | { kind: 'from', dots: number, module: string, names: string[], star: boolean }

export interface PythonModuleScan {
  imports: PythonImport[]
  exports: string[]
}

const IMPORT_STMT = /^\s*import\s+(\S.*)$/
const FROM_IMPORT_STMT = /^\s*from\s+(\.+[a-z_][\w.]*|\.+|[a-z_][\w.]*)\s+import\s+(\S.*)$/i
const TOP_DEF_OR_CLASS = /^(?:async\s+)?(?:def|class)\s+([a-z_]\w*)\b/i
const ALL_ASSIGN = /^__all__\s*(?::[^=]+)?=\s*[([]([\s\S]*?)[)\]]/m
const QUOTED_NAME = /['"]([a-z_]\w*)['"]/gi
const AS_CLAUSE = /\s+as\s+[a-z_]\w*$/i
const LEADING_DOTS = /^\.+/
const IGNORED_PY_DIRS = new Set(['.venv', 'venv', '__pycache__', 'node_modules'])

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

// Joins logical lines broken by parentheses or trailing backslashes, stripping `#` comments outside strings.
function logicalLines(text: string): string[] {
  const result: string[] = []
  let buffer = ''
  let parenDepth = 0
  let tripleQuote: string | null = null

  for (const rawLine of text.split('\n')) {
    let cleaned = ''
    let singleQuote: string | null = null

    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!

      if (tripleQuote !== null) {
        if (rawLine.startsWith(tripleQuote, i)) {
          tripleQuote = null
          i += 2
        }

        continue
      }

      if (singleQuote !== null) {
        if (ch === '\\') {
          cleaned += ch + (rawLine[i + 1] ?? '')
          i++

          continue
        }

        cleaned += ch

        if (ch === singleQuote)
          singleQuote = null

        continue
      }

      if (ch === '#')
        break

      if (rawLine.startsWith('"""', i) || rawLine.startsWith('\'\'\'', i)) {
        tripleQuote = rawLine.slice(i, i + 3)
        i += 2

        continue
      }

      if (ch === '\'' || ch === '"') {
        singleQuote = ch
        cleaned += ch

        continue
      }

      if (ch === '(' || ch === '[' || ch === '{')
        parenDepth++
      else if (ch === ')' || ch === ']' || ch === '}')
        parenDepth = Math.max(0, parenDepth - 1)

      cleaned += ch
    }

    const trimmedEnd = cleaned.trimEnd()
    const continuesWithSlash = trimmedEnd.endsWith('\\') && tripleQuote === null
    const part = continuesWithSlash ? trimmedEnd.slice(0, -1) : cleaned

    buffer = buffer === '' ? part : `${buffer} ${part.trim()}`

    if (parenDepth === 0 && !continuesWithSlash && tripleQuote === null) {
      result.push(buffer)
      buffer = ''
    }
  }

  if (buffer !== '')
    result.push(buffer)

  return result
}

export function scanPythonModule(text: string): PythonModuleScan {
  const imports: PythonImport[] = []
  const declared = new Set<string>()
  const lines = logicalLines(text)

  for (const line of lines) {
    const fromMatch = FROM_IMPORT_STMT.exec(line)

    if (fromMatch !== null) {
      const rawSource = fromMatch[1] ?? ''
      const dots = LEADING_DOTS.exec(rawSource)?.[0].length ?? 0
      const module = rawSource.slice(dots)
      let rawNames = (fromMatch[2] ?? '').trim()

      if (rawNames.startsWith('(') && rawNames.endsWith(')'))
        rawNames = rawNames.slice(1, -1)

      const parts = rawNames.split(',').map(part => part.trim()).filter(Boolean)
      const star = parts.includes('*')
      const names = parts
        .filter(part => part !== '*')
        .map(part => part.replace(AS_CLAUSE, '').trim())
        .filter(name => name !== '')

      imports.push({ kind: 'from', dots, module, names, star })

      continue
    }

    const importMatch = IMPORT_STMT.exec(line)

    if (importMatch !== null) {
      for (const rawPart of (importMatch[1] ?? '').split(',')) {
        const mod = rawPart.trim().replace(AS_CLAUSE, '').trim()

        if (mod !== '')
          imports.push({ kind: 'import', module: mod })
      }

      continue
    }

    const declMatch = TOP_DEF_OR_CLASS.exec(line)

    if (declMatch?.[1] !== undefined && !declMatch[1].startsWith('_'))
      declared.add(declMatch[1])
  }

  const allMatch = ALL_ASSIGN.exec(text)

  if (allMatch?.[1] !== undefined) {
    const explicit = [...allMatch[1].matchAll(QUOTED_NAME)].map(match => match[1]!)

    if (explicit.length > 0)
      return { imports, exports: [...new Set(explicit)] }
  }

  return { imports, exports: [...declared] }
}

function resolvePyFile(baseDir: string, dotted: string, cwd: string): string | undefined {
  const parts = dotted === '' ? [] : dotted.split('.').filter(Boolean)
  const candidates = parts.length === 0
    ? [join(baseDir, '__init__.py')]
    : [`${join(baseDir, ...parts)}.py`, join(baseDir, ...parts, '__init__.py')]

  for (const candidate of candidates) {
    if (!isFile(candidate))
      continue

    const rel = relative(cwd, candidate)

    if (!rel.startsWith('..') && !rel.split('/').some(seg => IGNORED_PY_DIRS.has(seg)))
      return rel
  }

  return undefined
}

export function collectPythonRoots(allFiles: readonly string[], cwd: string): string[] {
  const roots = new Set<string>([cwd])
  const srcDir = join(cwd, 'src')

  if (statSync(srcDir, { throwIfNoEntry: false })?.isDirectory() === true)
    roots.add(srcDir)

  for (const file of allFiles) {
    if (file === 'pyproject.toml' || file.endsWith('/pyproject.toml') || file === 'setup.py' || file.endsWith('/setup.py')) {
      const dir = dirname(join(cwd, file))

      roots.add(dir)

      const nestedSrc = join(dir, 'src')

      if (statSync(nestedSrc, { throwIfNoEntry: false })?.isDirectory() === true)
        roots.add(nestedSrc)
    }
  }

  return [...roots]
}

export function resolvePythonImports(
  fromFile: string,
  imports: readonly PythonImport[],
  cwd: string,
  roots: readonly string[],
): { targets: string[], starReExports: string[] } {
  const targets = new Set<string>()
  const starReExports = new Set<string>()
  const fileDir = dirname(resolve(cwd, fromFile))

  for (const imp of imports) {
    if (imp.kind === 'import') {
      for (const root of roots) {
        const hit = resolvePyFile(root, imp.module, cwd)

        if (hit !== undefined) {
          targets.add(hit)

          break
        }
      }

      continue
    }

    if (imp.dots > 0) {
      let base = fileDir

      for (let step = 1; step < imp.dots; step++)
        base = dirname(base)

      if (imp.star) {
        const hit = resolvePyFile(base, imp.module, cwd)

        if (hit !== undefined && hit !== fromFile) {
          targets.add(hit)
          starReExports.add(hit)
        }
      }

      let resolvedAnySubmodule = false

      for (const name of imp.names) {
        const subDotted = imp.module === '' ? name : `${imp.module}.${name}`
        const subHit = resolvePyFile(base, subDotted, cwd)

        if (subHit !== undefined && subHit !== fromFile) {
          targets.add(subHit)
          resolvedAnySubmodule = true
        }
        else if (imp.module !== '') {
          const modHit = resolvePyFile(base, imp.module, cwd)

          if (modHit !== undefined && modHit !== fromFile)
            targets.add(modHit)
        }
      }

      if (!resolvedAnySubmodule && !imp.star && imp.names.length === 0 && imp.module !== '') {
        const modHit = resolvePyFile(base, imp.module, cwd)

        if (modHit !== undefined && modHit !== fromFile)
          targets.add(modHit)
      }

      continue
    }

    // Absolute `from pkg.mod import name`
    if (imp.star) {
      for (const root of roots) {
        const hit = resolvePyFile(root, imp.module, cwd)

        if (hit !== undefined && hit !== fromFile) {
          targets.add(hit)
          starReExports.add(hit)

          break
        }
      }
    }

    for (const name of imp.names) {
      let resolved = false

      for (const root of roots) {
        const subHit = resolvePyFile(root, `${imp.module}.${name}`, cwd)

        if (subHit !== undefined && subHit !== fromFile) {
          targets.add(subHit)
          resolved = true

          break
        }
      }

      if (resolved)
        continue

      for (const root of roots) {
        const modHit = resolvePyFile(root, imp.module, cwd)

        if (modHit !== undefined && modHit !== fromFile) {
          targets.add(modHit)

          break
        }
      }
    }
  }

  return {
    targets: [...targets].sort(),
    starReExports: [...starReExports].sort(),
  }
}
