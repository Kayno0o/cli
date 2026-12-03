import type { ExitRow } from '@kaynooo/cli-kit'
import { statSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printHeader, printJson, role, table, wholeNumber } from '@kaynooo/cli-kit'
import { listFiles, MAX_SIZE_OPTION, readText, useMaxSize } from './files'

const USAGE = `src stats [options] [path...]: lines-of-code breakdown by language or top folders (alias: loc)

Counts files, code, comment, blank and total lines across tracked and unignored text files under the paths (here by default). Pass --by-dir to group by top-level folder instead of language.`
const EXITS: ExitRow[] = [
  [0, 'it printed the line statistics'],
  [1, 'no readable text files were found'],
  [2, 'a usage error'],
]

const OPTIONS = {
  'by-dir': { type: 'boolean', short: 'd', description: 'group counts by top-level folder instead of language' },
  'top': { type: 'string', short: 'n', description: 'show only the top N rows (all by default)' },
  ...MAX_SIZE_OPTION,
  'json': jsonOption('{totals: {files, code, comments, blank, total}, groups: [{name, files, code, comments, blank, total}]}'),
} as const

export interface LineCounts {
  code: number
  comments: number
  blank: number
  total: number
}

export interface StatsGroup extends LineCounts {
  name: string
  files: number
}

export interface StatsReport {
  totals: {
    files: number
    code: number
    comments: number
    blank: number
    total: number
  }
  groups: StatsGroup[]
}

interface CommentStyle {
  line: readonly string[]
  block?: readonly (readonly [string, string])[]
}

const C_LIKE: CommentStyle = { line: ['//'], block: [['/*', '*/']] }
const HASH_ONLY: CommentStyle = { line: ['#'] }
const PYTHON_STYLE: CommentStyle = { line: ['#'], block: [['"""', '"""'], ['\'\'\'', '\'\'\'']] }
const PHP_STYLE: CommentStyle = { line: ['//', '#'], block: [['/*', '*/']] }
const HTML_STYLE: CommentStyle = { line: [], block: [['<!--', '-->']] }
const CSS_STYLE: CommentStyle = { line: ['//'], block: [['/*', '*/']] }
const SQL_STYLE: CommentStyle = { line: ['--'], block: [['/*', '*/']] }
const LUA_STYLE: CommentStyle = { line: ['--'], block: [['--[[', ']]']] }
const RUBY_STYLE: CommentStyle = { line: ['#'], block: [['=begin', '=end']] }
const NO_COMMENTS: CommentStyle = { line: [] }

interface LanguageSpec {
  name: string
  style: CommentStyle
}

const LANGUAGES_BY_EXT: Record<string, LanguageSpec> = {
  '.ts': { name: 'TypeScript', style: C_LIKE },
  '.mts': { name: 'TypeScript', style: C_LIKE },
  '.cts': { name: 'TypeScript', style: C_LIKE },
  '.tsx': { name: 'TypeScript', style: C_LIKE },
  '.js': { name: 'JavaScript', style: C_LIKE },
  '.mjs': { name: 'JavaScript', style: C_LIKE },
  '.cjs': { name: 'JavaScript', style: C_LIKE },
  '.jsx': { name: 'JavaScript', style: C_LIKE },
  '.php': { name: 'PHP', style: PHP_STYLE },
  '.phtml': { name: 'PHP', style: PHP_STYLE },
  '.py': { name: 'Python', style: PYTHON_STYLE },
  '.pyi': { name: 'Python', style: PYTHON_STYLE },
  '.go': { name: 'Go', style: C_LIKE },
  '.rs': { name: 'Rust', style: C_LIKE },
  '.rb': { name: 'Ruby', style: RUBY_STYLE },
  '.java': { name: 'Java', style: C_LIKE },
  '.kt': { name: 'Kotlin', style: C_LIKE },
  '.kts': { name: 'Kotlin', style: C_LIKE },
  '.swift': { name: 'Swift', style: C_LIKE },
  '.cs': { name: 'C#', style: C_LIKE },
  '.c': { name: 'C', style: C_LIKE },
  '.h': { name: 'C', style: C_LIKE },
  '.cpp': { name: 'C++', style: C_LIKE },
  '.cc': { name: 'C++', style: C_LIKE },
  '.cxx': { name: 'C++', style: C_LIKE },
  '.hpp': { name: 'C++', style: C_LIKE },
  '.hh': { name: 'C++', style: C_LIKE },
  '.hxx': { name: 'C++', style: C_LIKE },
  '.scala': { name: 'Scala', style: C_LIKE },
  '.dart': { name: 'Dart', style: C_LIKE },
  '.lua': { name: 'Lua', style: LUA_STYLE },
  '.sh': { name: 'Shell', style: HASH_ONLY },
  '.bash': { name: 'Shell', style: HASH_ONLY },
  '.zsh': { name: 'Shell', style: HASH_ONLY },
  '.fish': { name: 'Shell', style: HASH_ONLY },
  '.vue': { name: 'Vue', style: { line: ['//'], block: [['<!--', '-->'], ['/*', '*/']] } },
  '.svelte': { name: 'Svelte', style: { line: ['//'], block: [['<!--', '-->'], ['/*', '*/']] } },
  '.astro': { name: 'Astro', style: { line: ['//'], block: [['<!--', '-->'], ['/*', '*/']] } },
  '.kay': { name: 'Kay', style: { line: ['//'], block: [['<!--', '-->'], ['/*', '*/']] } },
  '.html': { name: 'HTML', style: HTML_STYLE },
  '.htm': { name: 'HTML', style: HTML_STYLE },
  '.css': { name: 'CSS', style: { line: [], block: [['/*', '*/']] } },
  '.scss': { name: 'SCSS', style: CSS_STYLE },
  '.sass': { name: 'Sass', style: CSS_STYLE },
  '.less': { name: 'Less', style: CSS_STYLE },
  '.sql': { name: 'SQL', style: SQL_STYLE },
  '.json': { name: 'JSON', style: NO_COMMENTS },
  '.jsonc': { name: 'JSON', style: C_LIKE },
  '.yml': { name: 'YAML', style: HASH_ONLY },
  '.yaml': { name: 'YAML', style: HASH_ONLY },
  '.toml': { name: 'TOML', style: HASH_ONLY },
  '.xml': { name: 'XML', style: HTML_STYLE },
  '.svg': { name: 'SVG', style: HTML_STYLE },
  '.md': { name: 'Markdown', style: HTML_STYLE },
  '.mdx': { name: 'Markdown', style: HTML_STYLE },
  '.markdown': { name: 'Markdown', style: HTML_STYLE },
  '.graphql': { name: 'GraphQL', style: HASH_ONLY },
  '.gql': { name: 'GraphQL', style: HASH_ONLY },
  '.prisma': { name: 'Prisma', style: C_LIKE },
  '.dockerfile': { name: 'Dockerfile', style: HASH_ONLY },
  '.mk': { name: 'Makefile', style: HASH_ONLY },
  '.just': { name: 'Justfile', style: HASH_ONLY },
  '.txt': { name: 'Text', style: NO_COMMENTS },
}

