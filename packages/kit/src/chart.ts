import type { BarStyle } from './theme'
import process from 'node:process'
import { formatPercent, textWidth } from './format'
import { outputMode } from './mode'
import { paint, takesControlCodes } from './style'
import { activeTheme, gradientAt, renderBar, tinted } from './theme'

type Env = Record<string, string | undefined>

const LEVELS = '▁▂▃▄▅▆▇█'
// What a bar is drawn with where there is no colour to tell its two parts apart; a theme only changes the bar on a terminal.
const FILLED = '━'
const EMPTY = '─'

// One block per value, tall in proportion to where it sits between the smallest and the largest; a flat series draws mid-height. For an agent, which cannot read the blocks, the values themselves apart by a space.
export function sparkline(values: number[], { stream = process.stdout, env = process.env }: KeyValueSettings = {}): string {
  if (values.length === 0)
    return ''

  if (outputMode(stream, env) === 'agent')
    return values.join(' ')

  const low = Math.min(...values)
  const span = Math.max(...values) - low

  const levels = values.map(value => span === 0 ? 3 : Math.round((value - low) / span * (LEVELS.length - 1)))

  if (!takesControlCodes(stream, env))
    return levels.map(level => LEVELS[level]).join('')

  const { theme } = activeTheme()
  const colors = paint(stream, env)

  // Each block takes the colour of its height on the gradient, the accent when the theme has none.
  return levels.map(level => tinted(colors, gradientAt(theme, level / (LEVELS.length - 1)) ?? theme.colors.accent, env)(LEVELS[level]!)).join('')
}

export interface BarSettings extends BarStyle {
  width?: number
  stream?: { isTTY?: boolean }
  env?: Env
}

// `━━━━━━━━━━╸─────────` for a ratio between 0 and 1, the filled part and half-cell cap on the theme's gradient over a thin hairline track on a terminal; plain `━` and `─` where there is no colour.
export function bar(ratio: number, { width = 20, stream = process.stdout, env = process.env, color, gradient, glyph }: BarSettings = {}): string {
  if (outputMode(stream, env) === 'agent')
    return formatPercent(Math.min(1, Math.max(0, ratio)))

  const colors = paint(stream, env)
  const filled = Math.round(Math.min(1, Math.max(0, ratio)) * width)

  if (!takesControlCodes(stream, env))
    return `${FILLED.repeat(filled)}${EMPTY.repeat(width - filled)}`

  return renderBar(activeTheme().theme, colors, ratio, width, env, { color, gradient, glyph })
}

export interface KeyValueSettings {
  stream?: { isTTY?: boolean }
  env?: Env
}

// Labels right-aligned in the muted label colour on a terminal (`  Status  200 OK`), left-aligned off a terminal, and tab-separated for an agent.
export function keyValue(pairs: [label: string, value: string][], { stream = process.stdout, env = process.env }: KeyValueSettings = {}): string {
  if (outputMode(stream, env) === 'agent')
    return pairs.map(([label, value]) => `${label}\t${value}`).join('\n')

  const width = Math.max(0, ...pairs.map(([label]) => textWidth(label)))

  if (!takesControlCodes(stream, env))
    return pairs.map(([label, value]) => `${label}${' '.repeat(width - textWidth(label))}  ${value}`).join('\n')

  const colors = paint(stream, env)
  const labelTint = tinted(colors, activeTheme().theme.colors.label, env)

  return pairs.map(([label, value]) => `${' '.repeat(width - textWidth(label))}${labelTint(label)}  ${value}`).join('\n')
}

export interface BarChartSettings extends KeyValueSettings {
  // Columns the bars take, 24 by default.
  width?: number
  // Formats the number at the end of each row.
  format?: (value: number) => string
  // Appends each row's percentage share of the sum.
  share?: boolean
}

