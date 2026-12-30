import type { Colors } from './style'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { findUp } from './config'
import { mainConfigPath, readMainConfig, userConfigPath } from './user-config'

export type Role = 'accent' | 'id' | 'path' | 'label' | 'value' | 'hairline'
export type Mark = 'ok' | 'warn' | 'problem' | 'note' | 'plan'
export type Status = 'passed' | 'failed' | 'running' | 'queued' | 'skipped'

// A colour is written as an ANSI name or style (`cyan`, `redBright`, `bold`), several of them (`bold cyan`), a 256-colour index or `#rrggbb`.
export type ColorSpec = string | number

type Env = Record<string, string | undefined>

export interface Theme {
  // The tint of each kind of data, of each mark and of each status.
  colors: Record<Role | Mark | Status, ColorSpec>
  // The symbol each mark and status draws on a terminal, the bar, half-bar and track glyphs, the header mark, section rule and tree connectors.
  glyphs: Record<Mark | Status | 'bar' | 'halfBar' | 'track' | 'rule' | 'corner' | 'head' | 'branch' | 'last' | 'open' | 'leaf' | 'guide', string>
  // The tints a bin's header can take, picked by its name, and the bins that choose their own.
  accents: ColorSpec[]
  bins: Record<string, ColorSpec>
  // The two `#rrggbb` ends a bar and a sparkline blend between as the value grows, or none to draw them in the accent.
  gradient: [string, string] | undefined
}

type Triple = [number, number, number]

function toLinear(channel: number): number {
  const value = channel / 255

  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const fromLinear = (value: number): number => Math.round(255 * Math.min(1, Math.max(0, value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055)))

// A `#rrggbb` colour in OKLab, where equal steps look equal; the formulas are Björn Ottosson's, a few lines that cost less to run and to load than a colour library.
function toOklab(hex: string): Triple {
  const [r, g, b] = [1, 3, 5].map(at => toLinear(Number.parseInt(hex.slice(at, at + 2), 16))) as Triple
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}

function fromOklab([lightness, a, b]: Triple): string {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const channels = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]

  return `#${channels.map(channel => fromLinear(channel).toString(16).padStart(2, '0')).join('')}`
}

// The ends of a gradient in OKLab, converted once per pair rather than for every cell drawn.
const ENDS = new Map<string, [Triple, Triple]>()

// The colour a ratio between 0 and 1 takes between two `#rrggbb` ends, blended in OKLab so the middle keeps the ends' lightness and saturation.
function blend(gradient: [string, string], ratio: number): string {
  const key = gradient.join()
  let ends = ENDS.get(key)

  if (ends === undefined) {
    ends = [toOklab(gradient[0]), toOklab(gradient[1])]
    ENDS.set(key, ends)
  }

  const at = Math.min(1, Math.max(0, ratio))
  const [from, to] = ends

  return fromOklab(from.map((start, index) => start + (to[index]! - start) * at) as Triple)
}

// The colour a ratio between 0 and 1 takes on the theme's gradient, undefined when the theme has none.
export function gradientAt(theme: Theme, ratio: number): string | undefined {
  return theme.gradient === undefined ? undefined : blend(theme.gradient, ratio)
}

const DEFAULT: Theme = {
  colors: { accent: '#7dd3fc', id: '#ecd8a6', path: '#93c5fd', label: '#9aa5b4', value: 'bold', hairline: '#7e8a9c', ok: '#7ee787', warn: '#f2cc60', problem: '#ff8b8b', note: '#9aa5b4', plan: '#c4b5fd', passed: '#7ee787', failed: '#ff8b8b', running: '#7dd3fc', queued: '#f2cc60', skipped: '#9aa5b4' },
  glyphs: { ok: '✓', warn: '▲', problem: '✗', note: '›', plan: '◇', passed: '✓', failed: '✗', running: '●', queued: '○', skipped: '-', bar: '━', halfBar: '╸', track: '─', rule: '─', corner: '╭', head: '▸', branch: '├', last: '└', open: '•', leaf: '·', guide: '│' },
  accents: ['#7dd3fc', '#c4b5fd', '#7ee787', '#93c5fd', '#f2cc60', '#ff8b8b'],
  bins: {},
  gradient: ['#a5b4fc', '#7dd3fc'],
}

