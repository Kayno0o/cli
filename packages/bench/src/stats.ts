export interface SummaryStats {
  runs: number
  min: number
  max: number
  mean: number
  median: number
  p95: number
  p99: number
  stddev: number
  samples: number[]
}

export interface WelchResult {
  t: number
  df: number
  pValue: number
  significant: boolean
}

export interface HistogramBucket {
  from: number
  to: number
  count: number
}

// Linear interpolation percentile (R-7) on an already ascending sorted array.
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0)
    return 0

  if (sorted.length === 1)
    return sorted[0]!

  const clamped = Math.min(100, Math.max(0, p))
  const index = (clamped / 100) * (sorted.length - 1)
  const low = Math.floor(index)
  const high = Math.ceil(index)
  const lowVal = sorted[low]!
  const highVal = sorted[high]!

  return lowVal + (highVal - lowVal) * (index - low)
}

export function sampleVariance(values: readonly number[], mean: number): number {
  if (values.length < 2)
    return 0

  let sumSq = 0

  for (const value of values) {
    const diff = value - mean

    sumSq += diff * diff
  }

  return sumSq / (values.length - 1)
}

export function summarize(samples: readonly number[]): SummaryStats {
  if (samples.length === 0) {
    return {
      runs: 0,
      min: 0,
      max: 0,
      mean: 0,
      median: 0,
      p95: 0,
      p99: 0,
      stddev: 0,
      samples: [],
    }
  }

  const sorted = [...samples].sort((a, b) => a - b)
  let sum = 0

  for (const value of sorted)
    sum += value

  const mean = sum / sorted.length
  const variance = sampleVariance(sorted, mean)

  return {
    runs: sorted.length,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    mean,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    stddev: Math.sqrt(variance),
    samples: [...samples],
  }
}

// Lanczos approximation (g = 7, n = 9) for ln(Gamma(z)), accurate to ~15 digits for Re(z) > 0.5.
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const

function logGamma(z: number): number {
  if (z < 0.5)
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z)

  const shifted = z - 1
  let acc = LANCZOS_COEFFS[0]

  for (let i = 1; i < LANCZOS_COEFFS.length; i++)
    acc += LANCZOS_COEFFS[i]! / (shifted + i)

  const t = shifted + 7.5

  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(acc)
}

// Continued fraction evaluation for the regularized incomplete beta function I_x(a, b) via modified Lentz's method.
function betaContinuedFraction(x: number, a: number, b: number): number {
  const maxIter = 200
  const eps = 3e-12
  const fpMin = 1e-30
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap

  if (Math.abs(d) < fpMin)
    d = fpMin

  d = 1 / d

  let h = d

  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))

    d = 1 + aa * d

    if (Math.abs(d) < fpMin)
      d = fpMin

    c = 1 + aa / c

    if (Math.abs(c) < fpMin)
      c = fpMin

    d = 1 / d
    h *= d * c

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d

    if (Math.abs(d) < fpMin)
      d = fpMin

    c = 1 + aa / c

    if (Math.abs(c) < fpMin)
      c = fpMin

    d = 1 / d

    const delta = d * c

    h *= delta

    if (Math.abs(delta - 1) < eps)
      break
  }

  return h
}

// Regularized incomplete beta function I_x(a, b) for x in [0, 1], a > 0, b > 0.
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0)
    return 0

  if (x >= 1)
    return 1

  const logFront = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  const front = Math.exp(logFront)

  if (x < (a + 1) / (a + b + 2))
    return (front * betaContinuedFraction(x, a, b)) / a

  return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b
}

// Two-tailed Welch's unequal-variances t-test between two sample arrays.
export function welchTTest(a: readonly number[], b: readonly number[], alpha = 0.05): WelchResult {
  const nA = a.length
  const nB = b.length

  if (nA < 2 || nB < 2)
    return { t: 0, df: 0, pValue: 1, significant: false }

  const meanA = a.reduce((sum, v) => sum + v, 0) / nA
  const meanB = b.reduce((sum, v) => sum + v, 0) / nB
  const varA = sampleVariance(a, meanA)
  const varB = sampleVariance(b, meanB)
  const seA = varA / nA
  const seB = varB / nB
  const se2 = seA + seB

  if (se2 === 0) {
    if (meanA === meanB)
      return { t: 0, df: nA + nB - 2, pValue: 1, significant: false }

    return { t: meanA > meanB ? Infinity : -Infinity, df: nA + nB - 2, pValue: 0, significant: true }
  }

  const t = (meanA - meanB) / Math.sqrt(se2)
  const dfDenom = (seA * seA) / (nA - 1) + (seB * seB) / (nB - 1)
  const df = dfDenom === 0 ? nA + nB - 2 : (se2 * se2) / dfDenom
  const x = df / (df + t * t)
  const pValue = Math.min(1, Math.max(0, regularizedIncompleteBeta(x, df / 2, 0.5)))

  return {
    t,
    df,
    pValue,
    significant: pValue < alpha,
  }
}