// A bar per labelled value, scaled to the largest: `label  ━━━━━━━╸────  42`. For an agent, which cannot read the drawing, each value over the largest instead: `label\t30/42`. Off a terminal the bars are left out: `label  42`.
export function barChart(rows: [label: string, value: number][], { width = 24, format = String, share = false, stream = process.stdout, env = process.env }: BarChartSettings = {}): string {
  const largest = Math.max(0, ...rows.map(([, value]) => value))
  const total = rows.reduce((sum, [, value]) => sum + Math.max(0, value), 0)
  const labels = Math.max(0, ...rows.map(([label]) => textWidth(label)))
  const values = Math.max(0, ...rows.map(([, value]) => textWidth(format(value))))

  if (outputMode(stream, env) === 'agent')
    return rows.map(([label, value]) => `${label}\t${format(value)}/${format(largest)}`).join('\n')

  const drawn = takesControlCodes(stream, env)
  const shareTint = drawn ? tinted(paint(stream, env), activeTheme().theme.colors.label, env) : (text: string) => text
  const shares = share && total > 0 ? rows.map(([, value]) => formatPercent(Math.max(0, value) / total)) : undefined
  const shareWidth = shares === undefined ? 0 : Math.max(0, ...shares.map(textWidth))

  return rows.map(([label, value], index) => {
    const shownValue = format(value)
    const barPart = drawn ? `${bar(largest === 0 ? 0 : value / largest, { width, stream, env })}  ` : ''
    const sharePart = shares === undefined ? '' : `  ${' '.repeat(shareWidth - textWidth(shares[index]!))}${shareTint(shares[index]!)}`

    return `${label}${' '.repeat(labels - textWidth(label))}  ${barPart}${' '.repeat(values - textWidth(shownValue))}${shownValue}${sharePart}`
  }).join('\n')
}

export interface TreeNode {
  label: string
  // Optional muted right-aligned metadata (size, count, etc.).
  detail?: string
  children?: TreeNode[]
}

// The nodes one per line, two spaces deeper per level and no branch drawing, which an agent reads by the indent alone.
function indented(nodes: TreeNode[], indent: string): string {
  return nodes.map(({ label, detail, children = [] }) => [`${indent}${label}${detail === undefined ? '' : `\t${detail}`}`, ...children.length === 0 ? [] : [indented(children, `${indent}  `)]].join('\n')).join('\n')
}

// The nodes one per line with `├─` / `└─` / `│` branch connectors in the hairline colour; folders are bold in the path colour with a trailing slash, and optional details right-align in the muted label colour.
export function tree(roots: TreeNode[], { stream = process.stdout, env = process.env }: KeyValueSettings = {}): string {
  if (outputMode(stream, env) === 'agent')
    return indented(roots, '')

  const terminal = takesControlCodes(stream, env)
  const { theme } = activeTheme()
  const colors = paint(stream, env)
  const branch = terminal ? theme.glyphs.branch : '├'
  const last = terminal ? theme.glyphs.last : '└'
  const rule = terminal ? theme.glyphs.rule : '─'
  const guide = terminal ? theme.glyphs.guide : '│'
  const hair = terminal ? tinted(colors, theme.colors.hairline, env) : (text: string) => text
  const folderTint = terminal ? tinted(colors.bold, theme.colors.path, env) : (text: string) => text
  const detailTint = terminal ? tinted(colors, theme.colors.label, env) : (text: string) => text

  const entries: { left: string, leftWidth: number, detail?: string }[] = []

  function walk(nodes: TreeNode[], ancestors: boolean[]): void {
    for (const [index, { label, detail, children = [] }] of nodes.entries()) {
      const folder = children.length > 0
      const isLast = index === nodes.length - 1
      const prefixRaw = ancestors.length === 0
        ? ''
        : `${ancestors.slice(0, -1).map(cont => cont ? `${guide}  ` : '   ').join('')}${isLast ? last : branch}${rule} `
      const nameRaw = folder ? `${label}/` : label
      const left = `${prefixRaw === '' ? '' : hair(prefixRaw)}${folder ? folderTint(nameRaw) : nameRaw}`

      entries.push({ left, leftWidth: textWidth(prefixRaw) + textWidth(nameRaw), ...detail === undefined ? {} : { detail } })

      if (folder)
        walk(children, [...ancestors, !isLast])
    }
  }

  for (const root of roots) {
    const folder = (root.children?.length ?? 0) > 0
    const nameRaw = folder ? `${root.label}/` : root.label

    entries.push({ left: folder ? folderTint(nameRaw) : nameRaw, leftWidth: textWidth(nameRaw), ...root.detail === undefined ? {} : { detail: root.detail } })

    if (folder)
      walk(root.children!, [true])
  }

  const hasDetail = entries.some(entry => entry.detail !== undefined)

  if (!hasDetail)
    return entries.map(entry => entry.left).join('\n')

  const leftCol = Math.max(...entries.map(entry => entry.leftWidth))
  const detailCol = Math.max(...entries.map(entry => entry.detail === undefined ? 0 : textWidth(entry.detail)))

  return entries.map(({ left, leftWidth, detail }) => {
    if (detail === undefined)
      return left

    const gap = ' '.repeat(Math.max(2, leftCol - leftWidth + 2))
    const pad = ' '.repeat(detailCol - textWidth(detail))

    return `${left}${gap}${pad}${detailTint(detail)}`
  }).join('\n')
}
