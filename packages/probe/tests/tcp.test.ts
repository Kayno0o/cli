import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { parseTcpTarget, tcpProbe } from '../src/tcp'

describe('parseTcpTarget', () => {
  test('parses host:port, IPv4:port and bracketed [IPv6]:port', () => {
    expect(parseTcpTarget('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseTcpTarget('127.0.0.1:8080')).toEqual({ host: '127.0.0.1', port: 8080 })
    expect(parseTcpTarget('[::1]:5432')).toEqual({ host: '::1', port: 5432 })
    expect(parseTcpTarget('[2001:db8::1]:1')).toEqual({ host: '2001:db8::1', port: 1 })
    expect(parseTcpTarget('localhost:65535')).toEqual({ host: 'localhost', port: 65535 })
  })

  test('rejects missing ports, invalid port ranges, URLs and unbracketed IPv6', () => {
    expect(parseTcpTarget('example.com')).toBeUndefined()
    expect(parseTcpTarget(':80')).toBeUndefined()
    expect(parseTcpTarget('example.com:')).toBeUndefined()
    expect(parseTcpTarget('example.com:0')).toBeUndefined()
    expect(parseTcpTarget('example.com:65536')).toBeUndefined()
    expect(parseTcpTarget('example.com:abc')).toBeUndefined()
    expect(parseTcpTarget('::1:80')).toBeUndefined()
    expect(parseTcpTarget('[example.com]:80')).toBeUndefined()
    expect(parseTcpTarget('http://example.com:80')).toBeUndefined()
    expect(parseTcpTarget('example.com/path:80')).toBeUndefined()
    expect(parseTcpTarget('bad host:80')).toBeUndefined()
  })
})

describe('tcpProbe', () => {
  const server = createServer((socket) => {
    socket.end()
  })
  let port = 0

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  test('connects to a listening TCP server and reports remote IP, port and timings', async () => {
    const result = await tcpProbe(`127.0.0.1:${port}`, '127.0.0.1', port)

    expect(result.connected).toBe(true)

    if (!result.connected)
      return

    expect(result.host).toBe('127.0.0.1')
    expect(result.port).toBe(port)
    expect(result.remoteIp).toBe('127.0.0.1')
    expect(result.remotePort).toBe(port)
    expect(result.timings.dns).toBe(0)
    expect(result.timings.connect).toBeGreaterThanOrEqual(0)
    expect(result.timings.total).toBeGreaterThanOrEqual(0)
  })

  test('connects using an address override (--resolve)', async () => {
    const result = await tcpProbe(`db.internal:${port}`, 'db.internal', port, { address: '127.0.0.1' })

    expect(result).toMatchObject({
      target: `db.internal:${port}`,
      host: 'db.internal',
      port,
      connected: true,
      remoteIp: '127.0.0.1',
      remotePort: port,
    })
  })

  test('reports failure when the port refuses connections', async () => {
    const tempServer = createServer()

    await new Promise<void>(resolve => tempServer.listen(0, '127.0.0.1', resolve))
    const closedPort = (tempServer.address() as AddressInfo).port

    await new Promise<void>(resolve => tempServer.close(() => resolve()))

    const result = await tcpProbe(`127.0.0.1:${closedPort}`, '127.0.0.1', closedPort, { timeoutMs: 2000 })

    expect(result.connected).toBe(false)

    if (result.connected)
      return

    expect(result.error.length).toBeGreaterThan(0)
    expect(result.timings.total).toBeGreaterThanOrEqual(0)
  })
})