const BRIGHT: Partial<Theme['colors']> = { accent: 'cyanBright', id: 'yellowBright', path: 'blueBright', label: 'white', value: 'bold whiteBright', hairline: 'white', ok: 'greenBright', warn: 'yellowBright', problem: 'redBright', note: 'white', plan: 'magentaBright', passed: 'greenBright', failed: 'redBright', running: 'cyanBright', queued: 'yellowBright', skipped: 'white' }
const LIGHT: Partial<Theme['colors']> = { accent: '#0369a1', id: '#b45309', path: '#1d4ed8', label: '#52525b', value: 'bold', hairline: '#a1a1aa', ok: '#15803d', warn: '#b45309', problem: '#b91c1c', note: '#52525b', plan: '#7e22ce', passed: '#15803d', failed: '#b91c1c', running: '#0369a1', queued: '#b45309', skipped: '#52525b' }
const MONO: Partial<Theme['colors']> = { accent: 'bold', id: 'bold', path: 'underline', label: 'dim', value: 'bold', hairline: 'dim', ok: 'bold', warn: 'bold', problem: 'bold', note: 'dim', plan: 'dim', passed: 'bold', failed: 'bold', running: 'bold', queued: 'dim', skipped: 'dim' }
const ASCII: Partial<Theme['glyphs']> = { ok: '+', warn: '!', problem: 'x', note: '>', plan: '?', passed: '+', failed: 'x', running: '*', queued: 'o', skipped: '-', bar: '#', halfBar: '#', track: '-', rule: '-', corner: '+', head: '>', branch: '+', last: '+', open: '*', leaf: '-', guide: '|' }

// Named themes, each a patch over the default one.
export const PRESETS: Record<string, { colors?: Partial<Theme['colors']>, glyphs?: Partial<Theme['glyphs']>, accents?: ColorSpec[], gradient?: Theme['gradient'] }> = {
  'default': {},
  'high-contrast': { colors: BRIGHT, accents: ['cyanBright', 'magentaBright', 'greenBright', 'blueBright', 'yellowBright', 'redBright'], gradient: ['#d8b4fe', '#a5f3fc'] },
  'light': { colors: LIGHT, accents: ['#0369a1', '#7e22ce', '#15803d', '#1d4ed8', '#b45309', '#b91c1c'], gradient: ['#7c3aed', '#0284c7'] },
  'mono': { colors: MONO, accents: ['bold'], gradient: undefined },
  'ascii': { glyphs: ASCII },
}

const STYLES = new Set(['bold', 'dim', 'italic', 'underline', 'inverse', 'strikethrough', 'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray', 'grey', 'blackBright', 'redBright', 'greenBright', 'yellowBright', 'blueBright', 'magentaBright', 'cyanBright', 'whiteBright'])
const HEX = /^#[0-9a-f]{6}$/i
const CONTROL = /\p{Cc}/u
// More than a theme file could be, so one that is not a theme is not read whole.
const MAX_FILE_BYTES = 64 * 1024
const SPACES = /\s+/

// Whether `spec` reads as a colour, so a typo in a theme is told about instead of drawn as nothing.
export function isColorSpec(spec: unknown): spec is ColorSpec {
  if (typeof spec === 'number')
    return Number.isInteger(spec) && spec >= 0 && spec <= 255

  return typeof spec === 'string' && spec.trim() !== '' && spec.trim().split(SPACES).every(token => STYLES.has(token) || HEX.test(token))
}

function cubeLevel(channel: number): number {
  if (channel < 48)
    return 0

  return channel < 115 ? 1 : Math.trunc((channel - 35) / 40)
}

