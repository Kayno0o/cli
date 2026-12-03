import { describe, expect, test } from 'bun:test'
import { patchJsonc, rawBigint } from '../src/jsonc'

describe('rawBigint', () => {
  test('writes a bigint as a number with every digit', () => {
    expect(JSON.stringify({ id: 12345678901234567890n, n: 1 }, rawBigint)).toBe('{"id":12345678901234567890,"n":1}')
  })
})

describe('patchJsonc with bigint values', () => {
  test('keeps comments and the digits of a big integer that is not touched or is set', () => {
    const source = '{\n  // id\n  "id": 12345678901234567890,\n  "n": 1\n}\n'
    const before = { id: 12345678901234567890n, n: 1 }

    expect(patchJsonc(source, before, { ...before, n: 2 })).toBe('{\n  // id\n  "id": 12345678901234567890,\n  "n": 2\n}\n')
    expect(patchJsonc(source, before, { ...before, id: 12345678901234567891n })).toBe('{\n  // id\n  "id": 12345678901234567891,\n  "n": 1\n}\n')
  })
})
