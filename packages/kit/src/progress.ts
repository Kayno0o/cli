import type { Colors } from './style'
import type { BarStyle, Theme } from './theme'
import process from 'node:process'
import { formatDuration, formatElapsed, textWidth } from './format'
import { holdSignals } from './process'
import { marked, paint, takesControlCodes } from './style'
import { cutToWidth } from './text'
import { activeTheme, barColorAt, renderBar, tinted } from './theme'

// `color`, `gradient` and `glyph` draw the bar as `bar()` takes them, so a step can change its bar's colour as it fills.
export interface Progress extends BarStyle {
  step: string
  done?: number | undefined
  total?: number | undefined
  unit?: string | undefined
  // Shown instead of `done/total unit` where the bar measures something else than what is worth counting (`412 runs` on a bar filling with time).
  count?: string | undefined
  // Optional active sub-detail shown quietly on a second line (`↳ <detail>`) until the task finishes.
  detail?: string | undefined
  // Shows the task as queued (`○ <step>  waiting`) without sweeping until it starts.
  waiting?: boolean | undefined
}

interface ProgressStream {
  isTTY?: boolean
  columns?: number | undefined
  rows?: number | undefined
  // The size the terminal has now, where `columns` still holds the one the last resize event read.
  getWindowSize?: () => number[]
  write: (text: string) => unknown
  on?: (event: 'resize', listener: () => void) => unknown
  off?: (event: 'resize', listener: () => void) => unknown
}

export interface LiveRegion {
  // Draws the lines again now, rather than at the next frame.
  redraw: () => void
  // Prints `text` above the region, where it stays once the region goes.
  print: (text: string) => void
  // Clears the region and leaves nothing behind.
  stop: () => void
  // Clears the region and hands the terminal back, its keys and output included, until the function it answers is called.
  pause: () => () => void
}

export interface TaskHandle {
  update: (progress: Omit<Progress, 'step'>) => void
  // Leaves `✓ <text> <time since the task began>` above the tasks still running, the label when no text is given.
  done: (text?: string) => void
  // Leaves `✗ <text>`, the label when no text is given.
  failed: (text?: string) => void
}

export interface TaskList {
  add: (label: string) => TaskHandle
}

export interface ProgressLine {
  update: (progress: Progress) => void
  // Clears the line and leaves nothing behind.
  stop: () => void
  // Clears the line and hands the terminal back until the function it answers is called, for a prompt of a child process.
  pause: () => () => void
  // Clears the line and leaves `✓ <text> <time since the line began>` in its place.
  done: (text: string) => void
  // Clears the line and leaves `✗ <text>` in its place.
  failed: (text: string) => void
}

type Env = Record<string, string | undefined>

// Calm 160ms tempo for the label sweep and indeterminate glide.
const FRAME_MS = 160
const BAR_WIDTH = 20
const INDETERMINATE_SLUG = 4
const SWEEP_PAUSE = 5
const GRAPHEMES = new Intl.Segmenter()
// Back to the start of the line, then erases it and everything under it.
const CLEAR_BELOW = '\r\x1B[J'
// What Ctrl+C sends once raw mode stops the terminal turning it into SIGINT.
const CTRL_C = 3
// What the console prints with, to the terminal the line is drawn on or the other.
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'dirxml', 'table', 'trace', 'group', 'groupCollapsed', 'count', 'timeEnd', 'timeLog', 'assert'] as const