const LANGUAGES_BY_NAME: Record<string, LanguageSpec> = {
  dockerfile: { name: 'Dockerfile', style: HASH_ONLY },
  makefile: { name: 'Makefile', style: HASH_ONLY },
  justfile: { name: 'Justfile', style: HASH_ONLY },
}

const TRAILING_NEWLINE = /\n$/

export function languageOf(filePath: string): LanguageSpec {
  const base = basename(filePath).toLowerCase()
  const byName = LANGUAGES_BY_NAME[base]

  if (byName !== undefined)
    return byName

  const ext = extname(base)

  return LANGUAGES_BY_EXT[ext] ?? { name: 'Other', style: NO_COMMENTS }
}

// Finds if a code line opens a block comment that does not close on the same line, skipping string literals and line comments.
function findUnclosedBlock(line: string, style: CommentStyle): string | null {
  const blocks = style.block

  if (blocks === undefined || blocks.length === 0)
    return null

  let quote: string | null = null

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!

    if (quote !== null) {
      if (ch === '\\')
        i++
      else if (ch === quote)
        quote = null

      continue
    }

    for (const prefix of style.line) {
      if (line.startsWith(prefix, i))
        return null
    }

    for (const [open, close] of blocks) {
      if (!line.startsWith(open, i))
        continue

      const end = line.indexOf(close, i + open.length)

      if (end === -1)
        return close

      i = end + close.length - 1

      break
    }

    if (ch === '"' || ch === '\'' || ch === '`')
      quote = ch
  }

  return null
}

function hasTrailingCode(rest: string, style: CommentStyle): boolean {
  const trimmed = rest.trim()

  if (trimmed === '')
    return false

  for (const prefix of style.line) {
    if (trimmed.startsWith(prefix))
      return false
  }

  return true
}

export function countLines(text: string, style: CommentStyle): LineCounts {
  if (text === '')
    return { code: 0, comments: 0, blank: 0, total: 0 }

  const lines = text.replace(TRAILING_NEWLINE, '').split('\n')
  let code = 0
  let comments = 0
  let blank = 0
  let inBlockClose: string | null = null

  for (const line of lines) {
    const trimmed = line.trim()

    if (trimmed === '') {
      blank++

      continue
    }

    if (inBlockClose !== null) {
      const end = trimmed.indexOf(inBlockClose)

      if (end === -1) {
        comments++

        continue
      }

      const rest = trimmed.slice(end + inBlockClose.length)

      inBlockClose = findUnclosedBlock(rest, style)

      if (hasTrailingCode(rest, style))
        code++
      else
        comments++

      continue
    }

    if (style.line.some(prefix => trimmed.startsWith(prefix))) {
      comments++

      continue
    }

    const openedBlock = style.block?.find(([open]) => trimmed.startsWith(open))

    if (openedBlock !== undefined) {
      const [open, close] = openedBlock
      const end = trimmed.indexOf(close, open.length)

      if (end === -1) {
        inBlockClose = close
        comments++
      }
      else {
        const rest = trimmed.slice(end + close.length)

        inBlockClose = findUnclosedBlock(rest, style)

        if (hasTrailingCode(rest, style))
          code++
        else
          comments++
      }

      continue
    }

    code++
    inBlockClose = findUnclosedBlock(trimmed, style)
  }

  return { code, comments, blank, total: lines.length }
}

