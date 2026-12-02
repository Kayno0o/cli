import type { AddressInfo, Socket } from 'node:net'
import { createServer } from 'node:net'
import { afterAll, describe, expect, test } from 'bun:test'
import { addressesOf, curlHop, DEFAULT_TLS_TIMEOUT_S, tlsInfo, tlsTimeoutMs } from '../src/net'

const seen: string[] = []
const server = Bun.serve({
  port: 0,
  fetch: (request) => {
    seen.push(request.method)
    const { pathname } = new URL(request.url)

    if (pathname === '/forbidden-delete' && request.method === 'DELETE')
      return new Response(null, { status: 403 })

    if (pathname === '/no-head' && request.method === 'HEAD')
      return new Response(null, { status: 405 })

    if (pathname === '/forbidden-head' && request.method === 'HEAD')
      return new Response(null, { status: 403 })

    if (pathname === '/not-implemented' && request.method === 'HEAD')
      return new Response(null, { status: 501 })

    return new Response('ok', { status: 200 })
  },
})
const base = `http://127.0.0.1:${server.port}`
const hop = { http3: false, insecure: false, get: false }

afterAll(async () => server.stop(true))

describe('addressesOf', () => {
  test('takes an IP literal as it is, without a lookup', async () => {
    expect(await addressesOf('192.0.2.7')).toEqual({ a: ['192.0.2.7'], aaaa: [] })
    expect(await addressesOf('2001:db8::1')).toEqual({ a: [], aaaa: ['2001:db8::1'] })
  })

  test('strips the brackets of an IPv6 host', async () => {
    expect(await addressesOf('[2001:db8::1]')).toEqual({ a: [], aaaa: ['2001:db8::1'] })
  })

  test('answers empty for a name that does not resolve', async () => {
    expect(await addressesOf('nothing.invalid')).toEqual({ a: [], aaaa: [] })
  })
})

describe('curlHop', () => {
  test('reads the status of one request without following anything', async () => {
    const result = await curlHop(`${base}/`, hop)

    expect(result.hop?.status).toBe(200)
  })

  test('asks again with GET when HEAD is answered 405 or 501', async () => {
    seen.length = 0
    expect((await curlHop(`${base}/no-head`, hop)).hop?.status).toBe(200)
    expect((await curlHop(`${base}/not-implemented`, hop)).hop?.status).toBe(200)
    expect(seen).toEqual(['HEAD', 'GET', 'HEAD', 'GET'])
  })

  test('asks again with GET when HEAD is answered with any error status', async () => {
    seen.length = 0
    expect((await curlHop(`${base}/forbidden-head`, hop)).hop?.status).toBe(200)
    expect(seen).toEqual(['HEAD', 'GET'])
  })

  test('never sends a method the caller chose a second time', async () => {
    seen.length = 0
    expect((await curlHop(`${base}/forbidden-delete`, { ...hop, method: 'DELETE' })).hop?.status).toBe(403)
    expect(seen).toEqual(['DELETE'])
  })

  test('does not retry when GET was asked from the start', async () => {
    seen.length = 0
    await curlHop(`${base}/no-head`, { ...hop, get: true })
    expect(seen).toEqual(['GET'])
  })

  test('carries the curl failure when nothing listens', async () => {
    const free = Bun.serve({ port: 0, fetch: () => new Response('') })
    const port = free.port

    await free.stop(true)

    const result = await curlHop(`http://127.0.0.1:${port}/`, hop)

    expect(result.hop).toBeUndefined()
    expect(result.exitcode).toBeGreaterThan(0)
  })
})

describe('tlsInfo', () => {
  test('preserves TLS protocol error when the port speaks plain HTTP instead of TLS', async () => {
    const result = await tlsInfo('127.0.0.1', server.port!)

    expect('error' in result).toBe(true)

    if ('error' in result)
      expect(result.error).toMatch(/EPROTO|SSL|WRONG_VERSION_NUMBER|ECONNRESET|closed/i)
  })

  test('preserves ECONNREFUSED when nothing listens on the port', async () => {
    const temp = createServer()

    await new Promise<void>(resolve => temp.listen(0, '127.0.0.1', resolve))
    const closedPort = (temp.address() as AddressInfo).port

    await new Promise<void>(resolve => temp.close(() => resolve()))

    const result = await tlsInfo('127.0.0.1', closedPort)

    expect('error' in result).toBe(true)

    if ('error' in result)
      expect(result.error).toContain('ECONNREFUSED')
  })

  test('preserves timeout error when the server stalls the handshake', async () => {
    const sockets: Socket[] = []
    const silent = createServer((socket) => {
      sockets.push(socket)
    })

    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    const silentPort = (silent.address() as AddressInfo).port

    try {
      const result = await tlsInfo('127.0.0.1', silentPort, { timeoutS: 0.15 })

      expect(result).toEqual({ error: 'timed out after 150ms' })
    }
    finally {
      for (const socket of sockets)
        socket.destroy()

      await new Promise<void>(resolve => silent.close(() => resolve()))
    }
  })

  test('preserves DNS lookup error when hostname cannot be resolved', async () => {
    const result = await tlsInfo('nonexistent.invalid', 443, { timeoutS: 2 })

    expect('error' in result).toBe(true)

    if ('error' in result)
      expect(result.error).toMatch(/ENOTFOUND|EAI_AGAIN|getaddrinfo/i)
  })

  test('honors timeouts above the default 10s without clamping', () => {
    expect(tlsTimeoutMs()).toBe(DEFAULT_TLS_TIMEOUT_S * 1000)
    expect(tlsTimeoutMs(30)).toBe(30_000)
    expect(tlsTimeoutMs(0.5)).toBe(500)
  })
})
