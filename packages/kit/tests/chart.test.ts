import { describe, expect, test } from 'bun:test'
import { bar, barChart, keyValue, sparkline, tree } from '../src/chart'
import { stripAnsi } from '../src/text'

describe('chart', () => {
  test('sparkline scales between the smallest and largest value', () => {
    expect(sparkline([1, 2, 3, 4, 5, 6, 7, 8])).toBe('▁▂▃▄▅▆▇█')
    expect(sparkline([5, 5, 5])).toBe('▄▄▄')
    expect(sparkline([])).toBe('')
  })

  test('bar fills in proportion with half-cell precision and clamps', () => {
    const plain = { stream: {}, env: {}, width: 10 }

    expect(bar(0.5, plain)).toBe('━━━━━─────')
    expect(bar(2, plain)).toBe('━━━━━━━━━━')
    expect(bar(-1, plain)).toBe('──────────')
    expect(bar(0.5, { stream: { isTTY: true }, env: {}, width: 2 })).toBe('\x1B[38;5;147m━\x1B[39m\x1B[38;5;103m─\x1B[39m')
    expect(stripAnsi(bar(0.25, { stream: { isTTY: true }, env: {}, width: 2 }))).toBe('╸─')
    expect(stripAnsi(bar(0.75, { stream: { isTTY: true }, env: {}, width: 2 }))).toBe('━╸')
    // A full bar shows the whole shift from the first end of the gradient to the second, a part of one only the start of it.
    expect(bar(1, { stream: { isTTY: true }, env: { COLORTERM: 'truecolor' }, width: 2 })).toBe('\x1B[38;2;165;180;252m━\x1B[39m\x1B[38;2;125;211;252m━\x1B[39m')
  })

  test('bar takes a colour or a gradient of its own over the theme\'s, over a thin hairline track', () => {
    const terminal = { stream: { isTTY: true }, env: { COLORTERM: 'truecolor' }, width: 2 }

    expect(bar(0.5, { ...terminal, color: 'red' })).toBe('\x1B[31m━\x1B[39m\x1B[38;2;126;138;156m─\x1B[39m')
    expect(bar(1, { ...terminal, gradient: ['#ff0000', '#0000ff'] })).toBe('\x1B[38;2;255;0;0m━\x1B[39m\x1B[38;2;0;0;255m━\x1B[39m')
    expect(bar(1, { ...terminal, color: 'red', gradient: ['#ff0000', '#0000ff'] })).toBe('\x1B[38;2;255;0;0m━\x1B[39m\x1B[38;2;0;0;255m━\x1B[39m')
  })

  test('bar draws both parts with a glyph of its own on a terminal', () => {
    expect(bar(0.5, { stream: { isTTY: true }, env: {}, width: 2, color: 'red', glyph: '█' })).toBe('\x1B[31m█\x1B[39m\x1B[2m█\x1B[22m')
  })

  test('bar prints the same off a terminal and for an agent whatever colour it is given', () => {
    expect(bar(0.5, { stream: {}, env: {}, width: 4, color: 'red', gradient: ['#ff0000', '#0000ff'], glyph: '█' })).toBe('━━──')
    expect(bar(0.5, { stream: { isTTY: true }, env: { CLAUDECODE: '1' }, color: 'red' })).toBe('50%')
  })

  test('keyValue left-aligns off a terminal and right-aligns muted keys on a terminal', () => {
    expect(keyValue([['state', 'open'], ['labels', 'a, b']], { stream: {}, env: {} })).toBe('state   open\nlabels  a, b')
    expect(keyValue([['state', 'open'], ['labels', 'a, b']], { stream: { isTTY: true }, env: {} })).toBe(' \x1B[38;5;248mstate\x1B[39m  open\n\x1B[38;5;248mlabels\x1B[39m  a, b')
  })

  test('barChart draws no bars off a terminal and right-aligns the numbers', () => {
    expect(barChart([['ft', 40], ['db', 4]], { width: 10, stream: {}, env: {} })).toBe('ft  40\ndb   4')
  })

  test('draws nothing an agent cannot read: fractions, numbers, tabs and indents', () => {
    const agent = { stream: { isTTY: true }, env: { CLAUDECODE: '1' } }

    expect(barChart([['ft', 42], ['db', 30], ['pick', 7]], agent)).toBe('ft\t42/42\ndb\t30/42\npick\t7/42')
    expect(bar(0.5, agent)).toBe('50%')
    expect(sparkline([1, 5, 3], agent)).toBe('1 5 3')
    expect(keyValue([['state', 'open'], ['labels', 'ux']], agent)).toBe('state\topen\nlabels\tux')
    expect(tree([{ label: 'packages', children: [{ label: 'kit', children: [{ label: 'src' }] }, { label: 'ft' }] }], agent)).toBe('packages\n  kit\n    src\n  ft')
  })

  test('barChart scales to the largest value on a terminal and optionally prints share percentages', () => {
    const drawn = stripAnsi(barChart([['ft', 40], ['db', 4]], { width: 10, stream: { isTTY: true }, env: {} }))

    expect(drawn).toBe('ft  ━━━━━━━━━━  40\ndb  ━─────────   4')
    expect(stripAnsi(barChart([['ft', 30], ['db', 10]], { width: 10, share: true, stream: { isTTY: true }, env: {} }))).toBe('ft  ━━━━━━━━━━  30  75%\ndb  ━━━╸──────  10  25%')
  })
})

describe('tree', () => {
  const roots = [{ label: 'packages', children: [{ label: 'kit', children: [{ label: 'src' }, { label: 'tests' }] }, { label: 'ft' }] }, { label: 'README.md' }]

  test('draws ├─ and └─ branches with │ continuations and optional right-aligned details', () => {
    expect(tree(roots, { stream: {}, env: {} })).toBe('packages/\n├─ kit/\n│  ├─ src\n│  └─ tests\n└─ ft\nREADME.md')
    expect(tree([{ label: 'src', children: [{ label: 'a.ts', detail: '6.4 kB' }, { label: 'theme.ts', detail: '13.2 kB' }] }], { stream: {}, env: {} })).toBe('src/\n├─ a.ts       6.4 kB\n└─ theme.ts  13.2 kB')
  })

  test('tints connectors in hairline and folders bold in path on a terminal', () => {
    const drawn = tree([{ label: 'a', children: [{ label: 'b' }] }], { stream: { isTTY: true }, env: {} })

    expect(drawn).toBe('\x1B[1m\x1B[38;5;117ma/\x1B[39m\x1B[22m\n\x1B[38;5;103m└─ \x1B[39mb')
    expect(sparkline([1, 2], { stream: { isTTY: true }, env: {} })).toBe('\x1B[38;5;147m▁\x1B[39m\x1B[38;5;117m█\x1B[39m')
    expect(sparkline([1, 2], { stream: {}, env: {} })).toBe('▁█')
  })
})
