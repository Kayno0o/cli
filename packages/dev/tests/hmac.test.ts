import { describe, expect, test } from 'bun:test'
import { computeHmac, stripSignaturePrefix, verifyHmac } from '../src/hmac'

describe('computeHmac', () => {
  test('matches RFC 4231 / RFC 2202 test vectors', () => {
    const key = 'Jefe'
    const data = 'what do ya want for nothing?'

    expect(computeHmac('sha256', key, data)).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
    expect(computeHmac('sha1', key, data)).toBe('effcdf6ae5eb2fa2d27416d5f184df9c259a7c79')
    expect(computeHmac('sha512', key, data)).toBe('164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737')
  })

  test('supports base64 encoding', () => {
    expect(computeHmac('sha256', 'secret', 'hello', 'base64')).toBe('iKqz7ejTrflNJquQ07r9SiCDBww7zOnAFO4EpEOEfAs=')
  })

  test('accepts binary Uint8Array input', () => {
    const bytes = new TextEncoder().encode('hello')

    expect(computeHmac('sha256', 'secret', bytes, 'hex')).toBe('88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b')
  })
})

describe('stripSignaturePrefix', () => {
  test('strips sha256=, sha1= and sha512= prefixes case-insensitively', () => {
    expect(stripSignaturePrefix('sha256=abcdef')).toBe('abcdef')
    expect(stripSignaturePrefix('SHA1=1234')).toBe('1234')
    expect(stripSignaturePrefix('  sha512=beef  ')).toBe('beef')
    expect(stripSignaturePrefix('rawdigest')).toBe('rawdigest')
  })
})

describe('verifyHmac', () => {
  const digest = '88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b'

  test('verifies matching hex digest, with or without webhook prefix and regardless of hex case', () => {
    expect(verifyHmac('sha256', 'secret', 'hello', digest)).toEqual({
      algorithm: 'sha256',
      encoding: 'hex',
      valid: true,
      expected: digest,
      actual: digest,
    })
    expect(verifyHmac('sha256', 'secret', 'hello', `sha256=${digest.toUpperCase()}`).valid).toBe(true)
  })

  test('verifies base64 digests case-sensitively', () => {
    const b64 = computeHmac('sha256', 'secret', 'hello', 'base64')

    expect(verifyHmac('sha256', 'secret', 'hello', b64, 'base64').valid).toBe(true)
    expect(verifyHmac('sha256', 'secret', 'hello', b64.toLowerCase(), 'base64').valid).toBe(false)
  })

  test('returns valid: false on mismatch or different length without throwing', () => {
    const wrong = `${digest.slice(0, -1)}0`

    expect(verifyHmac('sha256', 'secret', 'hello', wrong).valid).toBe(false)
    expect(verifyHmac('sha256', 'secret', 'hello', 'short').valid).toBe(false)
  })
})
