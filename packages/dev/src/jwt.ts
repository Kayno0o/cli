import type { Zoned } from './time'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { relative, zoned } from './time'

export const JWT_ALGORITHMS = ['HS256', 'HS384', 'HS512'] as const

export type JwtAlgorithm = (typeof JWT_ALGORITHMS)[number]

const HMAC_HASH: Record<JwtAlgorithm, 'sha256' | 'sha384' | 'sha512'> = {
  HS256: 'sha256',
  HS384: 'sha384',
  HS512: 'sha512',
}

export interface Jwt {
  header: Record<string, unknown>
  payload: Record<string, unknown>
  signatureBytes: number
}

export interface Claim extends Zoned {
  claim: string
  epoch: number
  relative: string
}

export interface SignJwtOptions {
  alg?: JwtAlgorithm | undefined
  expMs?: number | undefined
  now?: number | undefined
}

export interface SignedJwt {
  token: string
  algorithm: JwtAlgorithm
  header: Record<string, unknown>
  payload: Record<string, unknown>
}

export interface VerifyJwtOptions {
  now?: number | undefined
  timeZone?: string | undefined
}

export interface JwtVerification {
  valid: boolean
  algorithm: string | null
  signatureValid: boolean
  expired: boolean
  notYetValid: boolean
  reason?: string
  header: Record<string, unknown>
  payload: Record<string, unknown>
  claims: Claim[]
  signatureBytes: number
}

interface SplitJwt extends Jwt {
  signingInput: string
  signaturePart: string
}

const BEARER = /^Bearer\s+/i
const TIME_CLAIMS = ['iat', 'nbf', 'exp'] as const

function isJwtAlgorithm(value: string): value is JwtAlgorithm {
  return (JWT_ALGORITHMS as readonly string[]).includes(value)
}

function segment(text: string, name: string): Record<string, unknown> {
  let value: unknown

  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
  }
  catch {
    throw new Error(`the ${name} is not base64url JSON`)
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`the ${name} is not a JSON object`)

  return value as Record<string, unknown>
}

function splitJwt(token: string): SplitJwt {
  const parts = token.trim().replace(BEARER, '').split('.')

  if (parts.length !== 3)
    throw new Error(`a JWT has 3 dot-separated parts, this has ${parts.length}`)

  const [headerPart = '', payloadPart = '', signaturePart = ''] = parts

  return {
    header: segment(headerPart, 'header'),
    payload: segment(payloadPart, 'payload'),
    signatureBytes: Buffer.from(signaturePart, 'base64url').length,
    signingInput: `${headerPart}.${payloadPart}`,
    signaturePart,
  }
}

// Header and payload of a JWT, read without checking the signature.
export function decodeJwt(token: string): Jwt {
  const { header, payload, signatureBytes } = splitJwt(token)

  return { header, payload, signatureBytes }
}

// Mints an HMAC-signed JWT (HS256, HS384 or HS512) from a JSON object payload.
export function signJwt(payload: Record<string, unknown>, secret: string | Uint8Array, options: SignJwtOptions = {}): SignedJwt {
  const algorithm = options.alg ?? 'HS256'
  const header: Record<string, unknown> = { alg: algorithm, typ: 'JWT' }
  const claimsPayload: Record<string, unknown> = { ...payload }

  if (options.expMs !== undefined) {
    const nowSec = Math.floor((options.now ?? Date.now()) / 1000)

    if (claimsPayload.iat === undefined)
      claimsPayload.iat = nowSec

    claimsPayload.exp = nowSec + Math.round(options.expMs / 1000)
  }

  const headerPart = Buffer.from(JSON.stringify(header)).toString('base64url')
  const payloadPart = Buffer.from(JSON.stringify(claimsPayload)).toString('base64url')
  const signingInput = `${headerPart}.${payloadPart}`
  const signature = createHmac(HMAC_HASH[algorithm], secret).update(signingInput).digest('base64url')

  return { token: `${signingInput}.${signature}`, algorithm, header, payload: claimsPayload }
}

// Verifies an HS256/HS384/HS512 JWT signature in constant time and checks exp and nbf claims.
export function verifyJwt(token: string, secret: string | Uint8Array, options: VerifyJwtOptions = {}): JwtVerification {
  const { header, payload, signatureBytes, signingInput, signaturePart } = splitJwt(token)
  const now = options.now ?? Date.now()
  const nowSec = now / 1000
  const claims = claimTimes(payload, now, options.timeZone)
  const rawAlg = typeof header.alg === 'string' ? header.alg : null

  let expired = false
  let notYetValid = false
  let claimError: string | undefined

  if ('exp' in payload && payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp))
      claimError = 'exp claim must be a finite number'
    else if (nowSec >= payload.exp)
      expired = true
  }

  if ('nbf' in payload && payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf))
      claimError ??= 'nbf claim must be a finite number'
    else if (nowSec < payload.nbf)
      notYetValid = true
  }

  if (rawAlg === null || !isJwtAlgorithm(rawAlg)) {
    const reason = rawAlg === null
      ? 'missing alg header'
      : `unsupported algorithm ${rawAlg} (supported: ${JWT_ALGORITHMS.join(', ')})`

    return { valid: false, algorithm: rawAlg, signatureValid: false, expired, notYetValid, reason, header, payload, claims, signatureBytes }
  }

  const expectedSig = createHmac(HMAC_HASH[rawAlg], secret).update(signingInput).digest('base64url')
  const expectedBuf = Buffer.from(expectedSig, 'utf8')
  const actualBuf = Buffer.from(signaturePart, 'utf8')
  const signatureValid = expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)

  let reason: string | undefined

  if (!signatureValid)
    reason = 'invalid signature'
  else if (claimError !== undefined)
    reason = claimError
  else if (expired)
    reason = 'token expired'
  else if (notYetValid)
    reason = 'token not yet valid'

  return {
    valid: reason === undefined,
    algorithm: rawAlg,
    signatureValid,
    expired,
    notYetValid,
    ...reason === undefined ? {} : { reason },
    header,
    payload,
    claims,
    signatureBytes,
  }
}

// The iat, nbf and exp claims that hold a number, as dates against `now`; one past the dates JavaScript holds (microseconds, say) reads as out of range.
export function claimTimes(payload: Record<string, unknown>, now = Date.now(), timeZone?: string): Claim[] {
  return TIME_CLAIMS.flatMap((claim) => {
    const epoch = payload[claim]

    if (typeof epoch !== 'number' || !Number.isFinite(epoch))
      return []

    if (Number.isNaN(new Date(epoch * 1000).getTime()))
      return [{ claim, epoch, local: 'out of range', utc: '', relative: '' }]

    return [{ claim, epoch, ...zoned(epoch * 1000, timeZone), relative: relative(epoch * 1000, now) }]
  })
}
