import type { Theme } from './theme'
import { escapeControls } from '@kaynooo/cli-kit'

interface Language {
  // What starts a comment that runs to the end of the line.
  line: string[]
  block?: [open: string, close: string]
  quotes: string
  keywords: Set<string>
  // A name at the start of a line followed by the match, drawn as a key: a yaml mapping, a toml or ini setting.
  key?: RegExp
  // Whether the first word of a command, and a flag, are drawn as such: a shell.
  commands?: boolean
  // Whether a quoted string followed by a colon is a key.
  quotedKeys?: boolean
  // A whole line drawn as a heading, such as an ini or toml section.
  section?: RegExp
  // Whether keywords match regardless of case (SQL, Dockerfile).
  caseInsensitive?: boolean
}

const WORD_Y = /[\w$-]+/y
const NUMBER_Y = /0x[\da-f_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?/iy
const AFTER_KEY = /^\s*:/
const YAML_KEY = /^(\s*(?:- )?)([\w.\-/]+)(?=:(?:\s|$))/
const SETTING_KEY = /^(\s*)([\w.-]+)(?=\s*[=:])/
const SECTION = /^\s*\[.*\]\s*$/
const FLAG_Y = /--?[a-z][\w-]*/iy
const COMMAND_END = /[|&;(]\s*$/
const PROMPT = /^\s*(?:[$>]\s*)?$/
const TRAILING_NEWLINE = /\n$/
const LEADING_DOT = /^\./
const TRIPLE_QUOTES = ['"""', '\'\'\'']

function isWordStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
}

function isWordCharCode(code: number): boolean {
  return isWordStartCode(code) || (code >= 48 && code <= 57)
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function words(list: string): Set<string> {
  return new Set(list.split(' '))
}

const SLASHES: Pick<Language, 'line' | 'block'> = { line: ['//'], block: ['/*', '*/'] }
const HASH: Pick<Language, 'line'> = { line: ['#'] }
const CONSTANTS = 'true false null undefined NaN Infinity'

const C_LIKE = 'if else for while do switch case default break continue return throw try catch finally new delete typeof instanceof in of void yield await async static public private protected readonly abstract extends implements super this'
const SCRIPT = `${C_LIKE} const let var function class import export from as type interface enum namespace declare satisfies keyof is get set ${CONSTANTS}`

const LANGUAGES = {
  script: { ...SLASHES, quotes: '"\'`', keywords: words(SCRIPT) },
  json: { line: [], quotes: '"', keywords: words('true false null'), quotedKeys: true },
  jsonc: { ...SLASHES, quotes: '"', keywords: words('true false null'), quotedKeys: true },
  python: { ...HASH, quotes: '"\'', keywords: words('def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield async await global nonlocal del assert None True False self') },
  shell: { ...HASH, commands: true, quotes: '"\'`', keywords: words('if then else elif fi for while until do done case esac in function return exit local export set unset source alias echo cd end switch begin and or not') },
  yaml: { ...HASH, quotes: '"\'', keywords: words('true false null yes no'), key: YAML_KEY, quotedKeys: true },
  toml: { ...HASH, quotes: '"\'', keywords: words('true false'), key: SETTING_KEY, section: SECTION },
  ini: { line: ['#', ';'], quotes: '"\'', keywords: words('true false yes no on off'), key: SETTING_KEY, section: SECTION },
  css: { line: [], block: ['/*', '*/'], quotes: '"\'', keywords: words('important inherit initial unset auto none') },
  html: { line: [], block: ['<!--', '-->'], quotes: '"\'', keywords: words('') },
  sql: { line: ['--'], block: ['/*', '*/'], quotes: '"\'`', caseInsensitive: true, keywords: words('select from where and or not insert into values update set delete create alter drop table index view join left right inner outer full on group by order having limit offset as distinct union all null is in like between case when then else end primary key foreign references default unique with returning true false') },
  rust: { ...SLASHES, quotes: '"', keywords: words('fn let mut const static struct enum impl trait pub use mod crate self super if else match for while loop break continue return as in ref move async await dyn where type unsafe true false None Some Ok Err') },
  go: { ...SLASHES, quotes: '"\'`', keywords: words('func var const type struct interface map chan package import if else for range switch case default break continue return go defer select fallthrough goto nil true false') },
  php: { ...SLASHES, line: ['//', '#'], quotes: '"\'', keywords: words(`${C_LIKE} function class interface trait namespace use public private protected static final echo array fn match list isset empty require include require_once include_once true false null`) },
  java: { ...SLASHES, quotes: '"\'', keywords: words(`${C_LIKE} class interface enum package import final void int long double float boolean char byte short true false null var record`) },
  c: { ...SLASHES, quotes: '"\'', keywords: words(`${C_LIKE} struct union typedef enum const volatile extern sizeof void int long double float char short unsigned signed auto register inline static include define ifdef ifndef endif pragma true false NULL nullptr class template typename namespace using bool`) },
  ruby: { ...HASH, quotes: '"\'', keywords: words('def end class module if elsif else unless while until for in do begin rescue ensure return yield self nil true false and or not require require_relative include extend attr_accessor attr_reader puts then case when') },
  lua: { line: ['--'], quotes: '"\'', keywords: words('function end if then else elseif for while do repeat until return local break in and or not nil true false') },
  dockerfile: { ...HASH, quotes: '"\'', caseInsensitive: true, keywords: words('from run cmd label expose env add copy entrypoint volume user workdir arg onbuild stopsignal healthcheck shell as') },
  makefile: { ...HASH, quotes: '"\'', keywords: words('ifeq ifneq ifdef ifndef else endif include define endef export') },
} satisfies Record<string, Language>

export type Name = keyof typeof LANGUAGES

// The extensions, file names and code block names each language goes by.
const ALIASES: Record<Name, string[]> = {
  script: ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'typescript', 'javascript', 'vue', 'svelte'],
  json: ['json', 'jsonl', 'ndjson'],
  jsonc: ['jsonc', 'json5'],
  python: ['py', 'python'],
  shell: ['sh', 'bash', 'zsh', 'fish', 'shell', 'console'],
  yaml: ['yml', 'yaml'],
  toml: ['toml'],
  ini: ['ini', 'conf', 'cfg', 'properties', 'editorconfig'],
  css: ['css', 'scss', 'less'],
  html: ['html', 'htm', 'xml', 'svg'],
  sql: ['sql'],
  rust: ['rs', 'rust'],
  go: ['go', 'golang'],
  php: ['php'],
  java: ['java', 'kt', 'kts', 'cs', 'swift', 'dart', 'scala'],
  c: ['c', 'h', 'cpp', 'cc', 'hpp', 'cxx'],
  ruby: ['rb', 'ruby'],
  lua: ['lua'],
  dockerfile: ['dockerfile', 'containerfile'],
  makefile: ['makefile', 'mk', 'just', 'justfile'],
}

const BY_NAME = new Map(Object.entries(ALIASES).flatMap(([name, aliases]) => aliases.map(alias => [alias, name as Name])))

const EXTENSION = /\.([^./]+)$/
const BASENAME = /[^/]*$/

// The language a code block's info string or a file name stands for, undefined for one view does not know.
export function languageOf(nameOrPath: string): Name | undefined {
  const base = (BASENAME.exec(nameOrPath)?.[0] ?? '').toLowerCase()
  const extension = EXTENSION.exec(base)?.[1]

  return BY_NAME.get(extension ?? base) ?? BY_NAME.get(base.replace(LEADING_DOT, ''))
}

type Paint = (text: string) => string

// A token painted a line at a time, so a colour never runs over the bar or the gutter in front of the next line.
function paintLines(text: string, paint: Paint): string {
  return text.split('\n').map(line => line === '' ? line : paint(line)).join('\n')
}

function stringEnd(source: string, start: number, quote: string): number {
  const triple = TRIPLE_QUOTES.find(each => source.startsWith(each, start))
  const multiline = quote === '`' || triple !== undefined
  const closer = triple ?? quote
  let at = start + closer.length

  while (at < source.length) {
    const char = source.charAt(at)

    if (char === '\\') {
      at += 2
    }
    else if (source.startsWith(closer, at)) {
      return at + closer.length
    }
    else if (char === '\n' && !multiline) {
      return at
    }
    else {
      at++
    }
  }

  return source.length
}

// The line starts of a key, a setting or a section, drawn before the rest of the line is read as code.
function lineLead(line: string, language: Language, theme: Theme): { done: string, rest: string } {
  if (language.section?.test(line) === true)
    return { done: theme.heading(line), rest: '' }

  const match = language.key?.exec(line)

  if (match === null || match === undefined)
    return { done: '', rest: line }

  return { done: `${match[1] ?? ''}${theme.accent(match[2] ?? '')}`, rest: line.slice(match[0].length) }
}

// The source with comments, strings, numbers, keywords and keys in the roles of the other CLIs; text it does not recognise stays as it is.
export function highlight(source: string, name: Name, theme: Theme): string {
  const language: Language = LANGUAGES[name]
  const text = source.includes('\r') ? source.replaceAll('\r\n', '\n') : source
  const len = text.length
  const hasLineLead = language.key !== undefined || language.section !== undefined
  const lineComments = language.line
  const blockComment = language.block
  const quotes = language.quotes
  const hasCommands = language.commands === true
  const quotedKeys = language.quotedKeys === true
  const caseInsensitive = language.caseInsensitive === true
  const keywords = language.keywords
  let out = ''
  let plainStart = 0
  let at = 0

  const flush = (end: number): void => {
    if (end > plainStart)
      out += text.slice(plainStart, end)
  }

  while (at < len) {
    if (hasLineLead && (at === 0 || text.charCodeAt(at - 1) === 10)) {
      const lineEnd = text.indexOf('\n', at)
      const line = text.slice(at, lineEnd === -1 ? len : lineEnd)
      const { done, rest } = lineLead(line, language, theme)

      if (done !== '') {
        flush(at)
        out += done
        at += line.length - rest.length
        plainStart = at

        continue
      }
    }

    const code = text.charCodeAt(at)
    let matchedLineComment = false

    for (const marker of lineComments) {
      if (text.startsWith(marker, at)) {
        matchedLineComment = true

        break
      }
    }

    if (matchedLineComment) {
      flush(at)

      const end = text.indexOf('\n', at)
      const stop = end === -1 ? len : end

      out += paintLines(text.slice(at, stop), theme.dim)
      at = stop
      plainStart = at

      continue
    }

    if (blockComment !== undefined && text.startsWith(blockComment[0], at)) {
      flush(at)

      const end = text.indexOf(blockComment[1], at + blockComment[0].length)
      const stop = end === -1 ? len : end + blockComment[1].length

      out += paintLines(text.slice(at, stop), theme.dim)
      at = stop
      plainStart = at

      continue
    }

    if ((code === 34 || code === 39 || code === 96) && quotes.includes(text[at]!)) {
      flush(at)

      const stop = stringEnd(text, at, text[at]!)
      const lineEnd = quotedKeys ? text.indexOf('\n', stop) : -1
      const isKey = quotedKeys && AFTER_KEY.test(text.slice(stop, lineEnd === -1 ? undefined : lineEnd))

      out += paintLines(text.slice(at, stop), isKey ? theme.accent : theme.string)
      at = stop
      plainStart = at

      continue
    }

    if (isDigitCode(code) && (at === 0 || !isWordCharCode(text.charCodeAt(at - 1)))) {
      NUMBER_Y.lastIndex = at

      const number = NUMBER_Y.exec(text)?.[0] ?? text[at]!

      flush(at)
      out += theme.number(number)
      at += number.length
      plainStart = at

      continue
    }

    if (hasCommands && code === 45 && (at === 0 || isSpaceCode(text.charCodeAt(at - 1)))) {
      FLAG_Y.lastIndex = at

      const flag = FLAG_Y.exec(text)?.[0]

      if (flag !== undefined) {
        flush(at)
        out += theme.number(flag)
        at += flag.length
        plainStart = at

        continue
      }
    }

    if (isWordStartCode(code)) {
      WORD_Y.lastIndex = at

      const word = WORD_Y.exec(text)?.[0] ?? text[at]!
      const lookup = caseInsensitive ? word.toLowerCase() : word

      if (keywords.has(lookup)) {
        flush(at)
        out += theme.keyword(word)
        at += word.length
        plainStart = at

        continue
      }

      if (hasCommands && !word.startsWith('$')) {
        const before = text.slice(text.lastIndexOf('\n', at - 1) + 1, at)

        if (PROMPT.test(before) || COMMAND_END.test(before)) {
          flush(at)
          out += theme.accent(word)
          at += word.length
          plainStart = at

          continue
        }
      }

      at += word.length

      continue
    }

    at++
  }

  flush(len)

  return out
}

// The code behind a gutter of line numbers on a terminal; a `lineNumbers` of false leaves it bare.
export function renderCode(source: string, name: Name | undefined, theme: Theme, lineNumbers: boolean, startLine = 1): string {
  const text = escapeControls(source.replaceAll('\r\n', '\n')).replace(TRAILING_NEWLINE, '')
  const shown = name === undefined ? text : highlight(text, name, theme)

  if (!lineNumbers)
    return `${shown}\n`

  const lines = shown.split('\n')
  const digits = String(startLine + lines.length - 1).length

  return `${lines.map((line, index) => `${theme.dim(`${String(startLine + index).padStart(digits)} │`)} ${line}`.trimEnd()).join('\n')}\n`
}
