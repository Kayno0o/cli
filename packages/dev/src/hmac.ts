import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

export const HMAC_ALGORITHMS = ['sha256', 'sha1', 'sha512'] as const

export type HmacAlgorithm = (typeof HMAC_ALGORITHMS)[number]

export const HMAC_ENCODINGS = ['hex', 'base64'] as const

export type HmacEncoding = (typeof HMAC_ENCODINGS)[number]

export interface HmacVerification {
  algorithm: HmacAlgorithm
  encoding: HmacEncoding
  valid: boolean
  expected: string
  actual: string
}

const SIGNATURE_PREFIX = /^(?:sha256|sha1|sha512)=/i

export function stripSignaturePrefix(signature: string): string {
  return signature.trim().replace(SIGNATURE_PREFIX, '')
}

export function computeHmac(
  algorithm: HmacAlgorithm,
  secret: string | Uint8Array,
  data: string | Uint8Array,
  encoding: HmacEncoding = 'hex',
): string {
  return createHmac(algorithm, secret).update(data).digest(encoding)
}

export function verifyHmac(
  algorithm: HmacAlgorithm,
  secret: string | Uint8Array,
  data: string | Uint8Array,
  signature: string,
  encoding: HmacEncoding = 'hex',
): HmacVerification {
  const actual = computeHmac(algorithm, secret, data, encoding)
  const stripped = stripSignaturePrefix(signature)
  const expected = encoding === 'hex' ? stripped.toLowerCase() : stripped
  const actualBuf = Buffer.from(actual, 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  const valid = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)

  return { algorithm, encoding, valid, expected, actual }
}
