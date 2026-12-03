import { describe, expect, test } from 'bun:test'
import { contrastRatio, evaluateContrast, inspectColor, parseColor, relativeLuminance, rgbaToHex, rgbaToHsl, rgbaToOklch } from '../src/color'

describe('parseColor', () => {
  test('parses #rgb, #rgba, #rrggbb and #rrggbbaa hex', () => {
    expect(rgbaToHex(parseColor('#f0a'))).toBe('#ff00aa')
    expect(rgbaToHex(parseColor('#f0a8'))).toBe('#ff00aa88')
    expect(rgbaToHex(parseColor('#3B82F6'))).toBe('#3b82f6')
    expect(rgbaToHex(parseColor('#3b82f680'))).toBe('#3b82f680')
  })

  test('parses legacy comma and modern space/slash rgb() and rgba()', () => {
    expect(rgbaToHex(parseColor('rgb(255, 0, 128)'))).toBe('#ff0080')
    expect(rgbaToHex(parseColor('rgba(255, 0, 128, 0.5)'))).toBe('#ff008080')
    expect(rgbaToHex(parseColor('rgb(255 0 128)'))).toBe('#ff0080')
    expect(rgbaToHex(parseColor('rgb(255 0 128 / 50%)'))).toBe('#ff008080')
    expect(rgbaToHex(parseColor('rgb(100% 0% 50% / 0.5)'))).toBe('#ff008080')
  })

  test('parses hsl() and hsla() in comma and space/slash syntax with angle units', () => {
    expect(rgbaToHex(parseColor('hsl(0, 100%, 50%)'))).toBe('#ff0000')
    expect(rgbaToHex(parseColor('hsl(120deg 100% 50%)'))).toBe('#00ff00')
    expect(rgbaToHex(parseColor('hsla(240, 100%, 50%, 0.5)'))).toBe('#0000ff80')
    expect(rgbaToHex(parseColor('hsl(0.5turn 100% 50%)'))).toBe('#00ffff')
    expect(rgbaToHex(parseColor('hsl(200grad 100% 50% / 100%)'))).toBe('#00ffff')
  })

  test('parses oklch() and round-trips primary colors', () => {
    const redOklch = rgbaToOklch(parseColor('#ff0000'))

    expect(redOklch.l).toBeCloseTo(0.628, 3)
    expect(redOklch.c).toBeCloseTo(0.2577, 3)
    expect(redOklch.h).toBeCloseTo(29.23, 1)

    const backRed = parseColor(`oklch(${redOklch.l} ${redOklch.c} ${redOklch.h})`)

    expect(rgbaToHex(backRed)).toBe('#ff0000')
    expect(rgbaToHex(parseColor('oklch(62.8% 0.2577 29.23deg / 50%)'))).toBe('#ff000080')
    expect(rgbaToHex(parseColor('oklch(1 0 none)'))).toBe('#ffffff')
    expect(rgbaToHex(parseColor('oklch(0 0 none)'))).toBe('#000000')
  })

  test('rejects invalid colors', () => {
    expect(() => parseColor('not-a-color')).toThrow()
    expect(() => parseColor('#12')).toThrow()
    expect(() => parseColor('#12345')).toThrow()
    expect(() => parseColor('rgb(300, 0, 0)')).toThrow()
    expect(() => parseColor('rgb(255, 0 0)')).toThrow()
    expect(() => parseColor('hsl(120, 50, 50)')).toThrow()
    expect(() => parseColor('oklch(1.5 0.1 20)')).toThrow()
    expect(() => parseColor('oklch(0.5, 0.1, 20)')).toThrow()
  })
})

describe('inspectColor and WCAG contrast', () => {
  test('converts between all representations cleanly', () => {
    const info = inspectColor('#3b82f6')

    expect(info.hex).toBe('#3b82f6')
    expect(info.rgb).toBe('rgb(59, 130, 246)')
    expect(info.hsl).toBe('hsl(217.2, 91.2%, 59.8%)')
    expect(info.oklch).toStartWith('oklch(')
    expect(rgbaToHsl(parseColor('#ffffff'))).toEqual({ h: 0, s: 0, l: 100, a: 1 })
    expect(relativeLuminance(parseColor('#000000'))).toBe(0)
    expect(relativeLuminance(parseColor('#ffffff'))).toBe(1)
  })

  test('computes exact WCAG 2.1 contrast ratios and AA/AAA badges', () => {
    const bw = evaluateContrast(parseColor('#000000'), parseColor('#ffffff'))

    expect(bw.ratio).toBe(21)
    expect(bw.aa).toEqual({ normal: true, large: true })
    expect(bw.aaa).toEqual({ normal: true, large: true })

    // #767676 on #ffffff is the canonical ~4.54:1 AA boundary gray.
    const aaGray = evaluateContrast(parseColor('#767676'), parseColor('#ffffff'))

    expect(aaGray.ratio).toBeCloseTo(4.54, 2)
    expect(aaGray.aa).toEqual({ normal: true, large: true })
    expect(aaGray.aaa).toEqual({ normal: false, large: true })

    // #949494 on #ffffff is ~3.03:1 (passes AA large only).
    const largeOnly = evaluateContrast(parseColor('#949494'), parseColor('#ffffff'))

    expect(largeOnly.ratio).toBeGreaterThanOrEqual(3)
    expect(largeOnly.ratio).toBeLessThan(4.5)
    expect(largeOnly.aa).toEqual({ normal: false, large: true })
    expect(largeOnly.aaa).toEqual({ normal: false, large: false })

    // Semi-transparent black over white composites to mid-gray before luminance.
    expect(contrastRatio(parseColor('rgba(0, 0, 0, 0.5)'), parseColor('#ffffff'))).toBeCloseTo(3.95, 1)
  })
})