// The 256-colour index nearest to `#rrggbb`: the closer of the nearest 6x6x6 cube colour and the nearest grey-ramp step, by squared RGB distance.
export function nearest256(hex: string): number {
  const rgb = Number.parseInt(hex.slice(1), 16)
  const r = (rgb >> 16) & 255
  const g = (rgb >> 8) & 255
  const b = rgb & 255
  const rl = cubeLevel(r)
  const gl = cubeLevel(g)
  const bl = cubeLevel(b)
  const cr = rl === 0 ? 0 : 55 + rl * 40
  const cg = gl === 0 ? 0 : 55 + gl * 40
  const cb = bl === 0 ? 0 : 55 + bl * 40
  const cubeDist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2
  const grey = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)))
  const gv = 8 + grey * 10
  const greyDist = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2

  return greyDist < cubeDist ? 232 + grey : 16 + 36 * rl + 6 * gl + bl
}

// Whether the terminal says it draws 24-bit colour, which `COLORTERM` announces.
function hasTrueColor(env: Env): boolean {
  return env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit'
}

// `colors` carrying the styles `spec` names, on top of whatever it already carries; a `#rrggbb` becomes its nearest 256-colour index where the terminal does not announce truecolour.
export function tinted(colors: Colors, spec: ColorSpec, env: Env = process.env): Colors {
  if (typeof spec === 'number')
    return colors.ansi256(spec)

  return spec.trim().split(SPACES).reduce((chain, token) => {
    if (HEX.test(token))
      return hasTrueColor(env) ? chain.hex(token) : chain.ansi256(nearest256(token))

    return (chain as unknown as Record<string, Colors | undefined>)[token] ?? chain
  }, colors)
}

// The look of one bar over the theme's: a gradient of its own wins over a single colour, and `glyph`, one column wide, replaces the theme's bar glyph.
export interface BarStyle {
  color?: ColorSpec | undefined
  gradient?: [string, string] | undefined
  glyph?: string | undefined
}

// The colour spec for cell `index` of a `width`-cell bar on the gradient or custom style.
export function barColorAt(theme: Theme, index: number, width: number, { color, gradient }: BarStyle = {}): ColorSpec {
  const at = width <= 1 ? 0 : index / (width - 1)

  return gradient === undefined ? color ?? gradientAt(theme, at) ?? theme.colors.accent : blend(gradient, at)
}

// `cells` glyphs drawn from the start of a bar `width` cells long, each on the gradient at its own place, so the colour shifts along the bar and a full one shows the whole blend; the accent when the theme has no gradient. `tint` replaces the theme's colours for this bar.
export function shaded(theme: Theme, colors: Parameters<typeof tinted>[0], glyph: string, cells: number, width: number, env: Env = process.env, style: BarStyle = {}): string {
  return Array.from({ length: cells }, (_, index) => tinted(colors, barColorAt(theme, index, width, style), env)(glyph)).join('')
}

// Draws a filled/half/track bar of `width` columns on a terminal: `━` + `╸` over thin `─` track by default, or whole custom `glyph` cells when overridden.
export function renderBar(theme: Theme, colors: Parameters<typeof tinted>[0], ratio: number, width: number, env: Env = process.env, style: BarStyle = {}): string {
  const clamped = Math.min(1, Math.max(0, ratio))
  const cell = style.glyph ?? theme.glyphs.bar
  const useHalf = style.glyph === undefined && theme.glyphs.halfBar !== theme.glyphs.bar
  const units = useHalf ? Math.round(clamped * width * 2) : Math.round(clamped * width) * 2
  const full = Math.floor(units / 2)
  const half = units % 2
  const empty = Math.max(0, width - full - half)
  const filled = shaded(theme, colors, cell, full, width, env, style)
  const cap = half === 1 ? tinted(colors, barColorAt(theme, full, width, style), env)(theme.glyphs.halfBar) : ''
  let track = ''

  if (empty > 0)
    track = style.glyph === undefined ? tinted(colors, theme.colors.hairline, env)(theme.glyphs.track.repeat(empty)) : colors.dim(cell.repeat(empty))

  return `${filled}${cap}${track}`
}

