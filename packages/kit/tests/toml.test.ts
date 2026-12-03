import { describe, expect, test } from 'bun:test'
import { stringifyToml } from '../src/toml'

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

  test('writes TOML dates, times and big integers as bare literals', () => {
    const parsed = Bun.TOML.parse('day = 1979-05-27\nat = 07:32:00\nwhen = 1979-05-27T07:32:00Z\n')

    expect(stringifyToml({ ...parsed, big: 12345678901234567890n })).toBe('day = 1979-05-27\nat = 07:32:00\nwhen = 1979-05-27T07:32:00Z\nbig = 12345678901234567890')
  })
})
