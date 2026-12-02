import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { network, queryRecordTypes } from '../src/dns'
import { dnsServer } from './fixtures/dns-server'

let local: Awaited<ReturnType<typeof dnsServer>>
let silent: Awaited<ReturnType<typeof dnsServer>>

beforeAll(async () => {
  local = await dnsServer({
    'example.test': {
      records: [
        { type: 'NS', target: 'ns1.example.test', ttl: 3600 },
        { type: 'MX', priority: 20, exchange: 'mx2.example.test', ttl: 300 },
        { type: 'MX', priority: 10, exchange: 'mx1.example.test', ttl: 300 },
        { type: 'TXT', entries: ['v=spf1 include:example.test ~all'], ttl: 300 },
        { type: 'TXT', entries: ['google-site-verification=abc'], ttl: 300 },
        { type: 'CAA', critical: 0, tag: 'issue', value: 'letsencrypt.org', ttl: 300 },
        { type: 'SOA', nsname: 'ns1.example.test', hostmaster: 'hostmaster.example.test', serial: 2026010101, refresh: 7200, retry: 900, expire: 1209600, minttl: 300, ttl: 3600 },
      ],
    },
    'ns1.example.test': { records: [{ type: 'A', address: '192.0.2.53', ttl: 3600 }] },
    'www.example.test': { records: [{ type: 'A', address: '192.0.2.1', ttl: 60 }, { type: 'AAAA', address: '2001:db8::1', ttl: 120 }] },
    'alias.example.test': { records: [{ type: 'CNAME', target: 'WWW.example.test', ttl: 30 }] },
    'empty.example.test': { records: [] },
    'gone.example.test': { records: [], missing: true },
  })
  silent = await dnsServer({}, { silent: true })
})

afterAll(() => {
  local.stop()
  silent.stop()
})

describe('network', () => {
  const server = () => ({ name: 'local', address: local.address })
  const client = () => network(1000, server())

  test('reads the A and AAAA records with the shortest TTL', async () => {
    expect(await client().records(server(), 'www.example.test')).toEqual({ a: ['192.0.2.1'], aaaa: ['2001:db8::1'], cname: [], ttl: 60 })
  })

  test('an alias gives its target in lowercase along with the records it leads to', async () => {
    expect(await client().records(server(), 'alias.example.test')).toMatchObject({ a: ['192.0.2.1'], cname: ['www.example.test'] })
  })

  test('a name with no records and a name that does not exist both read as no records, not a failure', async () => {
    expect(await client().records(server(), 'empty.example.test')).toEqual({ a: [], aaaa: [], cname: [], ttl: null })
    expect(await client().records(server(), 'gone.example.test')).toEqual({ a: [], aaaa: [], cname: [], ttl: null })
  })

  test('a server that never answers is reported as such', async () => {
    expect(await client().records({ name: 'down', address: silent.address }, 'www.example.test')).toMatchObject({ a: [], error: 'no answer' })
  })

  test('finds a zone\'s nameservers and their address, an alias having none of its own', async () => {
    expect(await client().nameservers('example.test')).toEqual(['ns1.example.test'])
    expect(await client().nameservers('alias.example.test')).toEqual([])
    expect(await client().addressOf('ns1.example.test')).toBe('192.0.2.53')
    expect(await client().addressOf('gone.example.test')).toBeUndefined()
  })

  test('names the server a resolver is reached at', () => {
    expect(client().servers(server())).toBe(local.address)
  })
})

describe('queryRecordTypes', () => {
  test('queries requested record types (A, AAAA, CNAME, MX, TXT, CAA, NS, SOA) against the server', async () => {
    const mailAndMeta = await queryRecordTypes('example.test', ['MX', 'TXT', 'CAA', 'NS', 'SOA'], 1000, [local.address])

    expect(mailAndMeta).toEqual([
      { type: 'MX', values: ['10 mx1.example.test', '20 mx2.example.test'] },
      { type: 'TXT', values: ['v=spf1 include:example.test ~all', 'google-site-verification=abc'] },
      { type: 'CAA', values: ['0 issue "letsencrypt.org"'] },
      { type: 'NS', values: ['ns1.example.test'] },
      { type: 'SOA', values: ['ns1.example.test hostmaster.example.test serial=2026010101 refresh=7200 retry=900 expire=1209600 minttl=300'] },
    ])

    const addrs = await queryRecordTypes('www.example.test', ['A', 'AAAA', 'MX'], 1000, [local.address])

    expect(addrs).toEqual([
      { type: 'A', values: ['192.0.2.1'] },
      { type: 'AAAA', values: ['2001:db8::1'] },
      { type: 'MX', values: [] },
    ])

    const alias = await queryRecordTypes('alias.example.test', ['CNAME'], 1000, [local.address])

    expect(alias).toEqual([{ type: 'CNAME', values: ['www.example.test'] }])
  })

  test('reports empty values for missing names and error when resolver never answers', async () => {
    expect(await queryRecordTypes('gone.example.test', ['MX', 'SOA'], 1000, [local.address])).toEqual([
      { type: 'MX', values: [] },
      { type: 'SOA', values: [] },
    ])

    const timedOut = await queryRecordTypes('example.test', ['MX'], 1000, [silent.address])

    expect(timedOut).toEqual([{ type: 'MX', values: [], error: 'no answer' }])
  })
})
