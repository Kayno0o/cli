import { describe, expect, test } from 'bun:test'
import { matchRegex, parseRegexInput } from '../src/regex'

describe('parseRegexInput', () => {
  test('defaults plain patterns to g and supports /pattern/flags literals', () => {
    expect(parseRegexInput('\\d+')).toEqual({ pattern: '\\d+', flags: 'g' })
    expect(parseRegexInput('\\d+', 'gi')).toEqual({ pattern: '\\d+', flags: 'gi' })
    expect(parseRegexInput('/foo\\/bar/gi')).toEqual({ pattern: 'foo\\/bar', flags: 'gi' })
    expect(parseRegexInput('/[a/b]+/i')).toEqual({ pattern: '[a/b]+', flags: 'i' })
    expect(parseRegexInput('/foo/')).toEqual({ pattern: 'foo', flags: '' })
  })

  test('does not mistake paths with unescaped slashes for regex literals', () => {
    expect(parseRegexInput('/api/v1/users')).toEqual({ pattern: '/api/v1/users', flags: 'g' })
  })

  test('rejects conflicting flags in literal and --flags', () => {
    expect(() => parseRegexInput('/foo/i', 'g')).toThrow('not both')
  })
})

describe('matchRegex', () => {
  test('finds all matches with ranges, numbered groups and named groups', () => {
    const result = matchRegex('(?<year>\\d{4})-(?<month>\\d{2})', 'a 2025-01 and 2026-12 z')

    expect(result).toEqual({
      pattern: '(?<year>\\d{4})-(?<month>\\d{2})',
      flags: 'g',
      matched: true,
      count: 2,
      matches: [
        { match: '2025-01', index: 2, end: 9, groups: ['2025', '01'], named: { year: '2025', month: '01' } },
        { match: '2026-12', index: 14, end: 21, groups: ['2026', '12'], named: { year: '2026', month: '12' } },
      ],
    })
  })

  test('normalizes unmatched optional groups to null', () => {
    const result = matchRegex('(?<prefix>a)?(b)', 'b', '')

    expect(result.matches[0]).toEqual({
      match: 'b',
      index: 0,
      end: 1,
      groups: [null, 'b'],
      named: { prefix: null },
    })
  })

  test('respects single-match mode when g is absent', () => {
    const result = matchRegex('/foo/i', 'FOO foo')

    expect(result.count).toBe(1)
    expect(result.matches[0]).toMatchObject({ match: 'FOO', index: 0, end: 3 })
  })

  test('handles zero-length matches without looping forever', () => {
    const result = matchRegex('^', 'a\nb', 'gm')

    expect(result.count).toBe(2)
    expect(result.matches.map(m => m.index)).toEqual([0, 2])
  })

  test('returns matched: false when nothing matches and throws on invalid regex', () => {
    expect(matchRegex('xyz', 'abc')).toEqual({ pattern: 'xyz', flags: 'g', matched: false, count: 0, matches: [] })
    expect(() => matchRegex('[unclosed', 'abc')).toThrow()
    expect(() => matchRegex('abc', 'abc', 'z')).toThrow()
  })
})
