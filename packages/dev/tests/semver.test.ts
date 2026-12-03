import { describe, expect, test } from 'bun:test'
import { bumpSemver, compareSemver, parseSemver, satisfiesSemver, sortSemver } from '../src/semver'

describe('parseSemver and compareSemver', () => {
  test('parses standard, prerelease, build metadata and v-prefixed versions', () => {
    expect(parseSemver('v1.2.3-alpha.1+build.42')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['alpha', 1],
      build: ['build', '42'],
      version: '1.2.3-alpha.1+build.42',
      raw: 'v1.2.3-alpha.1+build.42',
    })
  })

  test('rejects invalid semver strings', () => {
    expect(() => parseSemver('1.2')).toThrow()
    expect(() => parseSemver('01.2.3')).toThrow()
    expect(() => parseSemver('1.2.3-01')).toThrow()
    expect(() => parseSemver('abc')).toThrow()
  })

  test('orders versions according to SemVer 2.0.0 precedence', () => {
    expect(compareSemver('1.2.3', '1.10.0')).toBe(-1)
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1)
    expect(compareSemver('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1)
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1)
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBe(-1)
  })
})

describe('bumpSemver', () => {
  test('bumps patch, minor, major and prerelease versions', () => {
    expect(bumpSemver('1.2.3', 'patch')).toBe('1.2.4')
    expect(bumpSemver('1.2.3', 'minor')).toBe('1.3.0')
    expect(bumpSemver('1.2.3', 'major')).toBe('2.0.0')
    expect(bumpSemver('1.2.3', 'prerelease')).toBe('1.2.4-0')
    expect(bumpSemver('1.2.3', 'prerelease', 'alpha')).toBe('1.2.4-alpha.0')
    expect(bumpSemver('1.2.4-alpha.0', 'prerelease')).toBe('1.2.4-alpha.1')
    expect(bumpSemver('1.2.4-alpha.1', 'prerelease', 'rc')).toBe('1.2.4-rc.0')
    expect(bumpSemver('1.2.4-alpha', 'prerelease')).toBe('1.2.4-alpha.0')
  })

  test('graduates prerelease versions on patch, minor and major bumps', () => {
    expect(bumpSemver('1.2.3-alpha.1', 'patch')).toBe('1.2.3')
    expect(bumpSemver('1.2.0-alpha.1', 'minor')).toBe('1.2.0')
    expect(bumpSemver('1.2.3-alpha.1', 'minor')).toBe('1.3.0')
    expect(bumpSemver('2.0.0-alpha.1', 'major')).toBe('2.0.0')
    expect(bumpSemver('1.2.3-alpha.1', 'major')).toBe('2.0.0')
  })
})

describe('satisfiesSemver', () => {
  test('handles exact, caret, tilde, comparators, x-ranges, hyphens and disjunctions', () => {
    expect(satisfiesSemver('1.2.3', '1.2.3')).toBe(true)
    expect(satisfiesSemver('1.2.4', '1.2.3')).toBe(false)

    expect(satisfiesSemver('1.2.3', '^1.0.0')).toBe(true)
    expect(satisfiesSemver('2.0.0', '^1.0.0')).toBe(false)
    expect(satisfiesSemver('0.2.5', '^0.2.3')).toBe(true)
    expect(satisfiesSemver('0.3.0', '^0.2.3')).toBe(false)
    expect(satisfiesSemver('0.0.3', '^0.0.3')).toBe(true)
    expect(satisfiesSemver('0.0.4', '^0.0.3')).toBe(false)

    expect(satisfiesSemver('1.2.9', '~1.2.0')).toBe(true)
    expect(satisfiesSemver('1.3.0', '~1.2.0')).toBe(false)

    expect(satisfiesSemver('1.5.0', '>=1.0.0 <2.0.0')).toBe(true)
    expect(satisfiesSemver('2.0.0', '>=1.0.0 <2.0.0')).toBe(false)
    expect(satisfiesSemver('1.2.9', '1.2.x')).toBe(true)
    expect(satisfiesSemver('1.3.0', '1.2.x')).toBe(false)
    expect(satisfiesSemver('3.0.0', '*')).toBe(true)
    expect(satisfiesSemver('1.5.0', '1.2.0 - 2.0.0')).toBe(true)
    expect(satisfiesSemver('2.0.1', '1.2.0 - 2.0.0')).toBe(false)
    expect(satisfiesSemver('2.1.0', '^1.0.0 || >=2.1.0 <3.0.0')).toBe(true)
    expect(satisfiesSemver('2.0.5', '^1.0.0 || >=2.1.0 <3.0.0')).toBe(false)
  })

  test('enforces npm prerelease matching rules', () => {
    expect(satisfiesSemver('1.2.3-alpha.1', '^1.0.0')).toBe(false)
    expect(satisfiesSemver('2.0.0-alpha.1', '^1.0.0')).toBe(false)
    expect(satisfiesSemver('1.2.3-beta.3', '^1.2.3-beta.2')).toBe(true)
    expect(satisfiesSemver('1.2.4-alpha.1', '^1.2.3-beta.2')).toBe(false)
  })

  test('throws on invalid ranges', () => {
    expect(() => satisfiesSemver('1.2.3', '')).toThrow()
    expect(() => satisfiesSemver('1.2.3', 'not-a-range')).toThrow()
    expect(() => satisfiesSemver('1.2.3', '1.0.0 ||')).toThrow()
  })
})

describe('sortSemver', () => {
  test('sorts ascending and descending', () => {
    expect(sortSemver(['1.10.0', '1.2.0', '2.0.0-alpha.1', '2.0.0'])).toEqual([
      '1.2.0',
      '1.10.0',
      '2.0.0-alpha.1',
      '2.0.0',
    ])
    expect(sortSemver(['1.10.0', '1.2.0', '2.0.0-alpha.1'], true)).toEqual([
      '2.0.0-alpha.1',
      '1.10.0',
      '1.2.0',
    ])
  })
})
