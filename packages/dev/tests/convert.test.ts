import { describe, expect, test } from 'bun:test'
import { formatStructured, normalizeFormat, parseStructured } from '../src/convert'

describe('normalizeFormat', () => {
  test('accepts json, yaml, yml and toml case-insensitively', () => {
    expect(normalizeFormat('json')).toBe('json')
    expect(normalizeFormat('YAML')).toBe('yaml')
    expect(normalizeFormat('yml')).toBe('yaml')
    expect(normalizeFormat('ToMl')).toBe('toml')
    expect(normalizeFormat('xml')).toBeUndefined()
  })
})

describe('parseStructured', () => {
  test('parses JSONC comments, YAML and TOML', () => {
    expect(parseStructured('json', '{\n  // comment\n  "name": "app"\n}')).toEqual({ name: 'app' })
    expect(parseStructured('yaml', 'name: app\ncount: 2\n')).toEqual({ name: 'app', count: 2 })
    expect(parseStructured('toml', 'name = "app"\ncount = 2\n')).toEqual({ name: 'app', count: 2 })
  })
})

describe('formatStructured', () => {
  test('supports pretty and compact json, yaml and toml', () => {
    expect(formatStructured('json', { a: 1 }, true)).toBe('{"a":1}')
    expect(formatStructured('json', { a: 1 }, false)).toBe('{\n  "a": 1\n}')
    expect(formatStructured('yaml', { a: 1 })).toBe('a: 1')
    expect(formatStructured('toml', { a: 1 })).toBe('a = 1')
  })
})
