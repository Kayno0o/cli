import type { Mark, Role, Status } from './theme'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createColors } from '@kaynooo/utils/tools/colors'
import { outputMode } from './mode'
import { activeTheme, gradientAt, tinted } from './theme'

export type Colors = ReturnType<typeof createColors>

export type { Mark, Role, Status }

// The word each mark prints as off a terminal, so a log stays greppable whatever the theme draws on one.
const MARK_WORDS: Record<Mark, string> = { ok: 'ok:', warn: 'warning:', problem: 'error:', note: 'note:', plan: 'would:' }

// A terminal that draws in place: not a log or a pipe, not an agent that reads text and no drawing, nor a run that KIT_MODE says is CI or a pipe, and not asked for plain output by `NO_COLOR` or a dumb `TERM`.
export function takesControlCodes(stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  return stream.isTTY === true && (env.NO_COLOR === undefined || env.NO_COLOR === '') && env.NODE_DISABLE_COLORS === undefined && env.TERM !== 'dumb' && outputMode(stream, env) === 'terminal'
}

// Colours that write escapes only to a stream taking control codes.
export function paint(stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): Colors {
  const effective = env.NO_COLOR === '' ? { ...env, NO_COLOR: undefined } : env

  return createColors({ stream: { isTTY: takesControlCodes(stream, env) }, env: effective })
}

// `✓ text` on a terminal, `ok: text` elsewhere; `detail` follows in the theme's muted label colour.
export function marked(mark: Mark, text: string, stream: { isTTY?: boolean }, detail?: string, env: Record<string, string | undefined> = process.env): string {
  const colors = paint(stream, env)

  if (!takesControlCodes(stream, env))
    return `${MARK_WORDS[mark]} ${text}${detail === undefined ? '' : ` ${detail}`}`

  const { theme } = activeTheme()
  const head = tinted(colors.bold, theme.colors[mark], env)(theme.glyphs[mark])
  const tail = detail === undefined ? '' : ` ${tinted(colors, theme.colors.label, env)(detail)}`

  return `${head} ${text}${tail}`
}

// Writes a line to stderr without Bun's `console.error` red tint on a TTY.
export function writeErr(text = ''): void {
  process.stderr.write(`${text}\n`)
}

export function ok(text: string, detail?: string): void {
  console.log(marked('ok', text, process.stdout, detail))
}

export function note(text: string, detail?: string): void {
  console.log(marked('note', text, process.stdout, detail))
}

export function warn(text: string, detail?: string): void {
  writeErr(marked('warn', text, process.stderr, detail))
}

export function problem(text: string, detail?: string): void {
  writeErr(marked('problem', text, process.stderr, detail))
}

// `role('id', process.stdout)('#49')`: plain text on a stream that takes no control codes; a mark or status name tints with its own colour (`role('ok', stream)`).
export function role(name: Role | Mark | Status, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): (text: string) => string {
  const colors = paint(stream, env)

  return takesControlCodes(stream, env) ? tinted(colors, activeTheme().theme.colors[name], env) : colors
}

// The words CI services report each status by.
const STATUS_WORDS: Record<Status, string[]> = {
  passed: ['passed', 'success', 'succeeded', 'ok'],
  failed: ['failed', 'failure', 'error', 'errored'],
  running: ['running', 'in_progress', 'started', 'holding'],
  queued: ['queued', 'waiting', 'pending', 'created', 'blocked', 'scheduled'],
  skipped: ['skipped', 'cancelled', 'canceled', 'manual'],
}

const STATUS_OF = new Map(Object.entries(STATUS_WORDS).flatMap(([status, words]) => words.map(word => [word, status as Status])))

// The status a word such as `success` or `in_progress` stands for, undefined for one it does not know.
export function statusOf(word: string): Status | undefined {
  return STATUS_OF.get(word.toLowerCase())
}

// `✓ success` in green, `✗ failure` in red, `● running`, `○ waiting` or `- skipped` on a terminal; the word alone elsewhere, and a word of no known status as given.
export function badge(word: string, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): string {
  const status = statusOf(word)

  if (status === undefined || !takesControlCodes(stream, env))
    return word

  const { theme } = activeTheme()

  return tinted(paint(stream, env), theme.colors[status], env)(`${theme.glyphs[status]} ${word}`)
}