export interface ThemeSettings {
  env?: Env
  from?: string
  home?: string
  // Where a problem with a theme file is told; stderr by default, each message once.
  warn?: (message: string) => void
}

export interface LoadedTheme {
  theme: Theme
  // The files read, the global one first, and the preset applied.
  sources: string[]
  preset: string
}

interface ThemeFile {
  preset?: unknown
  colors?: unknown
  glyphs?: unknown
  accents?: unknown
  bins?: unknown
  gradient?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The theme file at `path`, or undefined when there is none or it is not an object; a problem is told through `warn` rather than thrown.
function readThemeFile(path: string, warn: (message: string) => void): ThemeFile | undefined {
  try {
    const stat = statSync(path, { throwIfNoEntry: false })

    if (stat === undefined)
      return undefined

    // A device, a pipe or a huge file behind a symlink would hang or exhaust a CLI that only wanted its colours.
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      warn(`${path} is not a regular file under ${MAX_FILE_BYTES / 1024} KiB, theme ignored`)

      return undefined
    }

    const parsed: unknown = Bun.JSONC.parse(readFileSync(path, 'utf8'))

    if (isRecord(parsed))
      return parsed

    warn(`${path} is not a JSON object, theme ignored`)
  }
  catch (error) {
    warn(`${path} does not parse (${error instanceof Error ? error.message : String(error)}), theme ignored`)
  }

  return undefined
}

// The name of the preset applied, undefined when `name` is none or no preset.
function applyPreset(theme: Theme, name: unknown, warn: (message: string) => void, where: string): string | undefined {
  if (name === undefined)
    return undefined

  if (typeof name !== 'string' || !Object.hasOwn(PRESETS, name)) {
    warn(`${where}: no preset ${String(name)}, one of ${Object.keys(PRESETS).join(', ')}`)

    return undefined
  }

  const preset = PRESETS[name]!

  if (preset.colors !== undefined) {
    for (const [key, value] of Object.entries(preset.colors))
      theme.colors[key as keyof Theme['colors']] = value
  }

  if (preset.glyphs !== undefined) {
    for (const [key, value] of Object.entries(preset.glyphs))
      theme.glyphs[key as keyof Theme['glyphs']] = value
  }

  if (preset.accents !== undefined)
    theme.accents = [...preset.accents]

  if (Object.hasOwn(preset, 'gradient'))
    theme.gradient = preset.gradient

  return name
}

// A key unknown to the theme, or a value that is no colour or no glyph, is told about and left out; the rest of the file still applies.
function applyFile(theme: Theme, file: ThemeFile, where: string, warn: (message: string) => void): void {
  if (isRecord(file.colors)) {
    for (const [key, value] of Object.entries(file.colors)) {
      if (!Object.hasOwn(DEFAULT.colors, key))
        warn(`${where}: no colour ${key}, one of ${Object.keys(DEFAULT.colors).join(', ')}`)
      else if (!isColorSpec(value))
        warn(`${where}: colour ${key} is not an ANSI name, \`#rrggbb\` or a number up to 255`)
      else
        theme.colors[key as keyof Theme['colors']] = value
    }
  }

  if (isRecord(file.glyphs)) {
    for (const [key, value] of Object.entries(file.glyphs)) {
      if (!Object.hasOwn(DEFAULT.glyphs, key))
        warn(`${where}: no glyph ${key}, one of ${Object.keys(DEFAULT.glyphs).join(', ')}`)
      else if (typeof value !== 'string' || CONTROL.test(value) || Bun.stringWidth(value) !== 1)
        warn(`${where}: glyph ${key} must be one visible character wide, with no control character`)
      else
        theme.glyphs[key as keyof Theme['glyphs']] = value
    }
  }

  if (Array.isArray(file.accents) && file.accents.length > 0 && file.accents.every(isColorSpec))
    theme.accents = [...file.accents]
  else if (file.accents !== undefined)
    warn(`${where}: accents must be a non-empty list of colours`)

  if (file.gradient === null)
    theme.gradient = undefined
  else if (Array.isArray(file.gradient) && file.gradient.length === 2 && file.gradient.every(end => typeof end === 'string' && HEX.test(end)))
    theme.gradient = [file.gradient[0] as string, file.gradient[1] as string]
  else if (file.gradient !== undefined)
    warn(`${where}: gradient must be two \`#rrggbb\` colours, or null for none`)

  if (isRecord(file.bins)) {
    for (const [bin, value] of Object.entries(file.bins)) {
      if (isColorSpec(value))
        theme.bins[bin] = value
      else
        warn(`${where}: bin ${bin} has no valid colour`)
    }
  }
}