function dirGroupOf(file: string, baseDir?: string): string {
  const rel = baseDir === undefined ? file : relative(baseDir, file)
  const slash = rel.indexOf('/')

  return slash === -1 ? '.' : rel.slice(0, slash)
}

export async function analyzeStats(
  paths: readonly string[],
  cwd: string,
  options: { byDir?: boolean } = {},
): Promise<StatsReport> {
  for (const input of paths) {
    const abs = resolve(cwd, input)
    const stat = statSync(abs, { throwIfNoEntry: false })

    if (stat === undefined)
      badUsage(`path not found: ${input}`)

    const rel = relative(cwd, abs)

    if (rel === '..' || rel.startsWith('../'))
      badUsage(`path outside workspace: ${input}`)
  }

  let baseDir: string | undefined

  if (options.byDir === true && paths.length === 1) {
    const single = resolve(cwd, paths[0]!)

    if (statSync(single, { throwIfNoEntry: false })?.isDirectory() === true) {
      const relBase = relative(cwd, single)

      baseDir = relBase === '' || relBase === '.' ? undefined : relBase
    }
  }

  const files = await listFiles(paths, cwd)
  const byGroup = new Map<string, StatsGroup>()
  const totals = { files: 0, code: 0, comments: 0, blank: 0, total: 0 }

  await Promise.all(files.map(async (file) => {
    const text = await readText(join(cwd, file))

    if (text === undefined)
      return

    const lang = languageOf(file)
    const counts = countLines(text, lang.style)
    const name = options.byDir === true ? dirGroupOf(file, baseDir) : lang.name
    const existing = byGroup.get(name) ?? { name, files: 0, code: 0, comments: 0, blank: 0, total: 0 }

    existing.files++
    existing.code += counts.code
    existing.comments += counts.comments
    existing.blank += counts.blank
    existing.total += counts.total
    byGroup.set(name, existing)

    totals.files++
    totals.code += counts.code
    totals.comments += counts.comments
    totals.blank += counts.blank
    totals.total += counts.total
  }))

  const groups = [...byGroup.values()].sort((a, b) => b.code - a.code || b.total - a.total || a.name.localeCompare(b.name))

  return { totals, groups }
}

export async function stats(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    exits: EXITS,
    positionals: ['[path...]'],
    replaces: 'wc -l, cloc and tokei',
    examples: [
      ['src stats', 'lines of code by language across the repository'],
      ['src stats --by-dir --top 10', 'top 10 folders by lines of code'],
      ['src loc packages/code --json', 'JSON line counts for a folder'],
    ],
  })

  useMaxSize(values['max-size'])

  const top = values.top === undefined ? undefined : wholeNumber(values.top, 'top', 0, 1)
  const byDir = values['by-dir'] === true
  const cwd = process.cwd()
  const report = await analyzeStats(positionals, cwd, { byDir })

  if (report.totals.files === 0)
    fail('no readable text files found', 1)

  const shownGroups = top === undefined ? report.groups : report.groups.slice(0, top)
  const remaining = report.groups.length - shownGroups.length

  if (values.json === true) {
    printJson({ totals: report.totals, groups: shownGroups })

    return 0
  }

  const label = byDir ? 'folder' : 'language'
  const labelRole = role('label', process.stdout)
  const pathRole = role('path', process.stdout)
  const rows: string[][] = [
    [label, 'files', 'code', 'comments', 'blank', 'total'],
    ...shownGroups.map(group => [
      byDir ? pathRole(group.name) : group.name,
      String(group.files),
      String(group.code),
      String(group.comments),
      String(group.blank),
      String(group.total),
    ]),
    [
      labelRole('Total'),
      String(report.totals.files),
      String(report.totals.code),
      String(report.totals.comments),
      String(report.totals.blank),
      String(report.totals.total),
    ],
  ]

  printHeader('stats', `${positionals.length === 0 ? basename(cwd) : positionals.join(', ')} · by ${label}`)
  console.log(table(rows, { header: true, align: ['left', 'right', 'right', 'right', 'right', 'right'] }))

  if (remaining > 0)
    console.log(`… ${remaining} more ${remaining === 1 ? label : `${label}s`} (pass --top ${report.groups.length} or omit --top for all)`)

  return 0
}
