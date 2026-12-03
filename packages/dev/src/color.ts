export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

export interface HslChannels {
  h: number
  s: number
  l: number
  a: number
}

export interface OklchChannels {
  l: number
  c: number
  h: number
  a: number
}

export interface ColorInfo {
  input: string
  hex: string
  rgb: string
  hsl: string
  oklch: string
  channels: {
    rgb: { r: number, g: number, b: number, a: number }
    hsl: HslChannels
    oklch: OklchChannels
  }
  luminance: number
}

export interface ContrastResult {
  against: string
  ratio: number
  aa: { normal: boolean, large: boolean }
  aaa: { normal: boolean, large: boolean }
}

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const FUNC_RE = /^(rgba?|hsla?|oklch)\(([^()]*)\)$/i
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
const PERCENT_RE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))%$/
const ANGLE_RE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(deg|rad|grad|turn)?$/i
const WHITESPACE = /\s+/

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  const rounded = Math.round(value * factor) / factor

  return Object.is(rounded, -0) ? 0 : rounded
}

function trimNumber(value: number, decimals: number): string {
  return String(roundTo(value, decimals))
}

function normalizeHue(degrees: number): number {
  const normalized = ((degrees % 360) + 360) % 360

  return normalized === 360 ? 0 : normalized
}

function parseNumber(token: string, label: string): number {
  if (!NUMBER_RE.test(token))
    throw new Error(`invalid ${label}: ${token}`)

  const value = Number(token)

  if (!Number.isFinite(value))
    throw new TypeError(`invalid ${label}: ${token}`)

  return value
}

function parsePercent(token: string, label: string): number {
  const match = PERCENT_RE.exec(token)

  if (match === null)
    throw new Error(`invalid ${label}: ${token}`)

  const value = Number(match[1])

  if (!Number.isFinite(value) || value < 0 || value > 100)
    throw new Error(`${label} must be between 0% and 100%, got ${token}`)

  return value
}

function parseAlpha(token: string): number {
  if (PERCENT_RE.test(token))
    return parsePercent(token, 'alpha') / 100

  const value = parseNumber(token, 'alpha')

  if (value < 0 || value > 1)
    throw new Error(`alpha must be between 0 and 1, got ${token}`)

  return value
}

function parseAngle(token: string, allowNone = false): number {
  if (allowNone && token.toLowerCase() === 'none')
    return 0

  const match = ANGLE_RE.exec(token)

  if (match === null)
    throw new Error(`invalid hue angle: ${token}`)

  const value = Number(match[1])
  const unit = (match[2] ?? 'deg').toLowerCase()

  if (!Number.isFinite(value))
    throw new TypeError(`invalid hue angle: ${token}`)

  if (unit === 'rad')
    return normalizeHue((value * 180) / Math.PI)

  if (unit === 'grad')
    return normalizeHue(value * 0.9)

  return unit === 'turn' ? normalizeHue(value * 360) : normalizeHue(value)
}

function splitFunctionArgs(body: string, allowComma: boolean): { channels: [string, string, string], alpha?: string } {
  const trimmed = body.trim()

  if (trimmed === '')
    throw new Error('empty color arguments')

  if (trimmed.includes(',')) {
    if (!allowComma)
      throw new Error('use space-separated syntax (with optional / alpha)')

    if (trimmed.includes('/'))
      throw new Error('cannot mix commas and "/" in a color function')

    const parts = trimmed.split(',').map(part => part.trim())

    if ((parts.length !== 3 && parts.length !== 4) || parts.includes(''))
      throw new Error('expected 3 or 4 comma-separated arguments')

    return parts.length === 4
      ? { channels: [parts[0]!, parts[1]!, parts[2]!], alpha: parts[3]! }
      : { channels: [parts[0]!, parts[1]!, parts[2]!] }
  }

  const slashParts = trimmed.split('/')

  if (slashParts.length > 2)
    throw new Error('expected at most one "/" for alpha')

  const left = slashParts[0]!.trim().split(WHITESPACE).filter(Boolean)

  if (left.length !== 3)
    throw new Error(`expected 3 color channels, got ${left.length}`)

  if (slashParts.length === 2) {
    const right = slashParts[1]!.trim()

    if (right === '' || WHITESPACE.test(right))
      throw new Error('expected a single alpha value after "/"')

    return { channels: [left[0]!, left[1]!, left[2]!], alpha: right }
  }

  return { channels: [left[0]!, left[1]!, left[2]!] }
}

function parseHex(hex: string): Rgba {
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0]! + hex[0]!, 16) / 255
    const g = Number.parseInt(hex[1]! + hex[1]!, 16) / 255
    const b = Number.parseInt(hex[2]! + hex[2]!, 16) / 255
    const a = hex.length === 4 ? Number.parseInt(hex[3]! + hex[3]!, 16) / 255 : 1

    return { r, g, b, a }
  }

  const r = Number.parseInt(hex.slice(0, 2), 16) / 255
  const g = Number.parseInt(hex.slice(2, 4), 16) / 255
  const b = Number.parseInt(hex.slice(4, 6), 16) / 255
  const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1

  return { r, g, b, a }
}

