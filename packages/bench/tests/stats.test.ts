import { describe, expect, test } from 'bun:test'
import { bytesUnit, deltaPercent, downsample, formatIn, formatMs, formatPTerm, formatPValue, formatSignedPercent, histogram, histogramLabels, meanRatio, percentile, regularizedIncompleteBeta, summarize, timeUnit, welchTTest } from '../src/stats'

describe('percentile', () => {
  test('handles empty and single-element arrays', () => {
    expect(percentile([], 50)).toBe(0)
    expect(percentile([42], 0)).toBe(42)
    expect(percentile([42], 50)).toBe(42)
    expect(percentile([42], 99)).toBe(42)
  })

  test('computes linear-interpolated percentiles', () => {
    const sorted = [10, 20, 30, 40, 50]

    expect(percentile(sorted, 0)).toBe(10)
    expect(percentile(sorted, 25)).toBe(20)
    expect(percentile(sorted, 50)).toBe(30)
    expect(percentile(sorted, 75)).toBe(40)
    expect(percentile(sorted, 95)).toBeCloseTo(48, 6)
    expect(percentile(sorted, 100)).toBe(50)
  })
})

describe('summarize', () => {
  test('handles empty samples', () => {
    expect(summarize([])).toEqual({
      runs: 0,
      min: 0,
      max: 0,
      mean: 0,
      median: 0,
      p95: 0,
      p99: 0,
      stddev: 0,
      samples: [],
    })
  })

  test('computes summary stats without mutating input', () => {
    const input = [40, 10, 50, 20, 30]
    const stats = summarize(input)

    expect(input).toEqual([40, 10, 50, 20, 30])
    expect(stats.runs).toBe(5)
    expect(stats.min).toBe(10)
    expect(stats.max).toBe(50)
    expect(stats.mean).toBe(30)
    expect(stats.median).toBe(30)
    expect(stats.p95).toBeCloseTo(48, 6)
    expect(stats.p99).toBeCloseTo(49.6, 6)
    // Sample stddev of [10, 20, 30, 40, 50] = sqrt(1000 / 4) = sqrt(250) ~= 15.811388
    expect(stats.stddev).toBeCloseTo(Math.sqrt(250), 6)
  })

  test('stddev is 0 for a single sample', () => {
    const stats = summarize([12.5])

    expect(stats.runs).toBe(1)
    expect(stats.stddev).toBe(0)
    expect(stats.median).toBe(12.5)
  })
})

describe('welchTTest', () => {
  test('regularized incomplete beta matches known reference values', () => {
    expect(regularizedIncompleteBeta(0, 2, 3)).toBe(0)
    expect(regularizedIncompleteBeta(1, 2, 3)).toBe(1)
    // I_0.5(a, a) = 0.5 by symmetry
    expect(regularizedIncompleteBeta(0.5, 2.5, 2.5)).toBeCloseTo(0.5, 10)
    // I_x(1, 1) = x
    expect(regularizedIncompleteBeta(0.37, 1, 1)).toBeCloseTo(0.37, 10)
  })

  test('detects clearly different distributions as statistically significant', () => {
    const fast = [10.1, 10.2, 9.9, 10.0, 10.3, 9.8, 10.1, 10.0]
    const slow = [20.1, 19.8, 20.4, 20.0, 19.9, 20.2, 20.3, 19.7]
    const result = welchTTest(fast, slow)

    expect(result.t).toBeLessThan(-50)
    expect(result.pValue).toBeLessThan(0.0001)
    expect(result.significant).toBe(true)
  })

  test('reports nearly identical distributions as not significant', () => {
    const a = [10.0, 10.5, 9.8, 10.2, 10.1, 9.9]
    const b = [10.1, 9.9, 10.3, 10.0, 9.8, 10.4]
    const result = welchTTest(a, b)

    expect(result.pValue).toBeGreaterThan(0.5)
    expect(result.significant).toBe(false)
  })

  test('matches exact Welch t-test formulas and closed-form Student-t p-values', () => {
    // Two-sample dataset with unequal variances:
    // meanA = 19.37, varA = 13.041 / 9 = 1.449
    // meanB = 22.51, varB = 193.249 / 9 = 21.472111...
    // t = -2.074015, df = 10.2091, two-tailed p = 0.06427
    const a = [19.8, 20.4, 19.6, 17.8, 18.5, 18.9, 18.3, 18.9, 19.5, 22.0]
    const b = [28.2, 26.6, 20.1, 23.3, 25.2, 22.1, 17.7, 27.6, 20.6, 13.7]
    const result = welchTTest(a, b)

    expect(result.t).toBeCloseTo(-2.074015, 5)
    expect(result.df).toBeCloseTo(10.2091, 3)
    expect(result.pValue).toBeCloseTo(0.06427, 4)
    expect(result.significant).toBe(false)

    // Equal-size equal-variance pair with n=2 each gives exact df=2, where Student-t has closed-form two-tailed p = 1 - |t|/sqrt(t^2 + 2).
    const x = [0, 2]
    const y = [3, 5]
    const exact = welchTTest(x, y)
    const expectedP = 1 - Math.abs(exact.t) / Math.sqrt(exact.t * exact.t + 2)

    expect(exact.t).toBeCloseTo(-3 / Math.SQRT2, 10)
    expect(exact.df).toBeCloseTo(2, 10)
    expect(exact.pValue).toBeCloseTo(expectedP, 10)
  })

  test('handles edge cases: < 2 samples and zero variance', () => {
    expect(welchTTest([10], [20, 21]).significant).toBe(false)
    expect(welchTTest([5, 5, 5], [5, 5, 5])).toEqual({ t: 0, df: 4, pValue: 1, significant: false })

    const diffZeroVar = welchTTest([5, 5, 5], [10, 10, 10])

    expect(diffZeroVar.pValue).toBe(0)
    expect(diffZeroVar.significant).toBe(true)
  })
})

