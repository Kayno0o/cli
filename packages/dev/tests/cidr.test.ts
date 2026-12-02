import { describe, expect, test } from 'bun:test'
import { cidrContains, parseCidr, parseIp } from '../src/cidr'

describe('parseIp', () => {
  test('parses and normalizes IPv4 and IPv6 addresses', () => {
    expect(parseIp('192.168.1.42')).toMatchObject({ version: 4, normalized: '192.168.1.42' })
    expect(parseIp('2001:0db8:0000:0000:0000:0000:0000:0001')).toMatchObject({ version: 6, normalized: '2001:db8::1' })
    expect(parseIp('::')).toMatchObject({ version: 6, normalized: '::' })
    expect(parseIp('::1')).toMatchObject({ version: 6, normalized: '::1' })
    expect(parseIp('2001:db8:0:1:1:1:1:1')).toMatchObject({ version: 6, normalized: '2001:db8:0:1:1:1:1:1' })
    expect(parseIp('::ffff:192.0.2.128')).toMatchObject({ version: 6, normalized: '::ffff:c000:280' })
  })

  test('rejects invalid IP addresses', () => {
    expect(() => parseIp('256.0.0.1')).toThrow()
    expect(() => parseIp('01.2.3.4')).toThrow()
    expect(() => parseIp('1.2.3')).toThrow()
    expect(() => parseIp('1::2::3')).toThrow()
    expect(() => parseIp('1:2:3:4:5:6:7::8')).toThrow()
    expect(() => parseIp(':::')).toThrow()
    expect(() => parseIp('not-an-ip')).toThrow()
  })
})

describe('parseCidr', () => {
  test('computes IPv4 /24 details', () => {
    expect(parseCidr('192.168.1.42/24')).toEqual({
      cidr: '192.168.1.0/24',
      version: 4,
      prefix: 24,
      network: '192.168.1.0',
      broadcast: '192.168.1.255',
      netmask: '255.255.255.0',
      firstHost: '192.168.1.1',
      lastHost: '192.168.1.254',
      total: '256',
      usable: '254',
    })
  })

  test('handles IPv4 /31 (RFC 3021), /32 and /0', () => {
    expect(parseCidr('10.0.0.5/31')).toEqual({
      cidr: '10.0.0.4/31',
      version: 4,
      prefix: 31,
      network: '10.0.0.4',
      broadcast: '10.0.0.5',
      netmask: '255.255.255.254',
      firstHost: '10.0.0.4',
      lastHost: '10.0.0.5',
      total: '2',
      usable: '2',
    })

    expect(parseCidr('10.0.0.5/32')).toEqual({
      cidr: '10.0.0.5/32',
      version: 4,
      prefix: 32,
      network: '10.0.0.5',
      broadcast: '10.0.0.5',
      netmask: '255.255.255.255',
      firstHost: '10.0.0.5',
      lastHost: '10.0.0.5',
      total: '1',
      usable: '1',
    })

    expect(parseCidr('0.0.0.0/0')).toMatchObject({
      cidr: '0.0.0.0/0',
      network: '0.0.0.0',
      broadcast: '255.255.255.255',
      netmask: '0.0.0.0',
      total: '4294967296',
      usable: '4294967294',
    })
  })

  test('computes IPv6 /64 and /128 details without broadcast or netmask', () => {
    const v6 = parseCidr('2001:db8::1/64')

    expect(v6).toEqual({
      cidr: '2001:db8::/64',
      version: 6,
      prefix: 64,
      network: '2001:db8::',
      firstHost: '2001:db8::',
      lastHost: '2001:db8::ffff:ffff:ffff:ffff',
      total: '18446744073709551616',
      usable: '18446744073709551616',
    })
    expect('broadcast' in v6).toBe(false)
    expect('netmask' in v6).toBe(false)

    expect(parseCidr('::1/128')).toMatchObject({
      cidr: '::1/128',
      network: '::1',
      firstHost: '::1',
      lastHost: '::1',
      total: '1',
      usable: '1',
    })
  })

  test('rejects invalid CIDRs and out-of-range prefixes', () => {
    expect(() => parseCidr('192.168.1.0')).toThrow()
    expect(() => parseCidr('192.168.1.0/33')).toThrow()
    expect(() => parseCidr('2001:db8::/129')).toThrow()
    expect(() => parseCidr('192.168.1.0/-1')).toThrow()
  })
})

describe('cidrContains', () => {
  test('checks IPv4 and IPv6 membership and cross-family mismatch', () => {
    expect(cidrContains('192.168.1.0/24', '192.168.1.255').contained).toBe(true)
    expect(cidrContains('192.168.1.0/24', '192.168.2.0').contained).toBe(false)
    expect(cidrContains('2001:db8::/32', '2001:db8:abcd::1').contained).toBe(true)
    expect(cidrContains('2001:db8::/32', '2001:db9::1').contained).toBe(false)
    expect(cidrContains('192.168.1.0/24', '2001:db8::1').contained).toBe(false)
  })
})