// Uniformly bins samples into `bucketCount` intervals from min to max.
export function histogram(samples: readonly number[], bucketCount = 8): HistogramBucket[] {
  if (samples.length === 0)
    return []

  let min = samples[0]!
  let max = min

  for (const sample of samples) {
    if (sample < min)
      min = sample
    else if (sample > max)
      max = sample
  }

  if (min === max || bucketCount <= 1)
    return [{ from: min, to: max, count: samples.length }]

  const count = Math.min(bucketCount, samples.length)
  const step = (max - min) / count
  const buckets: HistogramBucket[] = Array.from({ length: count }, (_, index) => ({
    from: min + index * step,
    to: index === count - 1 ? max : min + (index + 1) * step,
    count: 0,
  }))

  for (const sample of samples) {
    const rawIndex = Math.floor((sample - min) / step)
    const index = Math.min(count - 1, Math.max(0, rawIndex))

    buckets[index]!.count++
  }

  return buckets
}

// Percentage change from `base` to `current` (`+20` means 20% slower/higher, `-20` means 20% faster/lower).
export function deltaPercent(base: number, current: number): number {
  if (base === 0)
    return current === 0 ? 0 : 100

  return ((current - base) / base) * 100
}

// `extra` adds decimals to the usual precision, for labels that would otherwise read alike.
export function formatMs(ms: number, extra = 0): string {
  if (!Number.isFinite(ms))
    return '-'

  if (ms === 0)
    return '0ms'

  if (ms < 1)
    return `${(ms * 1000).toFixed(extra)}µs`

  if (ms < 10)
    return `${ms.toFixed(2 + extra)}ms`

  return ms < 1000 ? `${ms.toFixed(1 + extra)}ms` : `${(ms / 1000).toFixed(2 + extra)}s`
}

export interface Unit {
  name: string
  scale: number
}

const TIME_UNITS: Unit[] = [{ name: 's', scale: 1000 }, { name: 'ms', scale: 1 }, { name: 'µs', scale: 0.001 }]
const BYTE_UNITS: Unit[] = [{ name: 'GiB', scale: 1024 ** 3 }, { name: 'MiB', scale: 1024 ** 2 }, { name: 'KiB', scale: 1024 }, { name: 'B', scale: 1 }]

function unitFor(units: Unit[], value: number): Unit {
  return units.find(unit => Math.abs(value) >= unit.scale) ?? units.at(-1)!
}

// The unit a block of times (in milliseconds) reads in, picked from its mean so every figure of the block shares it.
export function timeUnit(ms: number): Unit {
  return ms === 0 ? TIME_UNITS[1]! : unitFor(TIME_UNITS, ms)
}

export function bytesUnit(bytes: number): Unit {
  return unitFor(BYTE_UNITS, bytes)
}

// `3.9 ms`: one decimal and a space before the unit.
export function formatIn(value: number, unit: Unit): string {
  return Number.isFinite(value) ? `${(value / unit.scale).toFixed(1)} ${unit.name}` : '-'
}

export function formatTime(ms: number): string {
  return formatIn(ms, timeUnit(ms))
}

export function formatPValue(p: number): string {
  return p < 0.001 ? '<0.001' : p.toFixed(3)
}

// `p<0.001` or `p=0.042`: the comparison sign follows the value instead of being glued to a `<`.
export function formatPTerm(p: number): string {
  return p < 0.001 ? 'p<0.001' : `p=${p.toFixed(3)}`
}

// `from - to` per bucket with the fewest decimals that make every label, and both ends of each, differ.
export function histogramLabels(buckets: readonly HistogramBucket[]): string[] {
  const only = buckets[0]

  if (only !== undefined && buckets.length === 1 && only.from === only.to)
    return [formatMs(only.from)]

  for (let extra = 0; ; extra++) {
    const pairs = buckets.map(bucket => [formatMs(bucket.from, extra), formatMs(bucket.to, extra)] as const)
    const labels = pairs.map(([from, to]) => `${from} - ${to}`)

    if (extra >= 6 || (new Set(labels).size === labels.length && pairs.every(([from, to]) => from !== to)))
      return labels
  }
}

// At most `width` values, each the mean of an equal share of the series, for a sparkline that has to fit a line.
export function downsample(values: readonly number[], width: number): number[] {
  if (values.length <= width)
    return [...values]

  return Array.from({ length: width }, (_, index) => {
    const start = Math.floor(index * values.length / width)
    const end = Math.floor((index + 1) * values.length / width)
    let sum = 0

    for (let i = start; i < end; i++)
      sum += values[i]!

    return sum / (end - start)
  })
}

// How many times `slower` takes of `fastest`, with the deviation both means carry into the ratio.
export function meanRatio(fastest: { mean: number, stddev: number }, slower: { mean: number, stddev: number }): { value: number, stddev: number } {
  if (fastest.mean === 0 || slower.mean === 0)
    return { value: 1, stddev: 0 }

  const value = slower.mean / fastest.mean

  return { value, stddev: value * Math.hypot(fastest.stddev / fastest.mean, slower.stddev / slower.mean) }
}

export function formatSignedPercent(pct: number): string {
  const fixed = pct.toFixed(1)
  const signed = pct > 0 ? `+${fixed}%` : `${fixed}%`

  return Number(fixed) === 0 ? '0.0%' : signed
}
