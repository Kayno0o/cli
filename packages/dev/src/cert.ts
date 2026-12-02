import { X509Certificate } from 'node:crypto'

export type CertStatus = 'valid' | 'expired' | 'not-yet-valid'

export interface CertInfo {
  subject: string
  issuer: string
  sans: string[]
  validFrom: string
  validTo: string
  daysLeft: number
  status: CertStatus
  serial: string
  fingerprint256: string
  ca: boolean
  keyType: string
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
const SAN_SEPARATOR = /,\s*/
const DAY_MS = 86_400_000

function formatKeyType(cert: X509Certificate): string {
  const type = cert.publicKey.asymmetricKeyType
  const details = cert.publicKey.asymmetricKeyDetails

  if (type === undefined)
    return 'unknown'

  if (details?.namedCurve !== undefined)
    return `${type} (${details.namedCurve})`

  return details?.modulusLength !== undefined ? `${type} (${details.modulusLength}-bit)` : type
}

function formatDn(raw: string): string {
  return raw.split('\n').filter(Boolean).join(', ')
}

function parseSans(raw: string | undefined): string[] {
  return raw === undefined || raw.trim() === '' ? [] : raw.split(SAN_SEPARATOR).filter(Boolean)
}

function certStatus(now: number, validFromMs: number, validToMs: number): CertStatus {
  if (now > validToMs)
    return 'expired'

  return now < validFromMs ? 'not-yet-valid' : 'valid'
}

export function inspectCert(pem: string, now = Date.now()): CertInfo {
  const cert = new X509Certificate(pem)
  const validFromMs = cert.validFromDate.getTime()
  const validToMs = cert.validToDate.getTime()
  const daysLeft = Math.floor((validToMs - now) / DAY_MS)
  const status = certStatus(now, validFromMs, validToMs)

  return {
    subject: formatDn(cert.subject),
    issuer: formatDn(cert.issuer),
    sans: parseSans(cert.subjectAltName),
    validFrom: cert.validFromDate.toISOString(),
    validTo: cert.validToDate.toISOString(),
    daysLeft,
    status,
    serial: cert.serialNumber,
    fingerprint256: cert.fingerprint256,
    ca: cert.ca,
    keyType: formatKeyType(cert),
  }
}

export function inspectPemChain(pemText: string, now = Date.now()): CertInfo[] {
  const blocks = pemText.match(PEM_BLOCK)

  if (blocks === null || blocks.length === 0)
    throw new Error('no PEM certificate found')

  return blocks.map(block => inspectCert(block, now))
}
