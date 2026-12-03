import { join } from 'node:path'
import process from 'node:process'
import { describe, expect, it } from 'bun:test'
import { liveRegion, progressLine, progressText, task, taskList } from '../src/progress'
import { takesControlCodes } from '../src/style'
import { stripAnsi } from '../src/text'

const CLEAR_LINE = '\r\x1B[J'

function terminal(columns = 80) {
  const written: string[] = []

  return { written, stream: { isTTY: true, columns, write: (text: string) => written.push(text) } }
}

describe('takesControlCodes', () => {
  it('holds for a terminal alone, never a pipe, NO_COLOR, NODE_DISABLE_COLORS or a dumb TERM', () => {
    expect(takesControlCodes({ isTTY: true }, {})).toBe(true)
    expect(takesControlCodes({ isTTY: false }, {})).toBe(false)
    expect(takesControlCodes({}, {})).toBe(false)
    expect(takesControlCodes({ isTTY: true }, { NO_COLOR: '1' })).toBe(false)
    expect(takesControlCodes({ isTTY: true }, { NODE_DISABLE_COLORS: '1' })).toBe(false)
    expect(takesControlCodes({ isTTY: true }, { TERM: 'dumb' })).toBe(false)
  })
})

describe('the progress line', () => {
  it('is drawn on a terminal alone, never in a log, under NO_COLOR or on a dumb terminal, which get the result line alone', () => {
    for (const [isTTY, env] of [[false, {}], [true, { NO_COLOR: '1' }], [true, { NODE_DISABLE_COLORS: '1' }], [true, { TERM: 'dumb' }]] as const) {
      const { written, stream } = terminal()
      const line = progressLine({ ...stream, isTTY }, env)

      line.update({ step: 'bundling', done: 1, total: 2 })
      line.done('built')
      line.failed('broke')

      expect(written).toHaveLength(2)
      expect(written[0]).toMatch(/^ok: built \d+\.\ds\n$/)
      expect(written[1]).toBe('error: broke\n')
    }
  })

  it('shows a half-cell bar, percentage and count where the total is known, and the time alone where it is not', () => {
    expect(progressText({ step: 'prerendering', done: 5, total: 10, unit: 'routes' }, '▸', 1520)).toBe('▸ prerendering ━━━━━━━━━━──────────  50% 5/10 routes 1s')
    expect(progressText({ step: 'encoding images', done: 12, total: 10 }, '▸', 0)).toBe('▸ encoding images ━━━━━━━━━━━━━━━━━━━━ 100% 10/10 0s')
    expect(progressText({ step: 'unpacking', done: 1, total: 2, unit: 'MiB (50%)' }, '▸', 0)).toBe('▸ unpacking ━━━━━━━━━━────────── 1/2 MiB (50%) 0s')
    expect(progressText({ step: 'bundling' }, '▸', 240)).toBe('▸ bundling 0s')
    expect(progressText({ step: 'run sleep', done: 34_349, total: 50_000, count: '412 runs' }, '▸', 34_349)).toBe('▸ run sleep ━━━━━━━━━━━━━╸──────  69% 412 runs 34s')
    expect(progressText({ step: 'bundling', done: 0, total: 0 }, '▸', 61_900)).toBe('▸ bundling 1m 1s')
    expect(progressText({ step: 'build', waiting: true }, '▸', 0)).toBe('○ build waiting')
  })

  it('draws the bar in the colour a step gives it, and the same text whatever the colour', () => {
    const { written, stream } = terminal()
    const line = progressLine(stream, {})

    try {
      line.update({ step: 'uploading', done: 1, total: 2, color: 'red' })
    }
    finally {
      line.stop()
    }

    expect(written.join('')).toContain(`\x1B[31m━\x1B[39m`.repeat(10))
    expect(progressText({ step: 'uploading', done: 1, total: 2, gradient: ['#ff0000', '#0000ff'] }, '▸', 0)).toBe('▸ uploading ━━━━━━━━━━──────────  50% 1/2 0s')
  })

  it('sweeps a highlight across the active step label, glides an indeterminate bar, and renders a detail sub-line', () => {
    const { written, stream } = terminal(100)
    const line = progressLine(stream, {})

    try {
      line.update({ step: 'bundle', detail: 'packages/kit/src/theme.ts' })
    }
    finally {
      line.stop()
    }

    const first = written[0]!

    expect(first).toContain('\x1B[1mb\x1B[22m\x1B[38;5;117mu\x1B[39m')
    expect(stripAnsi(first)).toContain('▸ bundle ━━━━──────────────── 0s\n         ↳ packages/kit/src/theme.ts')
  })

  it('draws the bar with the glyph a step gives it, the empty part included', () => {
    const { written, stream } = terminal()
    const line = progressLine(stream, {})

    try {
      line.update({ step: 'uploading', done: 1, total: 4, color: 'red', glyph: '█' })
    }
    finally {
      line.stop()
    }

    expect(written.join('')).toContain(`${'\x1B[31m█\x1B[39m'.repeat(5)}\x1B[2m${'█'.repeat(15)}\x1B[22m`)
  })

  it('redraws one line in place, cut to the terminal\'s width', () => {
    const { written, stream } = terminal(20)
    const line = progressLine(stream, {})

    try {
      line.update({ step: 'prerendering', done: 1, total: 4, unit: 'routes' })
      line.update({ step: 'compressing the files' })
    }
    finally {
      line.stop()
    }

    const frames = written.filter(text => text !== CLEAR_LINE)

    expect(frames).toHaveLength(2)

    for (const frame of frames) {
      expect(frame.startsWith(CLEAR_LINE)).toBe(true)
      // eslint-disable-next-line no-control-regex
      expect(frame.slice(CLEAR_LINE.length, -1).replaceAll(/\x1B\[[\d;]+m/g, '')).toHaveLength(19)
    }

    expect(written.at(-1)).toBe(CLEAR_LINE)
  })

  it('draws a new step at once, its clock started again, and a count moving on with the next frame', async () => {
    const { written, stream } = terminal()
    const line = progressLine(stream, {})

    try {
      line.update({ step: 'bundling' })
      // The clock has to pass 0.1 s for a new step still on the old one's clock to read other than 0.0s.
      await Bun.sleep(150)

      const drawn = written.length

      line.update({ step: 'prerendering', done: 0, total: 50, unit: 'routes' })

      for (let done = 1; done <= 50; done++)
        line.update({ step: 'prerendering', done, total: 50, unit: 'routes' })

      expect(written.slice(drawn)).toHaveLength(1)
      expect(stripAnsi(written.at(-1)!)).toEndWith(' 0/50 routes 0s\r')

      // The count shows with the next frame of the spinner's timer.
      for (const limit = Date.now() + 5000; !stripAnsi(written.at(-1)!).includes(' 50/50 routes ') && Date.now() < limit;)
        await Bun.sleep(10)

      expect(stripAnsi(written.at(-1)!)).toContain(' 50/50 routes ')
    }
    finally {
      line.stop()
    }
  })

  it('takes a terminal that says it is 0 columns wide, as a pseudo-terminal may, for 80', () => {
    const { written, stream } = terminal(0)
    const line = progressLine(stream, {})
    const step = 'a step named at length '.repeat(5)

    line.update({ step })
    line.stop()

    // eslint-disable-next-line no-control-regex
    expect(written[0]!.slice(CLEAR_LINE.length, -1).replaceAll(/\x1B\[[\d;]+m/g, '')).toBe(`▸ ${step}`.slice(0, 79))
  })

  it('clears itself before anything else is printed, and gives the console and the streams back once stopped', () => {
    const { written, stream } = terminal()
    const printed: string[] = []
    const log: unknown = Reflect.get(console, 'log')
    const stdoutWrite: unknown = Reflect.get(process.stdout, 'write')
    const stub = (text: string) => {
      printed.push(`${written.length}:${text}`)
    }

    console.log = stub

    try {
      const line = progressLine(stream, {})

      line.update({ step: 'bundling' })
      console.log('built')

      const drawnAt = written.length

      line.update({ step: 'compressing' })
      process.stdout.write('')

      const clearedAt = written.length

      line.stop()

      expect(written[drawnAt - 1]).toBe(CLEAR_LINE)
      expect(written[clearedAt - 1]).toBe(CLEAR_LINE)
      expect(printed).toEqual([`${drawnAt}:built`])
      expect(Reflect.get(console, 'log') as unknown).toBe(stub)
      expect(Reflect.get(process.stdout, 'write') as unknown).toBe(stdoutWrite)
    }
    finally {
      Reflect.set(console, 'log', log)
    }
  })

  it('leaves what the caller put in the console meanwhile, and its listeners once stopped', () => {
    const { stream } = terminal()
    const warn: unknown = Reflect.get(console, 'warn')
    const listeners = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(event => process.listenerCount(event))
    const line = progressLine(stream, {})
    const replaced = () => undefined

    console.warn = replaced
    line.stop()

    try {
      expect(Reflect.get(console, 'warn') as unknown).toBe(replaced)
      expect(['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(event => process.listenerCount(event))).toEqual(listeners)
    }
    finally {
      Reflect.set(console, 'warn', warn)
    }
  })

  it('is cleared when the task is interrupted, which still ends as interrupted', async () => {
    const script = `import { writeSync } from 'node:fs'\nimport { progressLine } from ${JSON.stringify(join(import.meta.dir, '../src/progress'))}\n\nconst line = progressLine({ isTTY: true, columns: 80, write: text => writeSync(1, \`\${JSON.stringify(text)}\\n\`) }, {})\n\nline.update({ step: 'bundling' })\nprocess.kill(process.pid, 'SIGINT')\nawait Bun.sleep(5000)\n`
    const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited])

    expect(child.signalCode).toBe('SIGINT')
    expect(stdout.trim().split('\n').map(text => JSON.parse(text) as string).at(-1)).toBe(CLEAR_LINE)
  })
})

describe('the line\'s end', () => {
  it('leaves a ✓ line with the time once done, and a ✗ line once failed', () => {
    const { written, stream } = terminal()
    const line = progressLine(stream, {})

    line.update({ step: 'bundling' })
    line.done('built 2 pages')

    expect(stripAnsi(written.at(-1)!)).toMatch(/^✓ built 2 pages \d+\.\ds\n$/)

    const other = terminal()
    const failing = progressLine(other.stream, {})

    failing.update({ step: 'prerendering' })
    failing.failed('prerendering failed')

    expect(stripAnsi(other.written.at(-1)!)).toBe('✗ prerendering failed\n')
  })
})

describe('task', () => {
  it('returns what the step returns and leaves its ✓ line', async () => {
    const { written, stream } = terminal()

    expect(await task('bundling', async (update) => {
      update({ done: 1, total: 2 })

      return 7
    }, stream, {})).toBe(7)
    expect(stripAnsi(written.at(-1)!)).toMatch(/^✓ bundling \d+\.\ds\n$/)
  })

  it('leaves a ✗ line and throws again when the step does', async () => {
    const { written, stream } = terminal()

    expect(task('bundling', async () => {
      throw new Error('broke')
    }, stream, {})).rejects.toThrow('broke')
    await Bun.sleep(0)
    expect(stripAnsi(written.at(-1)!)).toBe('✗ bundling\n')
  })

  it('prints the plain lines alone off a terminal', async () => {
    const { written, stream } = terminal()
    const piped = { ...stream, isTTY: false }

    await task('bundling', async () => undefined, piped, {})

    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(/^ok: bundling \d+\.\ds\n$/)
  })
})

describe('the live region', () => {
  it('redraws its lines in place, the cursor left at the start of the first, each cut to the width with its styles ended', () => {
    const { written, stream } = terminal(11)
    let lines = ['one', `\x1B[36m${'long '.repeat(4)}\x1B[39m`, 'three']
    const region = liveRegion(() => lines, stream, {})

    region.redraw()
    lines = ['four']
    region.redraw()
    region.stop()

    expect(written).toEqual([`${CLEAR_LINE}one\n\x1B[36mlong long \x1B[0m\nthree\x1B[2A\r`, `${CLEAR_LINE}four\r`, CLEAR_LINE])
  })

  it('redraws on a resize, erasing from the first line down whatever rows the terminal wrapped it over', () => {
    const { written, stream } = terminal(40)
    const listeners: (() => void)[] = []
    const narrowing = { ...stream, on: (_event: 'resize', listener: () => void) => void listeners.push(listener) }
    const region = liveRegion(() => ['x'.repeat(30), 'y'.repeat(10)], narrowing, {})

    region.redraw()
    narrowing.columns = 10
    listeners[0]!()
    region.stop()

    expect(written[1]!.startsWith(`${CLEAR_LINE}xxxxxxxxx`)).toBe(true)
  })

  it('keeps to the terminal\'s height, and prints above itself', () => {
    const { written, stream } = terminal()
    const region = liveRegion(() => ['a', 'b', 'c', 'd'], { ...stream, rows: 3 }, {})

    region.redraw()
    region.print('kept')
    region.stop()

    expect(written).toEqual([`${CLEAR_LINE}a\nb\x1B[1A\r`, CLEAR_LINE, 'kept\n', `${CLEAR_LINE}a\nb\x1B[1A\r`, CLEAR_LINE])
  })

  it('paused, clears itself and draws nothing until resumed, and leaves console output alone', () => {
    const { written, stream } = terminal()
    const region = liveRegion(() => ['line'], stream, {})
    const intercepted = console.log

    region.redraw()
    const resume = region.pause()
    const freed = console.log

    region.redraw()
    resume()
    region.stop()

    expect(freed).not.toBe(intercepted)
    expect(written).toEqual([`${CLEAR_LINE}line\r`, CLEAR_LINE, `${CLEAR_LINE}line\r`, CLEAR_LINE])
  })

  it('draws nothing off a terminal, where print still prints', () => {
    const { written, stream } = terminal()
    const region = liveRegion(() => ['never'], { ...stream, isTTY: false }, {})

    region.redraw()
    region.print('kept')
    region.stop()

    expect(written).toEqual(['kept\n'])
  })
})

describe('the task list', () => {
  it('stacks a line per running task, and leaves each one\'s end above those still running', () => {
    const { written, stream } = terminal()
    const list = taskList(stream, {})
    const lint = list.add('lint')
    const test = list.add('test')

    test.update({ done: 3, total: 6, unit: 'files' })
    lint.done()
    test.failed('test: 2 failed')

    const shown = written.map(stripAnsi)

    expect(shown[1]).toMatch(/^\r▸ lint [━─]{20} 0s\n▸ test [━─]{20} 0s\r$/)
    expect(shown.find(text => text.startsWith('✓ lint'))).toMatch(/^✓ lint \d\.\ds\n$/)
    expect(shown.at(-1)).toBe('✗ test: 2 failed\n')
  })

  it('aligns step names across parallel tasks and shows waiting tasks without a bar', () => {
    const { written, stream } = terminal(100)
    const list = taskList(stream, {})
    const check = list.add('typecheck')
    const build = list.add('build')

    build.update({ waiting: true })
    check.done()
    build.done()

    const frame = stripAnsi(written[2]!)

    expect(frame).toContain('▸ typecheck ')
    expect(frame).toContain('○ build     waiting')
  })

  it('prints the ends alone off a terminal', () => {
    const { written, stream } = terminal()
    const list = taskList({ ...stream, isTTY: false }, {})

    list.add('lint').done()
    list.add('test').failed()

    expect(written).toHaveLength(2)
    expect(written[0]).toMatch(/^ok: lint \d\.\ds\n$/)
    expect(written[1]).toBe('error: test\n')
  })
})