describe('histogram and formatters', () => {
  test('bins samples into buckets summing to total count', () => {
    const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    const buckets = histogram(samples, 5)

    expect(buckets.length).toBe(5)
    expect(buckets.reduce((sum, b) => sum + b.count, 0)).toBe(samples.length)
    expect(buckets[0]!.from).toBe(1)
    expect(buckets.at(-1)!.to).toBe(10)
  })

  test('handles identical samples in histogram', () => {
    expect(histogram([7, 7, 7], 5)).toEqual([{ from: 7, to: 7, count: 3 }])
    expect(histogram([], 5)).toEqual([])
  })

  test('formats durations, p-values and deltas', () => {
    expect(formatMs(0)).toBe('0ms')
    expect(formatMs(0.42)).toBe('420µs')
    expect(formatMs(3.456)).toBe('3.46ms')
    expect(formatMs(42.34)).toBe('42.3ms')
    expect(formatMs(1250)).toBe('1.25s')
    expect(formatPValue(0.0001)).toBe('<0.001')
    expect(formatPValue(0.0421)).toBe('0.042')
    expect(deltaPercent(100, 120)).toBeCloseTo(20, 6)
    expect(deltaPercent(100, 80)).toBeCloseTo(-20, 6)
    expect(formatSignedPercent(12.34)).toBe('+12.3%')
    expect(formatSignedPercent(-5.67)).toBe('-5.7%')
    expect(formatSignedPercent(-0.01)).toBe('0.0%')
  })

  test('bins more than a million samples without spreading them into arguments', () => {
    const samples = Array.from({ length: 1_200_000 }, (_, index) => index % 100)
    const buckets = histogram(samples, 4)

    expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(1_200_000)
    expect(buckets[0]!.from).toBe(0)
    expect(buckets.at(-1)!.to).toBe(99)
  })

  test('labels buckets with enough precision that no two read alike', () => {
    const labels = histogramLabels(histogram([300.81, 300.82, 300.84, 300.88, 300.9], 4))

    expect(new Set(labels).size).toBe(labels.length)
    expect(labels.every(label => label.includes(' - '))).toBe(true)
  })

  test('labels a single-value bucket with that value alone', () => {
    expect(histogramLabels(histogram([7, 7, 7], 5))).toEqual(['7.00ms'])
  })
})

describe('time and memory formatting', () => {
  test('formats times in one unit picked from the mean, one decimal, a space before the unit', () => {
    const unit = timeUnit(3.9)

    expect(formatIn(3.9, unit)).toBe('3.9 ms')
    expect(formatIn(0.46, unit)).toBe('0.5 ms')
    expect(formatIn(1250, timeUnit(1250))).toBe('1.3 s')
    expect(formatIn(0.42, timeUnit(0.42))).toBe('420.0 µs')
  })

  test('formats memory in one binary unit picked from the mean', () => {
    const unit = bytesUnit(39_108_608)

    expect(formatIn(39_108_608, unit)).toBe('37.3 MiB')
    expect(formatIn(204_800, unit)).toBe('0.2 MiB')
    expect(formatIn(512, bytesUnit(512))).toBe('512.0 B')
  })

  test('writes a p-value as a comparison that reads as one', () => {
    expect(formatPTerm(0.0001)).toBe('p<0.001')
    expect(formatPTerm(0.0421)).toBe('p=0.042')
  })
})

describe('downsample', () => {
  test('keeps a series that already fits and averages equal chunks of a longer one', () => {
    expect(downsample([1, 2, 3], 5)).toEqual([1, 2, 3])
    expect(downsample([1, 3, 5, 7, 9, 11], 3)).toEqual([2, 6, 10])
  })

  test('answers at most the width asked for', () => {
    expect(downsample(Array.from({ length: 1097 }, (_, index) => index), 60)).toHaveLength(60)
  })
})

describe('ratio of means', () => {
  test('divides the means and propagates both deviations', () => {
    const ratio = meanRatio({ mean: 10, stddev: 1 }, { mean: 20, stddev: 2 })

    expect(ratio.value).toBe(2)
    expect(ratio.stddev).toBeCloseTo(2 * Math.sqrt(0.01 + 0.01), 10)
  })
})