// Lines on `stream` redrawn in place every frame, `render` handed the active prefix glyph and the current frame counter, each line cut to the terminal's width and the block to its height.
// Drawn only on a terminal that takes control codes, so elsewhere `render` never runs and the caller prints its own outcome; whatever else is printed meanwhile clears the block first, the next frame drawing it again under it, and an interrupt clears it before the process ends.
export function liveRegion(render: (spinner: string, frame: number) => string[], stream: ProgressStream = process.stderr, env: Env = process.env): LiveRegion {
  if (!takesControlCodes(stream, env))
    return { redraw: () => undefined, print: text => void stream.write(`${text}\n`), stop: () => undefined, pause: () => () => undefined }

  // Its own write, taken before the region clears itself ahead of every other.
  const write = stream.write.bind(stream)
  let frame = 0
  let drawn = false
  let paused = false
  let stopped = false
  // Asked of the terminal at every draw: one more column than it has wraps the line, and each frame then leaves a row behind.
  const columns = () => {
    const now = stream.getWindowSize?.()[0] ?? stream.columns

    return now === undefined || now === 0 ? 80 : now
  }
  // The cursor rests at the start of the block's first line, so a terminal that rewraps the block as it narrows cannot move it off that row, and one erase from there takes the block however many rows it spans.
  const clear = () => {
    if (drawn)
      write(CLEAR_BELOW)

    drawn = false
  }
  const draw = () => {
    if (paused)
      return

    // A terminal that does not say its size, as a pseudo-terminal may, answers 0.
    const width = columns() - 1
    const height = stream.rows === undefined || stream.rows === 0 ? 24 : stream.rows
    const head = activeTheme().theme.glyphs.head
    const lines = render(head, frame++).slice(0, Math.max(1, height - 1)).map(line => cutToWidth(line, width))

    if (lines.length === 0) {
      clear()

      return
    }

    write(`${CLEAR_BELOW}${lines.join('\n')}${lines.length > 1 ? `\x1B[${lines.length - 1}A` : ''}\r`)
    drawn = true
  }
  let timer = setInterval(draw, FRAME_MS)

  stream.on?.('resize', draw)
  let restore = interceptOutput(clear)
  let release = swallowInput()
  const onExit = () => {
    clear()
    release()
  }
  // Interrupted, the block goes before the shell's prompt comes back.
  const signals = holdSignals(stop)

  function stop() {
    stopped = true
    clearInterval(timer)
    stream.off?.('resize', draw)
    clear()
    restore()
    release()
    process.off('exit', onExit)
    signals.release()
  }

  function pause(): () => void {
    if (paused || stopped)
      return () => undefined

    paused = true
    clearInterval(timer)
    stream.off?.('resize', draw)
    clear()
    restore()
    release()

    return () => {
      if (!paused || stopped)
        return

      paused = false
      timer = setInterval(draw, FRAME_MS)
      timer.unref()
      stream.on?.('resize', draw)
      restore = interceptOutput(clear)
      release = swallowInput()
      draw()
    }
  }

  timer.unref()
  process.on('exit', onExit)

  return {
    redraw: draw,
    print: (text) => {
      clear()
      write(`${text}\n`)
      draw()
    },
    stop,
    pause,
  }
}

// One line on `stream`, redrawn in place while a task runs: a spinner, the step, a bar where its total is known, and the time since the step began.
// Off a terminal taking control codes, a log, CI or `NO_COLOR` gets the `done` and `failed` lines alone.
export function progressLine(stream: ProgressStream = process.stderr, env: Env = process.env): ProgressLine {
  const colors = paint(stream, env)
  // Its own write, taken before the region clears itself ahead of every other.
  const write = stream.write.bind(stream)
  const begun = performance.now()
  let started = begun
  let current: Progress | undefined
  const region = liveRegion((head, frame) => current === undefined ? [] : renderProgressLines(current, head, frame, performance.now() - started, colors, env), stream, env)
  const end = (line: string) => {
    region.stop()
    write(`${line}\n`)
  }

  return {
    // A new step is drawn at once, its clock started again; a count moving on waits for the next frame, so a burst of updates writes one.
    update: (progress) => {
      const step = current?.step

      current = progress

      if (progress.step !== step) {
        started = performance.now()
        region.redraw()
      }
    },
    stop: region.stop,
    pause: region.pause,
    done: text => end(marked('ok', text, stream, formatDuration(performance.now() - begun), env)),
    failed: text => end(marked('problem', text, stream, undefined, env)),
  }
}

// Stacked lines for tasks running side by side, each drawn as a progress line is; a task ending leaves its ✓ or ✗ line above those still running, and the block goes once none is.
export function taskList(stream: ProgressStream = process.stderr, env: Env = process.env): TaskList {
  const colors = paint(stream, env)
  const running = new Set<{ progress: Progress, started: number }>()
  let region: LiveRegion | undefined
  const render = (head: string, frame: number) => {
    const entries = [...running]
    const stepWidth = Math.max(0, ...entries.map(({ progress }) => textWidth(progress.step)))

    return entries.flatMap(({ progress, started }, index) => renderProgressLines(progress, head, frame + index * 2, performance.now() - started, colors, env, stepWidth))
  }

  return {
    add: (label) => {
      const entry = { progress: { step: label } as Progress, started: performance.now() }
      const end = (line: string) => {
        if (!running.delete(entry))
          return

        region?.print(line)

        if (running.size === 0) {
          region?.stop()
          region = undefined
        }
      }

      running.add(entry)
      region ??= liveRegion(render, stream, env)
      region.redraw()

      return {
        update: (progress) => {
          const changed = progress.waiting !== entry.progress.waiting || progress.detail !== entry.progress.detail

          entry.progress = { ...progress, step: label }

          if (changed)
            region?.redraw()
        },
        done: text => end(marked('ok', text ?? label, stream, formatDuration(performance.now() - entry.started), env)),
        failed: text => end(marked('problem', text ?? label, stream, undefined, env)),
      }
    },
  }
}

// Runs one step under a spinner on a terminal, then leaves `✓ <label> <time>`, or `✗ <label>` and throws again; off a terminal those lines alone print, as `ok:` and `error:`.
export async function task<T>(label: string, run: (update: (progress: Omit<Progress, 'step'>) => void) => Promise<T>, stream: ProgressStream = process.stderr, env: Env = process.env): Promise<T> {
  const line = progressLine(stream, env)

  line.update({ step: label })

  try {
    const result = await run(progress => line.update({ ...progress, step: label }))

    line.done(label)

    return result
  }
  catch (error) {
    line.failed(label)

    throw error
  }
}

// `▸ prerendering ━━━━━━━━━━──────────  50% 5/10 routes 1s`; plain text representation of a progress line.
export function progressText(progress: Progress, head: string, ms: number): string {
  const { step, done, total, unit, count, waiting, glyph } = progress

  if (waiting === true)
    return `${activeTheme().theme.glyphs.queued} ${step} waiting`

  if (total !== undefined && total > 0) {
    const counted = Math.min(done ?? 0, total)
    const ratio = counted / total
    const pct = unit?.includes('%') === true ? '' : ` ${`${Math.round(ratio * 100)}%`.padStart(4)}`
    const { theme } = activeTheme()
    const cell = glyph ?? theme.glyphs.bar
    const useHalf = glyph === undefined && theme.glyphs.halfBar !== theme.glyphs.bar
    const units = useHalf ? Math.round(ratio * BAR_WIDTH * 2) : Math.round(ratio * BAR_WIDTH) * 2
    const full = Math.floor(units / 2)
    const half = units % 2
    const empty = Math.max(0, BAR_WIDTH - full - half)
    const barText = `${cell.repeat(full)}${half === 1 ? theme.glyphs.halfBar : ''}${glyph === undefined ? theme.glyphs.track.repeat(empty) : cell.repeat(empty)}`

    return `${head} ${step} ${barText}${pct} ${count ?? `${counted}/${total}${unit === undefined ? '' : ` ${unit}`}`} ${formatElapsed(ms)}`
  }

  return `${head} ${step} ${formatElapsed(ms)}`
}

// A soft highlight gliding across the step's visible characters (`value` at the crest, `accent` beside it, `label` elsewhere), pausing calmly between sweeps.
function sweepLabel(step: string, stepWidth: number, frame: number, theme: Theme, colors: Colors, env: Env): string {
  const chars = Array.from(GRAPHEMES.segment(step), ({ segment }) => segment)
  const pos = frame % (chars.length + SWEEP_PAUSE)
  const crest = tinted(colors, theme.colors.value, env)
  const near = tinted(colors, theme.colors.accent, env)
  const base = tinted(colors, theme.colors.label, env)
  const swept = chars.map((char, index) => {
    if (char.trim() === '')
      return char

    const dist = Math.abs(index - pos)

    if (dist === 0)
      return crest(char)

    return dist === 1 ? near(char) : base(char)
  }).join('')
  const pad = ' '.repeat(Math.max(0, stepWidth - textWidth(step)))

  return `${swept}${pad}`
}

// A 4-cell slug gliding back and forth along the hairline track for steps without a known total.
function renderIndeterminateBar(theme: Theme, colors: Colors, frame: number, env: Env, style: BarStyle): string {
  const cell = style.glyph ?? theme.glyphs.bar
  const span = BAR_WIDTH - INDETERMINATE_SLUG
  const cycle = span * 2
  const step = frame % cycle
  const pos = step <= span ? step : cycle - step
  const track = tinted(colors, theme.colors.hairline, env)

  return Array.from({ length: BAR_WIDTH }, (_, index) => {
    if (index >= pos && index < pos + INDETERMINATE_SLUG)
      return tinted(colors, barColorAt(theme, index, BAR_WIDTH, style), env)(cell)

    return style.glyph === undefined ? track(theme.glyphs.track) : colors.dim(cell)
  }).join('')
}

function renderProgressLines(progress: Progress, head: string, frame: number, ms: number, colors: Colors, env: Env, stepWidth = textWidth(progress.step)): string[] {
  const { theme } = activeTheme()
  const muted = tinted(colors, theme.colors.label, env)

  if (progress.waiting === true) {
    const pad = ' '.repeat(Math.max(0, stepWidth - textWidth(progress.step)))

    return [muted(`${theme.glyphs.queued} ${progress.step}${pad} waiting`)]
  }

  const prefix = tinted(colors, theme.colors.accent, env)(head)
  const label = sweepLabel(progress.step, stepWidth, frame, theme, colors, env)
  const { done, total, unit, count, color, gradient, glyph, detail } = progress
  let main: string

  if (total !== undefined && total > 0) {
    const counted = Math.min(done ?? 0, total)
    const ratio = counted / total
    const barDrawn = renderBar(theme, colors, ratio, BAR_WIDTH, env, { color, gradient, glyph })
    const pct = unit?.includes('%') === true ? '' : ` ${tinted(colors, theme.colors.value, env)(`${Math.round(ratio * 100)}%`.padStart(4))}`
    const counter = muted(count ?? `${counted}/${total}${unit === undefined ? '' : ` ${unit}`}`)

    main = `${prefix} ${label} ${barDrawn}${pct} ${counter} ${muted(formatElapsed(ms))}`
  }
  else {
    const glide = renderIndeterminateBar(theme, colors, frame, env, { color, gradient, glyph })

    main = `${prefix} ${label} ${glide} ${muted(formatElapsed(ms))}`
  }

  if (detail === undefined || detail === '')
    return [main]

  const indent = ' '.repeat(textWidth(head) + 1 + stepWidth + 1)

  return [main, `${indent}${muted(`↳ ${detail}`)}`]
}

// Keeps keys typed on the terminal from being echoed while the region is drawn: an Enter would push it down a line and leave its first line behind on every redraw. Ctrl+C still interrupts.
function swallowInput(): () => void {
  const input = process.stdin

  if (!input.isTTY)
    return () => undefined

  const onData = (data: Buffer) => {
    if (data.includes(CTRL_C))
      process.kill(process.pid, 'SIGINT')
  }

  input.setRawMode(true)
  input.on('data', onData)
  input.resume()

  let released = false

  return () => {
    if (released)
      return

    released = true
    input.off('data', onData)
    input.pause()
    input.setRawMode(false)
  }
}

// Clears the region before anything the console or a stream writes, the caller's own code meanwhile included, and answers how to put them back.
function interceptOutput(clear: () => void): () => void {
  const targets = [...CONSOLE_METHODS.map(name => [console, name] as const), [process.stdout, 'write'] as const, [process.stderr, 'write'] as const]
  const wrapped = targets.map(([target, name]) => {
    const original = Reflect.get(target, name) as (...args: unknown[]) => unknown
    const wrapper = (...args: unknown[]) => {
      clear()

      return original.apply(target, args)
    }

    Reflect.set(target, name, wrapper)

    return { target, name, original, wrapper }
  })

  // What the caller replaced meanwhile is its own, and stays.
  return () => {
    for (const { target, name, original, wrapper } of wrapped) {
      if (Reflect.get(target, name) === wrapper)
        Reflect.set(target, name, original)
    }
  }
}