const GRAPHEMES = new Intl.Segmenter()

// The text with each character on the theme's gradient at its own place, the first on its first end and the last on its second; in the accent where the theme has no gradient, and as it is off a terminal.
export function gradientText(text: string, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): string {
  const colors = paint(stream, env)
  const { theme } = activeTheme()
  const chars = Array.from(GRAPHEMES.segment(text), ({ segment }) => segment)

  return chars.map((char, index) => char.trim() === '' ? char : tinted(colors, gradientAt(theme, chars.length <= 1 ? 0 : index / (chars.length - 1)) ?? theme.colors.accent, env)(char)).join('')
}

// `▸ check · cli · 4 steps` with the bin bold (or in the colour the theme pins to it) and the context in the muted label colour; empty off a terminal, where a log has no use for it.
export function header(bin: string, context: string | undefined, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): string {
  if (!takesControlCodes(stream, env))
    return ''

  const colors = paint(stream, env)
  const { theme } = activeTheme()
  const lead = `${theme.glyphs.head} ${bin}`
  const rest = context === undefined ? '' : tinted(colors, theme.colors.label, env)(` · ${context}`)
  const pinned = theme.bins[bin]

  if (pinned === undefined)
    return `${colors.bold(lead)}${rest}`

  const accent = tinted(typeof pinned === 'string' && pinned.split(' ').includes('bold') ? colors : colors.bold, pinned, env)

  return `${accent(lead)}${rest}`
}

// A clickable OSC 8 link on a terminal; elsewhere `text (url)`, or the text alone when it is the url.
export function link(text: string, url: string, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): string {
  if (takesControlCodes(stream, env))
    return `\x1B]8;;${url}\x1B\\${text}\x1B]8;;\x1B\\`

  return text === url ? text : `${text} (${url})`
}

// Prints the `header()` line on a terminal, the first line of a command that lists or reports; nothing elsewhere.
export function printHeader(bin: string, context?: string, stream: { isTTY?: boolean } = process.stdout, env: Record<string, string | undefined> = process.env): void {
  const line = header(bin, context, stream, env)

  if (line !== '')
    console.log(line)
}

// `title  3  ───────` as an inline ledger rule on a terminal (tinted in `tone` when given, else bold title, muted count and hairline rule); `title (3)` or `title` elsewhere.
export function section(title: string, count: number | undefined, stream: { isTTY?: boolean, columns?: number } = process.stdout, env: Record<string, string | undefined> = process.env, tone?: Role | Mark | Status): string {
  if (!takesControlCodes(stream, env))
    return count === undefined ? title : `${title} (${count})`

  const colors = paint(stream, env)
  const { theme } = activeTheme()
  const width = Math.min(stream.columns ?? 60, 100)
  const visible = count === undefined ? `${title}  ` : `${title}  ${count}  `
  const ruleText = theme.glyphs.rule.repeat(Math.max(3, width - Bun.stringWidth(visible)))
  const head = tone === undefined ? colors.bold(title) : tinted(colors.bold, theme.colors[tone], env)(title)
  const rule = tinted(colors, tone === undefined ? theme.colors.hairline : theme.colors[tone], env)(ruleText)

  if (count === undefined)
    return `${head}  ${rule}`

  return `${head}  ${tinted(colors, theme.colors.label, env)(String(count))}  ${rule}`
}

// The text as a clickable link on a terminal, underlined so it reads as one, and as it is anywhere else, for a cell whose url a log has no use for.
export function hyperlink(text: string, url: string, stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): string {
  return takesControlCodes(stream, env) ? paint(stream, env).underline(link(text, url, stream, env)) : text
}

// A path as a link that opens the file, relative paths taken from `from`.
export function fileLink(text: string, path: string, stream: { isTTY?: boolean }, from = process.cwd(), env: Record<string, string | undefined> = process.env): string {
  return hyperlink(text, pathToFileURL(resolve(from, path)).href, stream, env)
}
