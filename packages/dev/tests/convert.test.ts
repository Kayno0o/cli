import { describe, expect, test } from 'bun:test'
import { formatStructured, normalizeFormat, parseStructured, stringifyToml } from '../src/convert'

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

describe('stringifyToml', () => {
  test('preserves table prefix for nested objects inside [[array]]', () => {
    const input = {
      products: [
        { name: 'Hammer', meta: { weight: 500, unit: 'g' } },
        { name: 'Nail', meta: { weight: 5, unit: 'g' } },
      ],
    }
    const toml = stringifyToml(input)

    expect(toml).toContain('[[products]]')
    expect(toml).toContain('[products.meta]')
    expect(toml).not.toContain('\n[meta]\n')
    expect(Bun.TOML.parse(toml)).toEqual(input)
  })

  test('preserves prefix for nested arrays of tables and deeply nested tables inside [[array]]', () => {
    const input = {
      products: [
        {
          name: 'Hammer',
          variants: [
            { color: 'red', dims: { x: 1, y: 2 } },
            { color: 'blue', dims: { x: 3, y: 4 } },
          ],
        },
      ],
    }
    const toml = stringifyToml(input)

    expect(toml).toContain('[[products]]')
    expect(toml).toContain('[[products.variants]]')
    expect(toml).toContain('[products.variants.dims]')
    expect(Bun.TOML.parse(toml)).toEqual(input)
  })

  test('handles empty items, nested-only items and quoted keys inside [[array]]', () => {
    const empty = { items: [{}] }

    expect(stringifyToml(empty)).toBe('[[items]]')
    expect(Bun.TOML.parse(stringifyToml(empty))).toEqual(empty)

    const nestedOnly = { items: [{ meta: { ok: true } }] }

    expect(Bun.TOML.parse(stringifyToml(nestedOnly))).toEqual(nestedOnly)

    const quoted = { 'my.items': [{ 'sub.cfg': { k: 'v' } }] }
    const toml = stringifyToml(quoted)

    expect(toml).toContain('[["my.items"]]')
    expect(toml).toContain('["my.items"."sub.cfg"]')
    expect(Bun.TOML.parse(toml)).toEqual(quoted)
  })

  test('rejects non-object roots and null values in arrays', () => {
    expect(() => stringifyToml([1, 2])).toThrow('object at the root')
    expect(() => stringifyToml({ list: [null] })).toThrow('TOML cannot represent null')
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
