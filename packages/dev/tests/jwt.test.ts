import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'bun:test'
import { claimTimes, decodeJwt, signJwt, verifyJwt } from '../src/jwt'

// The jwt.io sample: HS256, iat 1516239022 (2018-01-18T01:30:22Z).
const SAMPLE = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

function token(payload: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

  return `${part({ alg: 'none' })}.${part(payload)}.`
}

describe('decodeJwt', () => {
  test('reads the header, the payload and the signature size', () => {
    expect(decodeJwt(SAMPLE)).toEqual({ header: { alg: 'HS256', typ: 'JWT' }, payload: { sub: '1234567890', name: 'John Doe', iat: 1_516_239_022 }, signatureBytes: 32 })
  })

  test('ignores a Bearer prefix and surrounding whitespace', () => {
    expect(decodeJwt(`  Bearer ${SAMPLE}\n`).header).toEqual({ alg: 'HS256', typ: 'JWT' })
  })

  test('takes an unsigned token', () => {
    expect(decodeJwt(token({ a: 1 }))).toMatchObject({ payload: { a: 1 }, signatureBytes: 0 })
  })

  test('refuses what is not a JWT', () => {
    expect(() => decodeJwt('abc')).toThrow('3 dot-separated parts, this has 1')
    expect(() => decodeJwt('a.b.c.d')).toThrow('this has 4')
    expect(() => decodeJwt('!!!.e30.x')).toThrow('the header is not base64url JSON')
    expect(() => decodeJwt(`e30.${Buffer.from('[1]').toString('base64url')}.x`)).toThrow('the payload is not a JSON object')
  })
})

describe('claimTimes', () => {
  const now = Date.UTC(2024, 4, 6, 12, 0, 0)

  test('lists iat, nbf and exp in that order as dates against now', () => {
    const { payload } = decodeJwt(token({ exp: now / 1000 + 3600, nbf: now / 1000 - 60, iat: now / 1000 - 120, sub: 'x' }))

    expect(claimTimes(payload, now, 'Europe/Paris')).toEqual([
      { claim: 'iat', epoch: now / 1000 - 120, local: '2024-05-06 13:58:00 +02:00', utc: '2024-05-06 11:58:00 UTC', relative: '2m ago' },
      { claim: 'nbf', epoch: now / 1000 - 60, local: '2024-05-06 13:59:00 +02:00', utc: '2024-05-06 11:59:00 UTC', relative: '1m ago' },
      { claim: 'exp', epoch: now / 1000 + 3600, local: '2024-05-06 15:00:00 +02:00', utc: '2024-05-06 13:00:00 UTC', relative: 'in 1h' },
    ])
  })

  test('a claim time past the dates JavaScript holds reads as out of range, the others still dated', () => {
    expect(claimTimes(decodeJwt(token({ exp: 99_999_999_999_999, iat: 1_516_239_022 })).payload, now, 'UTC')).toEqual([
      { claim: 'iat', epoch: 1_516_239_022, local: '2018-01-18 01:30:22 UTC', utc: '2018-01-18 01:30:22 UTC', relative: expect.any(String) },
      { claim: 'exp', epoch: 99_999_999_999_999, local: 'out of range', utc: '', relative: '' },
    ])
  })

  test('the sample token issued date', () => {
    expect(claimTimes(decodeJwt(SAMPLE).payload, now, 'UTC')).toMatchObject([{ claim: 'iat', utc: '2018-01-18 01:30:22 UTC' }])
  })

  test('skips claims that are not numbers', () => {
    expect(claimTimes({ exp: '1700000000', iat: null }, now)).toEqual([])
  })
})

describe('signJwt and verifyJwt', () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0)

  test('verifies the jwt.io HS256 sample with its known secret', () => {
    const result = verifyJwt(SAMPLE, 'your-256-bit-secret', { now, timeZone: 'UTC' })

    expect(result.valid).toBe(true)
    expect(result.algorithm).toBe('HS256')
    expect(result.signatureValid).toBe(true)
    expect(result.expired).toBe(false)
    expect(result.notYetValid).toBe(false)
    expect(result.reason).toBeUndefined()
  })

  test('signs and verifies HS256, HS384 and HS512 tokens', () => {
    for (const alg of ['HS256', 'HS384', 'HS512'] as const) {
      const signed = signJwt({ sub: '42', role: 'admin' }, 'top-secret', { alg, expMs: 3_600_000, now })

      expect(signed.algorithm).toBe(alg)
      expect(signed.header).toEqual({ alg, typ: 'JWT' })
      expect(signed.payload).toEqual({ sub: '42', role: 'admin', iat: now / 1000, exp: now / 1000 + 3600 })

      const ok = verifyJwt(`Bearer ${signed.token}`, 'top-secret', { now: now + 60_000 })

      expect(ok.valid).toBe(true)
      expect(ok.signatureValid).toBe(true)
      expect(ok.algorithm).toBe(alg)

      const wrongSecret = verifyJwt(signed.token, 'wrong-secret', { now: now + 60_000 })

      expect(wrongSecret.valid).toBe(false)
      expect(wrongSecret.signatureValid).toBe(false)
      expect(wrongSecret.reason).toBe('invalid signature')
    }
  })

  test('rejects expired and not-yet-valid tokens', () => {
    const signed = signJwt({ sub: '1', nbf: now / 1000 + 60 }, 's', { expMs: 3600_000, now })

    const early = verifyJwt(signed.token, 's', { now })

    expect(early.valid).toBe(false)
    expect(early.signatureValid).toBe(true)
    expect(early.notYetValid).toBe(true)
    expect(early.reason).toBe('token not yet valid')

    const active = verifyJwt(signed.token, 's', { now: now + 60_000 })

    expect(active.valid).toBe(true)

    const expired = verifyJwt(signed.token, 's', { now: now + 3600_000 })

    expect(expired.valid).toBe(false)
    expect(expired.signatureValid).toBe(true)
    expect(expired.expired).toBe(true)
    expect(expired.reason).toBe('token expired')
  })

  test('rejects alg: none and unsupported algorithms cleanly', () => {
    const noneToken = token({ sub: '1' })
    const noneRes = verifyJwt(noneToken, 'secret', { now })

    expect(noneRes.valid).toBe(false)
    expect(noneRes.signatureValid).toBe(false)
    expect(noneRes.algorithm).toBe('none')
    expect(noneRes.reason).toContain('unsupported algorithm none')

    const rsHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const rsPayload = Buffer.from(JSON.stringify({ sub: '1' })).toString('base64url')
    const rsRes = verifyJwt(`${rsHeader}.${rsPayload}.sig`, 'secret', { now })

    expect(rsRes.valid).toBe(false)
    expect(rsRes.algorithm).toBe('RS256')
    expect(rsRes.reason).toContain('unsupported algorithm RS256')
  })

  test('throws on malformed tokens during verify', () => {
    expect(() => verifyJwt('not-a-jwt', 'secret')).toThrow('3 dot-separated parts')
  })
})
