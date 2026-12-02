import { existsSync, readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

// The order make itself reads them in.
export const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile']

// A rule line, one target or several (`patch minor major:`); a variable set with `:=` or `::=` is not one. The rest of the line is read to tell a file target from a command.
const TARGET = /^([\w-]+(?:[ \t]+[\w-]+)*)[ \t]*::?(?!:?=)(.*)$/gm
// A .PHONY line and the lines a trailing backslash continues it over.
const PHONY_LINE = /^\.PHONY:((?:.*\\\n)*.*)$/gm
// A multi-line variable, whose text is not rules.
const DEFINE_BLOCK = /^define\b.*\n(?:.*\n)*?endef\b.*$/gm
const DEFINE_START = /^define\b/
const DEFINE_END = /^endef\b/
const BLANKS = /\s+/
const CONTINUATION = /\\\n/g
const EXTRA_BLANK_LINES = /\n\s*\n\s*\n/g
const LEADING_BLANK_LINES = /^\s*\n/
const TRAILING_WHITESPACE = /\s+$/
const LEADING_HASHES = /^#*/
// An `include`, `-include` or `sinclude` directive and the files it names.
const INCLUDE = /^(?:-|s)?include[ \t]+([^#]+)/
const GLOB_CHARS = /[*?[]/
// A prerequisite that is a path or a file name, so the target builds a file.
const FILE_LIKE = /[./]/
const PLACEHOLDER = '\0phony\0'

export interface MakefileTarget {
  name: string
  doc: string | null
}

// The makefile with each included file put in place of its directive, as make reads it: paths go from the folder make runs in, and a missing file (one named by a variable among them) or one already read is skipped.
export function withIncludes(source: string, dir: string, seen: Set<string>): string {
  return source.split('\n').map((line) => {
    const match = INCLUDE.exec(line)

    if (!match)
      return line

    const paths = match[1]!.trim().split(BLANKS).flatMap(path => GLOB_CHARS.test(path) ? [...new Bun.Glob(path).scanSync({ cwd: dir })].sort() : [path])
    const files = paths.map(path => resolvePath(dir, path)).filter(file => !seen.has(file) && existsSync(file))

    return files.map((file) => {
      seen.add(file)

      return withIncludes(readFileSync(file, 'utf-8'), dir, seen)
    }).join('\n')
  }).join('\n')
}

function isRuleLine(rule: string): number {
  const colon = rule.indexOf(':')

  if (colon === -1)
    return -1

  const assignment = rule[colon + 1] === '=' || rule.slice(colon + 1).startsWith(':=') || rule.slice(0, colon).includes('=')

  return assignment ? -1 : colon
}

// Targets of the makefile, read from its text rather than from `make --print-data-base`: the database drops the `##` comments a target is documented with, and gives no body to preview.
// A target is documented either by a trailing `## doc` or by a `## doc` line right above it, the two conventions found in the wild.
export function makefileTargets(source: string): MakefileTarget[] {
  const found = new Map<string, string | null>()
  let pending: string | null = null
  let inDefine = false

  for (const line of source.split('\n')) {
    if (inDefine) {
      if (DEFINE_END.test(line))
        inDefine = false

      continue
    }

    if (DEFINE_START.test(line)) {
      inDefine = true
      pending = null

      continue
    }

    // Recipe bodies, which only the preview cares about.
    if (line.startsWith('\t'))
      continue

    const [rule = '', ...rest] = line.split('#')
    const comment = rest.join('#').replace(LEADING_HASHES, '').trim() || null

    if (rule.trim() === '') {
      pending = line.startsWith('##') ? comment : null

      continue
    }

    const colon = isRuleLine(rule)

    // Anything but a rule: a variable, a conditional, a directive.
    if (colon === -1) {
      pending = null

      continue
    }

    const doc = comment ?? pending

    for (const name of rule.slice(0, colon).trim().split(BLANKS)) {
      // Special targets (`.PHONY`), pattern rules and anything still holding a variable are not things to run.
      if (name.startsWith('.') || name.includes('%') || name.includes('$'))
        continue

      // First definition wins, the way make itself takes the first recipe it sees.
      if (!found.has(name))
        found.set(name, doc)
    }

    pending = null
  }

  return [...found].map(([name, doc]) => ({ name, doc }))
}

// The rule and its body, make having no `just --show` of its own.
export function showMakefileTarget(source: string, target: string): string {
  const lines = source.split('\n')
  let inDefine = false
  let start = -1

  // The same reading as `makefileTargets`, so a rule declaring several targets at once is found by any of them.
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!

    if (inDefine) {
      if (DEFINE_END.test(line))
        inDefine = false

      continue
    }

    if (DEFINE_START.test(line)) {
      inDefine = true

      continue
    }

    if (line.startsWith('\t'))
      continue

    const hash = line.indexOf('#')
    const rule = hash === -1 ? line : line.slice(0, hash)
    const colon = isRuleLine(rule)

    if (colon !== -1 && rule.slice(0, colon).trim().split(BLANKS).includes(target)) {
      start = index

      break
    }
  }

  if (start === -1)
    return target

  let end = start + 1

  while (end < lines.length && (lines[end]!.startsWith('\t') || lines[end]!.trim() === ''))
    end++

  return lines.slice(start, end).join('\n').trimEnd()
}

// Declares every command target .PHONY in one sorted line where the first declaration stood (at the top when none did), keeping what was declared, and collapses runs of blank lines. A target that `exists` finds as a file or that depends on files is left out, as phony would rebuild it every time.
export function declarePhony(content: string, exists: (name: string) => boolean = () => false): { content: string, targets: string[] } {
  const declared = Array.from(content.matchAll(PHONY_LINE), match => match[1]!.replace(CONTINUATION, ' ').split(BLANKS)).flat().filter(name => name !== '')
  const found = Array.from(content.replace(DEFINE_BLOCK, '').matchAll(TARGET), match => ({ names: match[1]!.split(BLANKS), deps: match[2]! }))
    .filter(({ deps }) => !FILE_LIKE.test(deps))
    .flatMap(({ names }) => names)
    .filter(name => !exists(name))
  const targets = [...new Set([...declared, ...found])].sort((a, b) => a.localeCompare(b))

  let isFirst = true
  const body = content
    .replace(PHONY_LINE, () => {
      const kept = isFirst ? PLACEHOLDER : ''

      isFirst = false

      return kept
    })
    .replace(EXTRA_BLANK_LINES, '\n\n')
    .replace(LEADING_BLANK_LINES, '')

  const line = targets.length === 0 ? '' : `.PHONY: ${targets.join(' ')}`
  const fixed = body.includes(PLACEHOLDER) || line === '' ? body.replace(PLACEHOLDER, () => line) : `${line}\n\n${body}`

  return { content: fixed.replace(LEADING_BLANK_LINES, '').replace(TRAILING_WHITESPACE, '\n'), targets }
}
