import { describe, expect, test } from 'bun:test'
import { inspectCert, inspectPemChain } from '../src/cert'

export const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS6gAwIBAgIUUvJkJn7dfOy0ygCrdBAsGdQ+XSQwCgYIKoZIzj0EAwIw
KjEVMBMGA1UEAwwMVGVzdCBSb290IENBMREwDwYDVQQKDAhEZXYgVGVzdDAeFw0y
NjEyMDIxNTQ2MTRaFw0zNjExMjkxNTQ2MTRaMCoxFTATBgNVBAMMDFRlc3QgUm9v
dCBDQTERMA8GA1UECgwIRGV2IFRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AAQU8xZnaaUIsXCLyckR9jq3L5807BUJb6arezJ5Oap/AknB7pZa/nlZDb6yJCIZ
PofE2viP5ukoccZ6vWe2AobiozIwMDAdBgNVHQ4EFgQUyetXFu40GROkk5EwbcEx
eTYh3e8wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAq6kj0KT0
9/tekMb+i9GSfcRcedbV2qOrxi5UwVof/AYCIQDFuMfrNWdownGpNC2jnoqxyELO
d908cJbI/vV1gVP0Bw==
-----END CERTIFICATE-----`

export const TEST_LEAF_PEM = `-----BEGIN CERTIFICATE-----
MIIBljCCAT2gAwIBAgIUduVW7EW5wbKusafx/pyUD5PGHL8wCgYIKoZIzj0EAwIw
KjEVMBMGA1UEAwwMVGVzdCBSb290IENBMREwDwYDVQQKDAhEZXYgVGVzdDAeFw0y
NjEyMDIxNTQ2MTRaFw0yNzEyMDIxNTQ2MTRaMC0xGDAWBgNVBAMMD2FwcC5leGFt
cGxlLmNvbTERMA8GA1UECgwIRGV2IFRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMB
BwNCAASCwwxGjo/v7bK3Ek0/BQhaPTCGL8D4ynmsOBXWSTX62AsYAsV9Xq7nZ0fb
YPgKb6VAqRyL2uBSe6ng/UHN3Chtoz4wPDAJBgNVHRMEAjAAMC8GA1UdEQQoMCaC
D2FwcC5leGFtcGxlLmNvbYINKi5leGFtcGxlLmNvbYcEwAACATAKBggqhkjOPQQD
AgNHADBEAiApyjrCD36D9RaCr2w7Rmz45WZU/bYC98PPKCbJDoQ/lQIgWoNPLCm1
4KEXwlRnZkj1PVqSXUAnigxAxpbL/YqS9Yg=
-----END CERTIFICATE-----`

describe('inspectCert', () => {
  test('extracts subject, issuer, SANs, validity, serial, fingerprint, CA flag and key type', () => {
    const midValidity = Date.parse('2027-06-02T15:46:14Z')
    const info = inspectCert(TEST_LEAF_PEM, midValidity)

    expect(info.subject).toBe('CN=app.example.com, O=Dev Test')
    expect(info.issuer).toBe('CN=Test Root CA, O=Dev Test')
    expect(info.sans).toEqual(['DNS:app.example.com', 'DNS:*.example.com', 'IP Address:192.0.2.1'])
    expect(info.validFrom).toBe('2026-12-02T15:46:14.000Z')
    expect(info.validTo).toBe('2027-12-02T15:46:14.000Z')
    expect(info.status).toBe('valid')
    expect(info.daysLeft).toBe(183)
    expect(info.ca).toBe(false)
    expect(info.keyType).toBe('ec (prime256v1)')
    expect(info.serial).toMatch(/^[0-9A-F]+$/)
    expect(info.fingerprint256).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })

  test('detects expired and not-yet-valid certificates', () => {
    const expired = inspectCert(TEST_LEAF_PEM, Date.parse('2028-01-01T15:46:14Z'))

    expect(expired.status).toBe('expired')
    expect(expired.daysLeft).toBe(-30)

    const future = inspectCert(TEST_LEAF_PEM, Date.parse('2026-01-01T00:00:00Z'))

    expect(future.status).toBe('not-yet-valid')
  })

  test('recognizes CA flag and empty SANs', () => {
    const ca = inspectCert(TEST_CA_PEM, Date.parse('2027-01-01T00:00:00Z'))

    expect(ca.ca).toBe(true)
    expect(ca.sans).toEqual([])
    expect(ca.subject).toBe('CN=Test Root CA, O=Dev Test')
  })
})

describe('inspectPemChain', () => {
  test('parses multiple PEM certificates in a chain', () => {
    const chain = `${TEST_LEAF_PEM}\n\n${TEST_CA_PEM}\n`
    const certs = inspectPemChain(chain, Date.parse('2027-01-01T00:00:00Z'))

    expect(certs).toHaveLength(2)
    expect(certs[0]!.ca).toBe(false)
    expect(certs[1]!.ca).toBe(true)
  })

  test('throws on missing or corrupted PEM', () => {
    expect(() => inspectPemChain('not a cert')).toThrow('no PEM certificate found')
    expect(() => inspectPemChain('-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----')).toThrow()
  })
})