function parseRgbChannel(token: string): number {
  if (PERCENT_RE.test(token))
    return parsePercent(token, 'RGB channel') / 100

  const value = parseNumber(token, 'RGB channel')

  if (value < 0 || value > 255)
    throw new Error(`RGB channel must be between 0 and 255, got ${token}`)

  return value / 255
}

function hslToRgba(h: number, sPercent: number, lPercent: number, a: number): Rgba {
  const s = sPercent / 100
  const l = lPercent / 100
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = normalizeHue(h) / 60
  const x = c * (1 - Math.abs((hp % 2) - 1))
  let r1 = 0
  let g1 = 0
  let b1 = 0

  if (hp >= 0 && hp < 1)
    [r1, g1, b1] = [c, x, 0]
  else if (hp >= 1 && hp < 2)
    [r1, g1, b1] = [x, c, 0]
  else if (hp >= 2 && hp < 3)
    [r1, g1, b1] = [0, c, x]
  else if (hp >= 3 && hp < 4)
    [r1, g1, b1] = [0, x, c]
  else if (hp >= 4 && hp < 5)
    [r1, g1, b1] = [x, 0, c]
  else
    [r1, g1, b1] = [c, 0, x]

  const m = l - c / 2

  return { r: clamp01(r1 + m), g: clamp01(g1 + m), b: clamp01(b1 + m), a }
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(channel: number): number {
  if (channel <= 0)
    return 0

  if (channel >= 1)
    return 1

  return channel <= 0.0031308 ? 12.92 * channel : 1.055 * (channel ** (1 / 2.4)) - 0.055
}

function oklchToRgba(l: number, c: number, h: number, alpha: number): Rgba {
  const hRad = (normalizeHue(h) * Math.PI) / 180
  const aOk = c * Math.cos(hRad)
  const bOk = c * Math.sin(hRad)

  const lPrime = l + 0.3963377774 * aOk + 0.2158037573 * bOk
  const mPrime = l - 0.1055613458 * aOk - 0.0638541728 * bOk
  const sPrime = l - 0.0894841775 * aOk - 1.291485548 * bOk

  const l3 = lPrime * lPrime * lPrime
  const m3 = mPrime * mPrime * mPrime
  const s3 = sPrime * sPrime * sPrime

  const linR = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3
  const linG = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3
  const linB = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3

  return {
    r: clamp01(linearToSrgb(linR)),
    g: clamp01(linearToSrgb(linG)),
    b: clamp01(linearToSrgb(linB)),
    a: alpha,
  }
}

export function parseColor(input: string): Rgba {
  const trimmed = input.trim()
  const hexMatch = HEX_RE.exec(trimmed)

  if (hexMatch !== null)
    return parseHex(hexMatch[1]!)

  const funcMatch = FUNC_RE.exec(trimmed)

  if (funcMatch === null)
    throw new Error(`unrecognized color: ${input}`)

  const name = funcMatch[1]!.toLowerCase()
  const body = funcMatch[2]!

  if (name === 'rgb' || name === 'rgba') {
    const { channels, alpha } = splitFunctionArgs(body, true)

    return {
      r: parseRgbChannel(channels[0]),
      g: parseRgbChannel(channels[1]),
      b: parseRgbChannel(channels[2]),
      a: alpha === undefined ? 1 : parseAlpha(alpha),
    }
  }

  if (name === 'hsl' || name === 'hsla') {
    const { channels, alpha } = splitFunctionArgs(body, true)
    const h = parseAngle(channels[0], true)
    const s = parsePercent(channels[1], 'saturation')
    const l = parsePercent(channels[2], 'lightness')

    return hslToRgba(h, s, l, alpha === undefined ? 1 : parseAlpha(alpha))
  }

  const { channels, alpha } = splitFunctionArgs(body, false)
  const l = PERCENT_RE.test(channels[0]) ? parsePercent(channels[0], 'lightness') / 100 : parseNumber(channels[0], 'lightness')

  if (l < 0 || l > 1)
    throw new Error(`oklch lightness must be between 0 and 1 (or 0% and 100%), got ${channels[0]}`)

  const c = PERCENT_RE.test(channels[1]) ? (parsePercent(channels[1], 'chroma') / 100) * 0.4 : parseNumber(channels[1], 'chroma')

  if (c < 0)
    throw new Error(`oklch chroma must be non-negative, got ${channels[1]}`)

  const h = parseAngle(channels[2], true)

  return oklchToRgba(l, c, h, alpha === undefined ? 1 : parseAlpha(alpha))
}

export function rgbaToHex(color: Rgba): string {
  const toByte = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0')
  const alphaByte = Math.round(clamp01(color.a) * 255)
  const base = `#${toByte(color.r)}${toByte(color.g)}${toByte(color.b)}`

  return alphaByte < 255 ? `${base}${alphaByte.toString(16).padStart(2, '0')}` : base
}

export function rgbaToRgbChannels(color: Rgba): { r: number, g: number, b: number, a: number } {
  return {
    r: Math.round(clamp01(color.r) * 255),
    g: Math.round(clamp01(color.g) * 255),
    b: Math.round(clamp01(color.b) * 255),
    a: roundTo(clamp01(color.a), 4),
  }
}

export function rgbaToHsl(color: Rgba): HslChannels {
  const r = clamp01(color.r)
  const g = clamp01(color.g)
  const b = clamp01(color.b)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const delta = max - min
  const l = (max + min) / 2
  let h = 0
  let s = 0

  if (delta > 0) {
    s = delta / (1 - Math.abs(2 * l - 1))

    if (max === r)
      h = 60 * (((g - b) / delta) % 6)
    else if (max === g)
      h = 60 * ((b - r) / delta + 2)
    else
      h = 60 * ((r - g) / delta + 4)
  }

  return {
    h: roundTo(normalizeHue(h), 1),
    s: roundTo(s * 100, 1),
    l: roundTo(l * 100, 1),
    a: roundTo(clamp01(color.a), 4),
  }
}

export function rgbaToOklch(color: Rgba): OklchChannels {
  const linR = srgbToLinear(clamp01(color.r))
  const linG = srgbToLinear(clamp01(color.g))
  const linB = srgbToLinear(clamp01(color.b))

  const l = Math.cbrt(0.4122214708 * linR + 0.5363325363 * linG + 0.0514459929 * linB)
  const m = Math.cbrt(0.2119034982 * linR + 0.6806995451 * linG + 0.1073969566 * linB)
  const s = Math.cbrt(0.0883024619 * linR + 0.2817188376 * linG + 0.6299787005 * linB)

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const aOk = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bOk = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s

  const C = Math.hypot(aOk, bOk)
  const H = C < 1e-6 ? 0 : normalizeHue((Math.atan2(bOk, aOk) * 180) / Math.PI)

  return {
    l: roundTo(L, 4),
    c: roundTo(C < 1e-6 ? 0 : C, 4),
    h: roundTo(H, 2),
    a: roundTo(clamp01(color.a), 4),
  }
}

export function formatRgb(color: Rgba): string {
  const { r, g, b, a } = rgbaToRgbChannels(color)

  return a < 1 ? `rgba(${r}, ${g}, ${b}, ${trimNumber(a, 3)})` : `rgb(${r}, ${g}, ${b})`
}

export function formatHsl(color: Rgba): string {
  const { h, s, l, a } = rgbaToHsl(color)

  return a < 1
    ? `hsla(${trimNumber(h, 1)}, ${trimNumber(s, 1)}%, ${trimNumber(l, 1)}%, ${trimNumber(a, 3)})`
    : `hsl(${trimNumber(h, 1)}, ${trimNumber(s, 1)}%, ${trimNumber(l, 1)}%)`
}

export function formatOklch(color: Rgba): string {
  const { l, c, h, a } = rgbaToOklch(color)

  return a < 1
    ? `oklch(${trimNumber(l, 4)} ${trimNumber(c, 4)} ${trimNumber(h, 2)} / ${trimNumber(a, 3)})`
    : `oklch(${trimNumber(l, 4)} ${trimNumber(c, 4)} ${trimNumber(h, 2)})`
}

// WCAG 2.1 relative luminance in [0, 1].
export function relativeLuminance(color: Rgba): number {
  const r = srgbToLinear(clamp01(color.r))
  const g = srgbToLinear(clamp01(color.g))
  const b = srgbToLinear(clamp01(color.b))

  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function compositeOver(foreground: Rgba, background: Rgba): Rgba {
  if (foreground.a >= 1)
    return foreground

  const alpha = clamp01(foreground.a)

  return {
    r: foreground.r * alpha + background.r * (1 - alpha),
    g: foreground.g * alpha + background.g * (1 - alpha),
    b: foreground.b * alpha + background.b * (1 - alpha),
    a: 1,
  }
}

export function contrastRatio(foreground: Rgba, background: Rgba): number {
  const effectiveFg = compositeOver(foreground, background)
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(background)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)

  return (lighter + 0.05) / (darker + 0.05)
}

export function evaluateContrast(foreground: Rgba, background: Rgba): ContrastResult {
  const ratio = contrastRatio(foreground, background)

  return {
    against: rgbaToHex(background),
    ratio: roundTo(ratio, 2),
    aa: { normal: ratio >= 4.5, large: ratio >= 3 },
    aaa: { normal: ratio >= 7, large: ratio >= 4.5 },
  }
}

export function inspectColor(input: string): ColorInfo {
  const rgba = parseColor(input)

  return {
    input: input.trim(),
    hex: rgbaToHex(rgba),
    rgb: formatRgb(rgba),
    hsl: formatHsl(rgba),
    oklch: formatOklch(rgba),
    channels: {
      rgb: rgbaToRgbChannels(rgba),
      hsl: rgbaToHsl(rgba),
      oklch: rgbaToOklch(rgba),
    },
    luminance: roundTo(relativeLuminance(rgba), 4),
  }
}
