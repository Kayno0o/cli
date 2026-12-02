import type { EditKey, Line } from './picker/line'
import type { Colors } from './style'
import { readdirSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { earlierAnswers, rememberAnswer } from './answers'
import { fail } from './args'
import { textWidth, truncate } from './format'
import { stopJob } from './job'
import { isInteractive } from './mode'
import { editLine, endsKills, isEditKey, visible } from './picker/line'
import { rank } from './picker/score'
import { parseKeys } from './picker/state'
import { overwrite, rowsTaken, SYNC_END, SYNC_START } from './redraw'
import { paint } from './style'
import { activeTheme, tinted } from './theme'

// Choices drawn at once at most, the rest scrolled to.
const MAX_ROWS = 10

type Key = 'up' | 'down' | 'pageup' | 'pagedown' | 'home' | 'end' | 'enter' | 'cancel' | 'suspend' | 'tab' | EditKey | { text: string }
const PROMPT_KEYS: ReadonlySet<unknown> = new Set(['up', 'down', 'pageup', 'pagedown', 'home', 'end', 'enter', 'cancel', 'suspend', 'tab'])
// Completions listed under the line at most, the rest counted.
const MAX_LISTED = 12

type Outcome = 'enter' | 'cancel'
type State = 'asking' | Outcome

export interface Choice<T> {
  value: T
  label: string
  hint: string
}

// The ends a prompt reads keys from and draws on, the process's own by default.
export interface Terminal {
  stdin: Pick<NodeJS.ReadStream, 'setRawMode' | 'resume' | 'pause' | 'on' | 'off'> & { isTTY?: boolean }
  stderr: Pick<NodeJS.WriteStream, 'write' | 'columns' | 'rows'> & { isTTY?: boolean, on?: NodeJS.WriteStream['on'], off?: NodeJS.WriteStream['off'] }
  // Stops the process until the shell resumes it, what Ctrl+Z does; the process's own job by default, nothing on another terminal.
  stop?: () => void
}

export interface PromptSettings {
  // Shown under the error a prompt fails with off a terminal, such as `pass --yes`, so non-interactive callers always get a concrete flag or argument to pass.
  hint: string
  terminal?: Terminal
}

// The keys a chunk of terminal input holds that prompts read, through the picker's parser: what it has for filtering and marking rows is left out.
function readKeys(input: string, paste = { active: false }): Key[] {
  return parseKeys(input, paste).filter((key): key is Key => typeof key === 'object' ? 'text' in key : PROMPT_KEYS.has(key) || isEditKey(key))
}

// The columns left after `? question ` on the row it ends on, wrapped when wider than the terminal, the last column kept free.
function roomAfter(question: string, columns: number): number {
  return Math.max(columns - textWidth(`? ${question} `) % columns - 1, 1)
}

interface PromptPalette {
  accent: (text: string) => string
  ok: (text: string) => string
  problem: (text: string) => string
  muted: (text: string) => string
  hair: (text: string) => string
  bold: (text: string) => string
  inverse: (text: string) => string
}

function promptPalette(colors: Colors): PromptPalette {
  const { theme } = activeTheme()

  return {
    accent: tinted(colors, theme.colors.accent),
    ok: tinted(colors, theme.colors.ok),
    problem: tinted(colors, theme.colors.problem),
    muted: tinted(colors, theme.colors.label),
    hair: tinted(colors, theme.colors.hairline),
    bold: colors.bold,
    inverse: colors.inverse,
  }
}

// A line typed, cut around its caret to the room given, the caret drawn as the character under it reversed, or a muted block at the end.
function withCaret(colors: Colors, line: Line, room: number, dim = false): string {
  const palette = promptPalette(colors)
  const { before, at, after } = visible(line, room)
  const tone = dim ? palette.muted : (text: string) => text

  return `${tone(before)}${at === undefined ? palette.hair('█') : palette.inverse(at)}${tone(after)}`
}

export interface SelectSettings<T> extends PromptSettings {
  // The index of the choice the cursor starts on.
  initial?: number
  // The value of the choice the cursor starts on, winning over `initial` when a choice holds it.
  default?: T
}

// One choice among several, typing filtering them, the arrows moving and Enter picking; undefined once Escape or Ctrl+C cancels.
export async function select<T>(question: string, choices: Choice<T>[], { initial = 0, default: fallback, ...settings }: SelectSettings<T>): Promise<T | undefined> {
  const named = choices.findIndex(choice => choice.value === fallback)
  const list = new List(choices, fallback === undefined || named === -1 ? initial : named)
  const picked = await ask(question, settings, (colors, state, rows) => state === 'asking'
    ? [asking(colors, question, list.typed(colors, rows.columns, question), 'type to filter, enter picks'), ...list.rows(colors, rows, () => '')]
    : [answer(colors, question, state, list.current()?.label ?? '')], (key) => {
    if (key === 'enter')
      return list.current() === undefined ? undefined : 'enter'

    if (key === 'cancel')
      return 'cancel'

    list.press(key)

    return undefined
  })

  return picked ? list.current()?.value : undefined
}

export interface ChecklistSettings<T> extends PromptSettings {
  initial?: ReadonlySet<T>
  // How many choices Enter needs checked: on fewer, `pick at least N` shows under the list until the next key instead of answering.
  min?: number
  // What checking or unchecking `value` leaves checked, which may change other choices along; flips `value` alone by default.
  toggle?: (checked: ReadonlySet<T>, value: T) => ReadonlySet<T>
}

function flip<T>(checked: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(checked)

  if (!next.delete(value))
    next.add(value)

  return next
}

// Several choices, typing filtering them, Space checking or unchecking the one under the cursor and Enter accepting what is checked; undefined once cancelled.
export async function checklist<T>(question: string, choices: Choice<T>[], { initial = new Set(), min = 0, toggle = flip, ...settings }: ChecklistSettings<T>): Promise<ReadonlySet<T> | undefined> {
  const list = new List(choices, 0)
  let checked = initial
  let invalid: string | undefined
  const accepted = await ask(question, settings, (colors, state, rows) => {
    const palette = promptPalette(colors)

    return state === 'asking'
      ? [asking(colors, question, list.typed(colors, rows.columns, question), 'type to filter, space toggles, enter accepts'), ...list.rows(colors, rows, choice => checked.has(choice.value) ? `${palette.accent('◉')} ` : `${palette.hair('◯')} `), ...invalid === undefined ? [] : [`  ${palette.problem(invalid)}`]]
      : [answer(colors, question, state, choices.filter(choice => checked.has(choice.value)).map(choice => choice.label).join(', ') || 'none')]
  }, (key) => {
    if (key === 'cancel')
      return key

    invalid = undefined

    if (key === 'enter') {
      invalid = checked.size < min ? `pick at least ${min}` : undefined

      return invalid === undefined ? 'enter' : undefined
    }

    const current = list.current()

    if (typeof key === 'object' && key.text === ' ') {
      if (current !== undefined)
        checked = toggle(checked, current.value)

      return undefined
    }

    list.press(key)

    return undefined
  })

  return accepted ? checked : undefined
}

export interface ConfirmSettings extends PromptSettings {
  // What Enter answers; without one, Enter waits for y or n.
  default?: boolean
}

// A yes or no, y or n answering it and Enter taking the default; undefined once cancelled.
export async function confirm(question: string, { default: fallback, ...settings }: ConfirmSettings): Promise<boolean | undefined> {
  let answered = fallback
  const choices = { true: 'Y/n', false: 'y/N', undefined: 'y/n' }[String(fallback) as 'true' | 'false' | 'undefined']
  const accepted = await ask(question, settings, (colors, state) => [state === 'asking' ? asking(colors, question, '', choices) : answer(colors, question, state, answered ? 'yes' : 'no')], (key) => {
    if (key === 'cancel')
      return 'cancel'

    if (key === 'enter')
      return answered === undefined ? undefined : 'enter'

    const letter = typeof key === 'object' ? key.text.toLowerCase() : ''

    if (letter !== 'y' && letter !== 'n')
      return undefined

    answered = letter === 'y'

    return 'enter'
  })

  return accepted ? answered : undefined
}

export interface InputPromptSettings extends PromptSettings {
  // What an empty answer stands for, shown dimmed until something is typed.
  default?: string
  // Draws each character typed as `*`, for a password or a token.
  mask?: boolean
  // What is wrong with the answer, shown under it until Enter is pressed on one it takes; undefined takes it.
  validate?: (value: string) => string | undefined
  // Keeps the answers under this key in the cache folder, Up and Down bringing them back the next times it is asked, as a shell's history does; a masked prompt keeps none.
  history?: string
  // The completions of the text before the caret, each the whole text it would become; Tab fills in what they share, and lists them when that adds nothing.
  complete?: (before: string) => string[]
}

// The longest start every text shares, a character of several code units counting as one.
function sharedStart(texts: readonly string[]): string {
  const [first = [], ...rest] = texts.map(text => [...text])
  let length = first.length

  for (const chars of rest) {
    const differs = chars.findIndex((char, index) => char !== first[index])

    length = Math.min(length, differs === -1 ? chars.length : differs)
  }

  return first.slice(0, length).join('')
}

// What `before` completes to as a path: the entries of its folder starting with its last part, a folder ending in `/`, dot entries only once a dot is typed; `~` stands for the home folder and stays as typed.
export function completePath(before: string, cwd = process.cwd(), home = homedir()): string[] {
  const slash = before.lastIndexOf('/') + 1
  const folder = before.slice(0, slash)
  const start = before.slice(slash)

  if (before === '~')
    return ['~/']

  const read = folder.startsWith('~/') ? join(home, folder.slice(2)) : resolve(cwd, folder === '' ? '.' : folder)

  try {
    return readdirSync(read, { withFileTypes: true })
      .filter(entry => entry.name.startsWith(start) && (start.startsWith('.') || !entry.name.startsWith('.')))
      .map(entry => `${folder}${entry.name}${entry.isDirectory() || (entry.isSymbolicLink() && isFolder(join(read, entry.name))) ? '/' : ''}`)
      .sort()
  }
  catch {
    return []
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  }
  catch {
    return false
  }
}

// The completions as listed, less the start they share up to its last space or slash, so a folder's entries show as their names.
function listed(colors: Colors, found: readonly string[], columns: number): string {
  const shared = sharedStart(found)
  const cut = Math.max(shared.lastIndexOf('/'), shared.lastIndexOf(' ')) + 1
  const names = found.slice(0, MAX_LISTED).map(each => each.slice(cut))
  const more = found.length > MAX_LISTED ? `  … ${found.length - MAX_LISTED} more` : ''

  return `  ${promptPalette(colors).muted(truncate(names.join('  ') + more, Math.max(columns - 3, 1)))}`
}

// A line of text, Enter taking it once `validate` does; undefined once cancelled.
export async function input(question: string, { default: fallback, mask = false, validate, history, complete, ...settings }: InputPromptSettings): Promise<string | undefined> {
  let line: Line = { text: '', caret: 0 }
  let invalid: string | undefined
  // What the last Tab found when it could fill nothing in, listed under the line until the next key.
  let completions: string[] = []
  const remembered = history === undefined || mask ? undefined : history
  const earlier = remembered === undefined ? [] : earlierAnswers(remembered)
  // Which earlier answer is shown, -1 for the line being typed, kept in `draft` while Up walks back.
  let recalled = -1
  let draft = line
  const taken = () => line.text === '' ? fallback ?? '' : line.text
  const shown = () => mask ? '*'.repeat([...taken()].length) : taken()
  const accepted = await ask(question, settings, (colors, state, { columns }) => {
    if (state !== 'asking')
      return [answer(colors, question, state, shown())]

    const palette = promptPalette(colors)
    // The default stands muted until something is typed, the caret after it.
    const typed = line.text === '' ? { text: shown(), caret: [...shown()].length } : { text: shown(), caret: line.caret }

    return [`${palette.accent('?')} ${palette.bold(question)} ${withCaret(colors, typed, roomAfter(question, columns), line.text === '')}`, ...invalid === undefined ? [] : [`  ${palette.problem(invalid)}`], ...completions.length > 1 ? [listed(colors, completions, columns)] : []]
  }, (key) => {
    if (key === 'cancel')
      return 'cancel'

    invalid = undefined
    completions = []

    if (line.chained === true && endsKills(key))
      line = { ...line, chained: false }

    if (key === 'tab') {
      const chars = [...line.text]
      const before = chars.slice(0, line.caret).join('')
      const found = complete?.(before) ?? []
      const filled = sharedStart(found)

      if ([...filled].length > [...before].length)
        line = { ...line, text: filled + chars.slice(line.caret).join(''), caret: [...filled].length }
      else
        completions = found

      return undefined
    }

    if (key === 'enter') {
      invalid = validate?.(taken())

      return invalid === undefined ? 'enter' : undefined
    }

    if (key === 'up' || key === 'down') {
      const to = Math.min(Math.max(recalled + (key === 'up' ? 1 : -1), -1), earlier.length - 1)

      if (recalled === -1)
        draft = line

      recalled = to
      // What a kill took stays for Ctrl+Y whichever line is shown.
      const shown = to === -1 ? draft : { text: earlier[to]!, caret: [...earlier[to]!].length }

      line = { ...shown, killed: line.killed ?? '' }

      return undefined
    }

    // Home and End move the caret here, as there is no list for them to move in.
    const edit = { home: 'linestart', end: 'lineend' }[key as string] ?? key

    if (typeof edit === 'object' || isEditKey(edit))
      line = editLine(line, edit)

    return undefined
  })

  if (!accepted)
    return undefined

  if (remembered !== undefined && taken() !== '')
    rememberAnswer(remembered, taken())

  return taken()
}

// The choices a filter leaves, the cursor on one of them and the window of rows drawn around it.
class List<T> {
  private line: Line = { text: '', caret: 0 }
  private matches: Choice<T>[]
  private cursor: number
  private top = 0
  private readonly width: number
  private readonly searchable: string[]

  constructor(private readonly choices: Choice<T>[], initial: number) {
    this.matches = choices
    this.cursor = Math.min(Math.max(initial, 0), choices.length - 1)
    this.width = Math.max(0, ...choices.map(choice => choice.label.length))
    this.searchable = choices.map(({ label, hint }) => `${label} ${hint}`.toLowerCase())
  }

  current(): Choice<T> | undefined {
    return this.matches[this.cursor]
  }

  press(key: Key): void {
    if (this.line.chained === true && endsKills(key))
      this.line = { ...this.line, chained: false }

    if (key === 'up' || key === 'down') {
      if (this.matches.length > 0)
        this.cursor = (this.cursor + (key === 'up' ? this.matches.length - 1 : 1)) % this.matches.length

      return
    }

    // Home, End and the pages stop at the ends instead of wrapping round as the arrows do.
    if (key === 'home' || key === 'end' || key === 'pageup' || key === 'pagedown') {
      const last = this.matches.length - 1
      const to = { home: 0, end: last, pageup: this.cursor - MAX_ROWS, pagedown: this.cursor + MAX_ROWS }[key]

      this.cursor = Math.max(0, Math.min(last, to))

      return
    }

    if (typeof key !== 'object' && !isEditKey(key))
      return

    const edited = editLine(this.line, key)

    if (edited.text !== this.line.text)
      this.filter(edited.text)

    this.line = edited
  }

  // The filter as typed after the question, with its caret; empty while nothing is typed.
  typed(colors: Colors, columns: number, question: string): string {
    return this.line.text === '' ? '' : withCaret(colors, this.line, roomAfter(question, columns))
  }

  // Fuzzy matches against label and hint via the picker's ranking engine, case ignored; keeps the cursor on its choice while it still matches, else goes to the best match.
  private filter(query: string): void {
    const trimmed = query.trim().toLowerCase()
    const current = this.current()

    this.matches = trimmed === '' ? this.choices : rank(trimmed, this.searchable).map(({ index }) => this.choices[index]!)
    this.cursor = current === undefined ? 0 : Math.max(this.matches.indexOf(current), 0)
    this.top = 0
  }

  // A line per choice in the window, each cut to the terminal's width so none wraps, which would throw off the redraw, and a muted count of those scrolled past.
  rows(colors: Colors, { columns, rows }: { columns: number, rows: number }, marker: (choice: Choice<T>) => string): string[] {
    const palette = promptPalette(colors)

    if (this.matches.length === 0)
      return [palette.muted('  no match')]

    const height = Math.max(1, Math.min(MAX_ROWS, rows - 3, this.matches.length))

    this.top = Math.min(Math.max(this.top, this.cursor - height + 1), this.cursor)

    const shown = this.matches.slice(this.top, this.top + height).map((choice, index) => {
      const here = this.top + index === this.cursor
      const mark = marker(choice)
      const head = `${here ? '›' : ' '} ${mark}`
      const label = choice.label.padEnd(this.width)
      // What is left of the line for the hint: the pointer and a space, a mark of two visible characters (`◉ `) when there is one, the label, two spaces, and the last column kept free.
      const room = columns - 5 - (mark === '' ? 0 : 2) - this.width

      return `${here ? palette.accent(head) : head}${here ? palette.bold(label) : label}  ${palette.muted(truncate(choice.hint, Math.max(room, 0)))}`
    })
    const below = this.matches.length - this.top - height

    return [...this.top > 0 ? [palette.muted(`  … ${this.top} more`)] : [], ...shown, ...below > 0 ? [palette.muted(`  … ${below} more`)] : []]
  }
}

// The question line while asking: what was typed after it, else a muted note of the keys.
function asking(colors: Colors, question: string, typed: string, keys: string): string {
  const palette = promptPalette(colors)

  return `${palette.accent('?')} ${palette.bold(question)} ${typed === '' ? palette.muted(`(${keys})`) : typed}`
}

// The line a prompt leaves once answered: what was picked, or that it was cancelled.
function answer(colors: Colors, question: string, state: Outcome, picked: string): string {
  const palette = promptPalette(colors)

  return state === 'enter' ? `${palette.ok('✓')} ${question} ${palette.accent(picked)}` : `${palette.problem('✗')} ${question} ${palette.muted('cancelled')}`
}

type Render = (colors: Colors, state: State, size: { columns: number, rows: number }) => string[]

// Draws a prompt on stderr and redraws it after each key stdin sends raw, until `press` answers `enter` or `cancel`; true once entered. Off a terminal, nobody could answer, so it fails at once.
async function ask(question: string, { hint, terminal = process }: PromptSettings, render: Render, press: (key: Key) => Outcome | undefined): Promise<boolean> {
  const { stdin, stderr } = terminal

  if (!isInteractive(terminal))
    fail(`cannot ask "${question}" off a terminal`, 2, hint)

  const colors = paint(stderr)
  let current: State = 'asking'
  let outcome: Outcome | undefined
  // A terminal that does not say its size, as a pseudo-terminal may, answers 0.
  const columns = () => stderr.columns || 80
  // The cursor rests at the start of the first line, so a terminal that rewraps the frame as it narrows cannot move it off that row; the last frame ends on its last line instead.
  // What lies below the frame's last line is erased after it, for a frame shorter than the one before. A line wider than the terminal wraps, so the cursor climbs back the rows the frame takes, not its lines.
  const draw = (state: State, last = false) => {
    const frame = render(colors, state, { columns: columns(), rows: stderr.rows || 24 })
    const rows = rowsTaken(frame, columns())

    stderr.write(`${SYNC_START}\r${overwrite(frame, columns())}\x1B[0J${last || rows < 2 ? '' : `\x1B[${rows - 1}A`}${last ? '' : '\r'}${SYNC_END}`)
    current = state
  }
  const redraw = () => draw(current)
  const paste = { active: false }
  const stop = terminal.stop ?? (terminal === process ? stopJob : undefined)
  // The prompt goes while the shell has the terminal, and is drawn again where the cursor is once resumed.
  const suspend = () => {
    if (stop === undefined)
      return

    stderr.write('\x1B[0J\x1B[?25h\x1B[?2004l')
    stdin.setRawMode(false)
    stop()
    stdin.setRawMode(true)
    stderr.write('\x1B[?25l\x1B[?2004h')
  }

  try {
    stderr.on?.('resize', redraw)
    stdin.setRawMode(true)
    stdin.resume()
    stderr.write('\x1B[?25l\x1B[?2004h')
    draw('asking')

    return await new Promise<boolean>((resolve) => {
      function onData(data: Buffer) {
        for (const key of readKeys(data.toString(), paste)) {
          if (key === 'suspend') {
            suspend()

            continue
          }

          const pressed = press(key)

          if (pressed !== undefined) {
            settle(pressed)

            return
          }
        }

        draw('asking')
      }

      // A stdin closing before an answer, as a terminal hung up does, cancels instead of leaving the prompt waiting forever.
      function onEnd() {
        settle('cancel')
      }

      function settle(settled: Outcome) {
        outcome = settled
        stdin.off('data', onData)
        stdin.off('end', onEnd)
        resolve(settled === 'enter')
      }

      stdin.on('data', onData)
      stdin.on('end', onEnd)
    })
  }
  finally {
    stderr.off?.('resize', redraw)
    draw(outcome ?? 'cancel', true)
    stderr.write('\n\x1B[?25h\x1B[?2004l')
    stdin.setRawMode(false)
    stdin.pause()
  }
}

export interface EditorSettings extends PromptSettings {
  // The text the file starts with.
  default?: string
  // The file's extension, such as `.md`, so the editor picks its highlighting.
  extension?: string
  // Where VISUAL and EDITOR are read, the process's environment by default.
  env?: Record<string, string | undefined>
}

// A text edited in VISUAL or EDITOR (vi without either) on a temp file, the editor taking the terminal until it exits; undefined when it exits nonzero, as `:cq` does.
export async function editor(question: string, { default: text = '', extension = '.txt', env = process.env, hint, terminal = process }: EditorSettings): Promise<string | undefined> {
  const { stderr } = terminal

  if (!isInteractive(terminal))
    fail(`cannot ask "${question}" off a terminal`, 2, hint)

  const colors = paint(stderr)
  const command = [env.VISUAL, env.EDITOR].find(value => value !== undefined && value !== '') ?? 'vi'
  const dir = await mkdtemp(join(tmpdir(), 'kit-editor-'))
  const file = join(dir, `edit${extension}`)

  try {
    const palette = promptPalette(colors)

    await writeFile(file, text)
    stderr.write(`${palette.accent('?')} ${palette.bold(question)} ${palette.muted(`(${command})`)}\n`)

    // Through the shell, so an EDITOR with arguments (`code --wait`) runs as typed.
    const edited = Bun.spawn(['sh', '-c', `${command} "$1"`, 'sh', file], { stdio: ['inherit', 'inherit', 'inherit'], env })
    const done = await edited.exited === 0

    stderr.write(`${answer(colors, question, done ? 'enter' : 'cancel', 'edited')}\n`)

    return done ? await readFile(file, 'utf8') : undefined
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
}
