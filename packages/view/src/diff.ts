import type { Name } from './code'
import type { Theme } from './theme'
import { escapeControls, stripAnsi } from '@kaynooo/cli-kit'
import { highlight, languageOf } from './code'

const TRAILING_NEWLINE = /\n$/
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(.*)$/
const FILE_HEADER = /^diff --git a\/(.*) b\/(.*)$/
const NEW_FILE = /^\+\+\+ (?:b\/)?([^\t]*)/
const COMMIT = /^(commit )([0-9a-f]{7,40})(.*)$/
const HUNK_LINE = new Set([' ', '+', '-', '\\'])
const MARKERS = /^(?:--- |\+\+\+ )/
// The colours git writes into a diff; any other escape sequence belongs to the content and is shown.
// eslint-disable-next-line no-control-regex -- escape sequences are what it matches
const GIT_COLOR = /\x1B\[[\d;]*m/g
const META = /^(?:index |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files |GIT binary patch)/
const COMMIT_META = /^(?:Author|Date|Merge|AuthorDate|Commit|CommitDate):/
const WORD_CHAR = /\w/
// The SGR codes ending a style, for the pair of a colour or an emphasis.
const CLOSING = new Set(['0', '22', '23', '24', '27', '29', '39', '49'])

interface Content {
  mark: '+' | '-'
  text: string
  language: Name | undefined
}

// Whether the text is a diff, a `git log -p` or a `git show`, by its first line.
export function looksLikeDiff(text: string): boolean {
  const first = stripAnsi(text).split('\n').find(line => line.trim() !== '') ?? ''

  return first.startsWith('diff --git ') || first.startsWith('--- ') || first.startsWith('@@ ') || first.startsWith('Index: ') || COMMIT.test(first)
}

// Which characters of each text differ at word granularity, undefined when they share too little to be an edit of one another.
function changedChars(a: string, b: string): [Uint8Array, Uint8Array] | undefined {
  const chunks = Bun.diff.words(a, b)
  const changedLeft = new Uint8Array(a.length)
  const changedRight = new Uint8Array(b.length)
  let shared = false
  let unchanged = 0
  let leftPos = 0
  let rightPos = 0

  for (const chunk of chunks) {
    const length = chunk.value.length

    if (chunk.removed) {
      changedLeft.fill(1, leftPos, leftPos + length)
      leftPos += length
    }
    else if (chunk.added) {
      changedRight.fill(1, rightPos, rightPos + length)
      rightPos += length
    }
    else {
      shared ||= WORD_CHAR.test(chunk.value)
      unchanged += length
      leftPos += length
      rightPos += length
    }
  }

  return shared && unchanged * 4 >= Math.max(a.length, b.length) ? [changedLeft, changedRight] : undefined
}

// The line coloured as an added or removed one, its code highlighted in the file's language and the changed characters emphasised; an uncoloured stretch keeps the line's colour.
function paintContent({ mark, text, language }: Content, theme: Theme, changed: Uint8Array | undefined): string {
  const tone = mark === '+' ? theme.added : theme.removed
  const code = text.slice(1)
  const source = language === undefined ? code : highlight(code, language, theme)
  let out = ''
  let pendingUnstyled: string = mark
  let style = ''
  let plainPos = 0

  const emitStyled = (segment: string, activeStyle: string, isChanged: boolean): void => {
    if (segment === '')
      return

    if (activeStyle === '' && !isChanged) {
      pendingUnstyled += segment

      return
    }

    if (pendingUnstyled !== '') {
      out += tone(pendingUnstyled)
      pendingUnstyled = ''
    }

    const shown = activeStyle === '' ? tone(segment) : `${activeStyle}${segment}\x1B[0m`

    out += isChanged ? theme.changed(shown) : shown
  }

  const emitPlain = (segment: string, activeStyle: string): void => {
    if (segment === '')
      return

    if (changed === undefined) {
      emitStyled(segment, activeStyle, false)
      plainPos += segment.length

      return
    }

    let offset = 0
    const total = segment.length

    while (offset < total) {
      const isChanged = changed[plainPos + offset] === 1
      let end = offset + 1

      while (end < total && (changed[plainPos + end] === 1) === isChanged)
        end++

      emitStyled(segment.slice(offset, end), activeStyle, isChanged)
      offset = end
    }

    plainPos += total
  }

  let from = 0
  let esc = source.indexOf('\x1B[')

  while (esc !== -1) {
    const end = source.indexOf('m', esc + 2)

    if (end === -1)
      break

    if (esc > from)
      emitPlain(source.slice(from, esc), style)

    const code = source.slice(esc + 2, end)

    style = CLOSING.has(code) ? '' : style + source.slice(esc, end + 1)
    from = end + 1
    esc = source.indexOf('\x1B[', from)
  }

  if (from < source.length)
    emitPlain(source.slice(from), style)

  if (pendingUnstyled !== '')
    out += tone(pendingUnstyled)

  return out
}

// The diff coloured with the roles of the other CLIs: file names, hunk ranges, added and removed lines. A hunk's line counts tell its `--- ` content lines from the file headers.
export function renderDiff(text: string, theme: Theme): string {
  let oldLeft = 0
  let newLeft = 0
  let language: Name | undefined

  const lines = escapeControls(text.replace(GIT_COLOR, '').replaceAll('\r\n', '\n')).replace(TRAILING_NEWLINE, '').split('\n').map((line): string | Content => {
    // A line that cannot belong to a hunk means its counts were off, so the rest is read as headers again.
    if ((oldLeft > 0 || newLeft > 0) && line !== '' && !HUNK_LINE.has(line[0] ?? ''))
      oldLeft = newLeft = 0

    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0]

      if (mark === '+') {
        newLeft--

        return { mark, text: line, language }
      }

      if (mark === '-') {
        oldLeft--

        return { mark, text: line, language }
      }

      if (mark === '\\')
        return theme.dim(line)

      oldLeft--
      newLeft--

      return line
    }

    const hunk = HUNK.exec(line)

    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? 1)
      newLeft = Number(hunk[2] ?? 1)

      return `${theme.accent(line.slice(0, line.length - (hunk[3] ?? '').length))}${theme.dim(hunk[3] ?? '')}`
    }

    const file = FILE_HEADER.exec(line)

    if (file !== null) {
      language = languageOf(file[2] ?? '')

      return `${theme.dim('diff')} ${theme.bold(theme.path(file[2] ?? ''))}`
    }

    const commit = COMMIT.exec(line)

    if (commit !== null)
      return `${theme.dim(commit[1] ?? '')}${theme.id(commit[2] ?? '')}${theme.dim(commit[3] ?? '')}`

    const target = NEW_FILE.exec(line)?.[1]

    if (target !== undefined && target !== '/dev/null')
      language = languageOf(target)

    return MARKERS.test(line) || META.test(line) || COMMIT_META.test(line) ? theme.dim(line) : line
  })

  const changes = new Map<number, Uint8Array>()

  // A run of removed lines followed at once by a run of added ones: the first of each, the second of each..., are the same line edited.
  for (let at = 0; at < lines.length;) {
    const first = lines[at]
    const isRemoved = typeof first === 'object' && first.mark === '-'

    if (!isRemoved) {
      at++

      continue
    }

    let split = at

    while (typeof lines[split] === 'object' && (lines[split] as Content).mark === '-')
      split++

    let end = split

    while (typeof lines[end] === 'object' && (lines[end] as Content).mark === '+')
      end++

    for (let pair = 0; pair < Math.min(split - at, end - split); pair++) {
      const flags = changedChars((lines[at + pair] as Content).text.slice(1), (lines[split + pair] as Content).text.slice(1))

      if (flags !== undefined) {
        changes.set(at + pair, flags[0])
        changes.set(split + pair, flags[1])
      }
    }

    at = Math.max(end, at + 1)
  }

  return `${lines.map((line, index) => typeof line === 'string' ? line : paintContent(line, theme, changes.get(index))).join('\n')}\n`
}