// A project config is looked for up to the repository root or the home folder, never in a folder above them where a stranger's file could sit.
function endsWalk(home: string): (dir: string) => boolean {
  return dir => dir === resolve(home) || existsSync(join(dir, '.git'))
}

const warned = new Set<string>()

// A problem with a theme file is told once per process, on stderr, and never changes a command's output or exit code.
function warnOnce(message: string): void {
  if (warned.has(message))
    return

  warned.add(message)
  process.stderr.write(`warning: theme ${message}\n`)
}

function isPath(chosen: string): boolean {
  return chosen.includes('/') || chosen.endsWith('.json')
}

// The default theme, then the global file `~/.config/kaynooo-cli/theme.json`, then the project's `.kaynooo/theme.json` found upward, each over the last, a `preset` in a file applied before them, the nearest file naming one winning. `KIT_THEME` replaces all of that for one run: a preset name alone, or the file it names. Reads JSON only, so a project file cannot run anything.
export function loadTheme({ env = process.env, from = process.cwd(), home = homedir(), warn = warnOnce }: ThemeSettings = {}): LoadedTheme {
  const theme: Theme = { colors: { ...DEFAULT.colors }, glyphs: { ...DEFAULT.glyphs }, accents: [...DEFAULT.accents], bins: Object.create(null) as Theme['bins'], gradient: DEFAULT.gradient }
  const sources: string[] = []
  const chosen = env.KIT_THEME ?? ''
  const wanted = chosen === '' ? [userConfigPath('theme', { home, xdg: env.XDG_CONFIG_HOME }), findUp(join('.kaynooo', 'theme.json'), from, endsWalk(home))] : []

  if (isPath(chosen))
    wanted.push(resolve(from, chosen))

  const files: { path: string, file: ThemeFile }[] = []

  if (chosen === '') {
    const mainTheme = readMainConfig({ home, xdg: env.XDG_CONFIG_HOME }).theme

    if (isRecord(mainTheme))
      files.push({ path: `${mainConfigPath({ home, xdg: env.XDG_CONFIG_HOME })}#theme`, file: mainTheme })
  }

  for (const path of wanted) {
    const file = path === undefined ? undefined : readThemeFile(path, warn)

    if (path !== undefined && file !== undefined)
      files.push({ path, file })
  }

  let preset = 'default'

  if (chosen !== '' && !isPath(chosen)) {
    preset = applyPreset(theme, chosen, warn, 'KIT_THEME') ?? preset
  }
  else {
    // The nearest file naming a preset wins, so a project can pick one over the global choice.
    const named = files.findLast(({ file }) => file.preset !== undefined)

    if (named !== undefined)
      preset = applyPreset(theme, named.file.preset, warn, named.path) ?? preset
  }

  for (const { path, file } of files) {
    applyFile(theme, file, path, warn)
    sources.push(path)
  }

  return { theme, sources, preset }
}

let current: LoadedTheme | undefined
let currentKey = ''

// The theme in force for this process, read once; it follows the folder and `KIT_THEME` it was read for, so a test changing either gets its own. Callers ask for it only where colour is drawn, so a run that draws none reads no file.
export function activeTheme(): LoadedTheme {
  const key = `${process.cwd()}\0${process.env.KIT_THEME ?? ''}\0${process.env.XDG_CONFIG_HOME ?? ''}`

  if (current === undefined || key !== currentKey) {
    current = loadTheme()
    currentKey = key
  }

  return current
}
