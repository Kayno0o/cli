import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { parseRecordTypes } from '../src/commands/dns'

const CLI = new URL('../src/probe.ts', import.meta.url).pathname
const temp = tempDirs()

async function probe(args: string[]) {
  const child = Bun.spawn([process.execPath, CLI, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

interface Json {
  status: number
  url: string
  chain: { status: number }[]
  addresses: unknown
  tls: { protocol: string } | null
  certificate: { names: string[], daysLeft: number } | null
  headers: Record<string, string>
  cookies: { name: string, httpOnly: boolean, secure: boolean, sameSite: string | null, issues: string[] }[]
  failedHop: { url: string, error: string } | null
  warnings: string[]
}

function parsed(out: string): Json {
  return JSON.parse(out) as Json
}

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    const { pathname } = new URL(request.url)

    if (pathname === '/old')
      return new Response(null, { status: 301, headers: { location: '/mid' } })

    if (pathname === '/mid')
      return new Response(null, { status: 302, headers: { location: '/final' } })

    if (pathname === '/loop')
      return new Response(null, { status: 302, headers: { location: '/loop' } })

    // /ten/10 redirects to /ten/9 and so on, /ten/0 answering: ten redirects in all.
    if (pathname.startsWith('/ten/')) {
      const left = Number(pathname.slice('/ten/'.length))

      return left === 0 ? new Response('end') : new Response(null, { status: 302, headers: { location: `/ten/${left - 1}` } })
    }

    if (pathname === '/dead')
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1/x' } })

    if (pathname === '/seen')
      return new Response('x', { headers: { server: `${request.headers.get('x-probe') ?? 'none'} at ${request.headers.get('host')}` } })

    if (pathname === '/slow') {
      await Bun.sleep(1500)

      return new Response('late')
    }

    // Allows https://app.test to PUT with content-type, when the preflight asks the way a browser does.
    if (pathname === '/cors' && request.method === 'OPTIONS') {
      const origin = request.headers.get('origin')
      const asked = request.headers.get('access-control-request-method') !== null

      return new Response(null, { status: 204, headers: origin === 'https://app.test' && asked ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, PUT', 'access-control-allow-headers': 'content-type', 'vary': 'Origin' } : {} })
    }

    // Allows the echoed origin but omits Vary: Origin, triggering a CORS warning.
    if (pathname === '/cors-warn' && request.method === 'OPTIONS') {
      const origin = request.headers.get('origin')

      return new Response(null, { status: 204, headers: origin === null ? {} : { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type' } })
    }

    if (pathname === '/nohead' && request.method === 'HEAD')
      return new Response(null, { status: 405 })

    if (pathname === '/cookies') {
      const headers = new Headers({ 'content-type': 'text/plain' })

      headers.append('set-cookie', 'sid=secret; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT')
      headers.append('set-cookie', 'prefs=dark; HttpOnly; SameSite=Lax')
      headers.append('set-cookie', 'cross=1; HttpOnly; SameSite=None')

      return new Response('ok', { headers })
    }

    return new Response('hello', { headers: { 'content-type': 'text/plain', 'cache-control': 'max-age=60', 'alt-svc': 'h3=":443"; ma=60', 'via': '1.1 testproxy' } })
  },
})

afterAll(async () => server.stop(true))

const base = `http://127.0.0.1:${server.port}`

describe('probe against a local http server', () => {
  test('follows redirects hop by hop and reports the final answer', async () => {
    const { code, out } = await probe([`${base}/old`, '--json'])
    const report = parsed(out)

    expect(code).toBe(0)
    expect(report.chain.map((hop: { status: number }) => hop.status)).toEqual([301, 302, 200])
    expect(report).toMatchObject({ status: 200, version: '1.1', url: `${base}/final`, tls: null, certificate: null, cdn: '1.1 testproxy (via)', offers: { h2: false, h3: true, altSvc: ['h3'] }, headers: { 'content-type': 'text/plain', 'cache-control': 'max-age=60' } })
    expect(report.addresses).toEqual({ a: ['127.0.0.1'], aaaa: [] })
    expect(report.warnings).toEqual(['the site is not served over https'])
  })

  test('prints the chain, timings and a warning in text', async () => {
    const { code, out, err } = await probe([`${base}/old`, '--verbose'])

    expect(code).toBe(0)
    expect(out).toStartWith(`HTTP/1.1 200 ${base}/final`)
    expect(out).toMatch(/301\s+HTTP\/1\.1/)
    expect(out).toMatch(/timings\s+dns \d+ms, connect \d+ms, tls 0ms, first byte \d+ms, total \d+ms/)
    expect(out).toContain('offers        h2 no, h3 yes (alt-svc h3)')
    expect(out).toContain('warning: the site is not served over https')
    expect(err).toBe('')
  })

  test('prints detailed summary by default for 1 target, and one line with --compact', async () => {
    const detailed = await probe([`${base}/old`])

    expect(detailed.code).toBe(0)
    expect(detailed.out).toStartWith(`HTTP/1.1 200 ${base}/final`)
    expect(detailed.out).toContain('timings')
    expect(detailed.out).toContain('security')

    const oneLine = await probe([`${base}/old`, '--compact'])

    expect(oneLine.code).toBe(0)
    expect(oneLine.out.trimEnd().split('\n')).toHaveLength(1)
    expect(oneLine.out).toMatch(new RegExp(`^HTTP/1\\.1 200 ${base}/final\\s+\\d+ms\\s+2 redirects\\s+127\\.0\\.0\\.1\\s+warning: the site is not served over https\\n$`))
  })

  test('--all-headers includes every response header and securityHeaders audits missing headers', async () => {
    const report = parsed((await probe([`${base}/final`, '--all-headers', '--json'])).out) as Json & { securityHeaders: { missing: string[] } }

    expect(report.headers['alt-svc']).toBe('h3=":443"; ma=60')
    expect(report.headers.via).toBe('1.1 testproxy')
    expect(report.securityHeaders.missing).toContain('content-security-policy')
  })

  test('probes several targets, one line each, exiting 1 when one cannot be reached', async () => {
    const both = await probe([`${base}/final`, `${base}/old`])

    expect(both.code).toBe(0)
    expect(both.out.trimEnd().split('\n')).toHaveLength(2)

    const mixed = await probe([`${base}/final`, 'http://127.0.0.1:1/'])

    expect(mixed.code).toBe(1)
    expect(mixed.out.trimEnd().split('\n')).toHaveLength(1)
    expect(mixed.err).toContain('could not reach 127.0.0.1:1')
  })

  test('--json is the same object for one target and an array for several, an unreachable one being {target, error}', async () => {
    const one = parsed((await probe([`${base}/final`, '--json'])).out)
    const singleFailed = await probe(['http://127.0.0.1:1/', '--json'])
    const several = JSON.parse((await probe([`${base}/final`, 'http://127.0.0.1:1/', '--json'])).out) as [Json, { target: string, error: string }]

    expect(one.status).toBe(200)
    expect(singleFailed.code).toBe(1)
    expect(singleFailed.err).toBe('')
    expect(JSON.parse(singleFailed.out)).toMatchObject({ target: 'http://127.0.0.1:1/', error: expect.stringContaining('could not reach') })
    expect(several[0].status).toBe(200)
    expect(several[1]).toMatchObject({ target: 'http://127.0.0.1:1/', error: expect.stringContaining('could not reach') })
  })

  test('-H sends a header with every request', async () => {
    const report = parsed((await probe([`${base}/seen`, '-H', 'X-Probe: yes', '--json'])).out)

    expect(report.headers.server).toStartWith('yes at')
    expect((await probe([`${base}/seen`, '-H', 'no colon'])).code).toBe(2)
  })

  test('--resolve reaches a host at the address given, keeping the Host header', async () => {
    const target = `http://my.test:${server.port}/seen`
    const report = parsed((await probe([target, '--resolve', 'my.test:127.0.0.1', '--json'])).out)

    expect(report.headers.server).toBe(`none at my.test:${server.port}`)
    expect(report.addresses).toEqual({ a: ['127.0.0.1'], aaaa: [] })
    expect((await probe([target, '--resolve', 'my.test'])).code).toBe(2)
    expect((await probe([target, '--resolve', 'my.test:nope'])).code).toBe(2)
  })

  test('probe cors says whether the preflight lets the request through, exiting 1 when it does not', async () => {
    const allowed = await probe(['cors', 'https://app.test/', `${base}/cors`, '--method', 'put'])

    expect(allowed.code).toBe(0)
    expect(allowed.out).toStartWith(`ok: allowed 204 ${base}/cors  from https://app.test, PUT with content-type`)
    expect(allowed.out).toContain('  access-control-allow-methods GET, PUT')

    const refused = await probe(['cors', 'https://evil.test', `${base}/cors`, '--json'])

    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out)).toEqual({ target: `${base}/cors`, url: `${base}/cors`, status: 204, request: { origin: 'https://evil.test', method: 'POST', headers: ['content-type'] }, allowed: false, reasons: ['no access-control-allow-origin', 'access-control-allow-headers does not cover content-type'], warnings: [], headers: {} })

    const header = await probe(['cors', 'https://app.test', `${base}/cors`, '--cors-headers', 'content-type, x-trace', '--json'])

    expect((JSON.parse(header.out) as { reasons: string[] }).reasons).toEqual(['access-control-allow-headers does not cover x-trace'])
    expect((await probe(['cors', 'https://app.test', 'http://127.0.0.1:1/'])).code).toBe(1)

    const bare = JSON.parse((await probe(['cors', 'https://app.test', `${base}/cors`, '--method', 'get', '--cors-headers', '', '--json'])).out) as { request: unknown, allowed: boolean }

    expect(bare).toMatchObject({ request: { origin: 'https://app.test', method: 'GET', headers: [] }, allowed: true })

    const failedJson = await probe(['cors', 'https://app.test', 'http://127.0.0.1:1/', '--json'])

    expect(failedJson.code).toBe(1)
    expect(failedJson.err).toBe('')
    expect(JSON.parse(failedJson.out)).toMatchObject({ target: 'http://127.0.0.1:1/', error: expect.stringContaining('could not reach') })
  })

  test('probe cors --fail-on-warn exits 1 when allowed preflight reports warnings', async () => {
    const clean = await probe(['cors', 'https://app.test', `${base}/cors`, '--method', 'put', '--fail-on-warn'])

    expect(clean.code).toBe(0)

    const warned = await probe(['cors', 'https://app.test', `${base}/cors-warn`])

    expect(warned.code).toBe(0)
    expect(warned.out).toContain('warning: if the origin is echoed back from the request, vary lacks origin')

    const failed = await probe(['cors', 'https://app.test', `${base}/cors-warn`, '--fail-on-warn'])

    expect(failed.code).toBe(1)

    const failedJson = await probe(['cors', 'https://app.test', `${base}/cors-warn`, '--fail-on-warn', '--json'])

    expect(failedJson.code).toBe(1)
    expect(JSON.parse(failedJson.out)).toMatchObject({
      allowed: true,
      warnings: ['if the origin is echoed back from the request, vary lacks origin: a cache may hand this answer to another origin'],
    })
  })

  test('probe cors and probe dns validate their arguments', async () => {
    expect((await probe(['cors', 'not an origin', base])).code).toBe(2)
    expect((await probe(['cors', 'localhost:3000', base])).err).toContain('origin takes an origin such as https://app.example.com, not localhost:3000')
    expect((await probe(['dns', '127.0.0.1'])).err).toContain('probe dns takes a name, not the address 127.0.0.1')
    expect((await probe(['dns', '-t', 'NOPE', 'example.com'])).code).toBe(2)
  })

  test('--timeout gives up on a slow answer', async () => {
    expect((await probe([`${base}/slow`, '-t', '300ms'])).code).toBe(1)
    expect((await probe([`${base}/slow`, '-t', '10s'])).code).toBe(0)
  })

  test('retries with GET when HEAD is refused', async () => {
    const report = parsed((await probe([`${base}/nohead`, '--json'])).out)

    expect(report.status).toBe(200)
  })

  test('stops a redirect loop and warns', async () => {
    const report = parsed((await probe([`${base}/loop`, '--json'])).out)

    expect(report.chain).toHaveLength(11)
    expect(report.warnings).toContain('more than 10 redirects')
  })

  test('follows exactly ten redirects to their end', async () => {
    const report = parsed((await probe([`${base}/ten/10`, '--json'])).out)

    expect(report.status).toBe(200)
    expect(report.chain).toHaveLength(11)
    expect(report.warnings).not.toContain('more than 10 redirects')
  })

  test('a redirect to a target that does not answer warns, naming it, and exits 1', async () => {
    const { code, out } = await probe([`${base}/dead`])

    expect(code).toBe(1)
    expect(out).toContain('the redirect to http://127.0.0.1:1/x got no answer:')

    const json = await probe([`${base}/dead`, '--json'])

    expect(json.code).toBe(1)
    expect(parsed(json.out).failedHop).toMatchObject({ url: 'http://127.0.0.1:1/x', error: expect.any(String) })
  })

  test('a bare domain falls back to http when https is not served', async () => {
    const report = parsed((await probe([`127.0.0.1:${server.port}/final`, '--json'])).out)

    expect(report.url).toBe(`${base}/final`)
    expect(report.tls).toBeNull()
    // Why https failed stays in the warning.
    expect(report.warnings.some(warning => warning.startsWith('the site is not served over https: '))).toBe(true)
  })

  test('audits Set-Cookie headers when present and stays silent when none are set', async () => {
    const clean = await probe([`${base}/final`])

    expect(clean.out).not.toContain('cookies')
    expect(parsed((await probe([`${base}/final`, '--json'])).out).cookies).toEqual([])

    const res = await probe([`${base}/cookies`, '--json'])
    const report = parsed(res.out)

    expect(res.code).toBe(0)
    expect(report.cookies).toEqual([
      { name: 'sid', httpOnly: false, secure: false, sameSite: null, issues: ['missing HttpOnly', 'missing SameSite'] },
      { name: 'prefs', httpOnly: true, secure: false, sameSite: 'Lax', issues: [] },
      { name: 'cross', httpOnly: true, secure: false, sameSite: 'None', issues: ['SameSite=None without Secure'] },
    ])
    expect(report.warnings).toContain('cookie "sid": missing HttpOnly, missing SameSite')
    expect(report.warnings).toContain('cookie "cross": SameSite=None without Secure')
    expect(report.warnings.some(w => w.includes('"prefs"'))).toBe(false)

    const text = await probe([`${base}/cookies`])

    expect(text.out).toContain('cookies       sid (missing HttpOnly, missing SameSite); prefs (ok); cross (SameSite=None without Secure)')
  })

  test('--fail-on-warn exits 1 when http target reports warnings', async () => {
    expect((await probe([`${base}/final`])).code).toBe(0)
    expect((await probe([`${base}/final`, '--fail-on-warn'])).code).toBe(1)

    const json = await probe([`${base}/final`, '--fail-on-warn', '--json'])

    expect(json.code).toBe(1)
    expect(parsed(json.out).warnings).toContain('the site is not served over https')
  })

  test('probe dns accepts --fail-on-warn and -t in help and option parsing', async () => {
    const help = await probe(['dns', '--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('--fail-on-warn')
    expect(help.out).toContain('-t, --type')
    expect((await probe(['dns', '--fail-on-warn', '127.0.0.1'])).code).toBe(2)
    expect(parseRecordTypes(['mx,txt,MX'])).toEqual(['MX', 'TXT'])
    expect(parseRecordTypes(['a', 'aaaa,ns'])).toEqual(['A', 'AAAA', 'NS'])
    expect(() => parseRecordTypes(['NOPE'])).toThrow()
    expect(() => parseRecordTypes([''])).toThrow()

    const typed = await probe(['dns', '-t', 'MX,TXT', '--timeout', '1s', 'nonexistent.invalid', '--json'])

    expect(typed.code).toBe(1)
    expect(typed.err).toBe('')
    expect(JSON.parse(typed.out)).toMatchObject({
      target: 'nonexistent.invalid',
      records: [
        { type: 'MX', values: [] },
        { type: 'TXT', values: [] },
      ],
    })
  })

  test('probe ip declares -4/--ipv4 and -6/--ipv6 cleanly and rejects passing both', async () => {
    const help = await probe(['ip', '--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('-4, --ipv4')
    expect(help.out).toContain('-6, --ipv6')
    expect(help.out).not.toContain('--4')
    expect(help.out).not.toContain('--6')

    const both = await probe(['ip', '-4', '-6'])

    expect(both.code).toBe(2)
    expect(both.err).toContain('--ipv4 cannot be used with --ipv6')
  })

  test('probe tls outputs structured JSON on single-target error and propagates socket error details', async () => {
    const temp = createServer()

    await new Promise<void>(resolve => temp.listen(0, '127.0.0.1', resolve))
    const closedPort = (temp.address() as AddressInfo).port

    await new Promise<void>(resolve => temp.close(() => resolve()))

    const refusedJson = await probe(['tls', `127.0.0.1:${closedPort}`, '--json'])

    expect(refusedJson.code).toBe(1)
    expect(refusedJson.err).toBe('')
    expect(JSON.parse(refusedJson.out)).toMatchObject({
      target: `127.0.0.1:${closedPort}`,
      error: expect.stringContaining('ECONNREFUSED'),
    })

    const refusedText = await probe(['tls', `127.0.0.1:${closedPort}`])

    expect(refusedText.code).toBe(1)
    expect(refusedText.err).toContain('ECONNREFUSED')

    const plainJson = await probe(['tls', `127.0.0.1:${server.port}`, '--json'])

    expect(plainJson.code).toBe(1)
    expect(plainJson.err).toBe('')

    const plainParsed = JSON.parse(plainJson.out) as { target: string, error: string }

    expect(plainParsed.target).toBe(`127.0.0.1:${server.port}`)
    expect(plainParsed.error).toMatch(/EPROTO|SSL|WRONG_VERSION_NUMBER|ECONNRESET|closed/i)
  })

  test('exits 1 when nothing answers and 2 on bad input', async () => {
    expect((await probe(['http://127.0.0.1:1/'])).code).toBe(1)
    expect((await probe(['ftp://a.test'])).code).toBe(2)
    expect((await probe(['http'])).code).toBe(2)
  })
})

describe('probe tcp against a local TCP server', () => {
  const tcpServer = createServer((socket) => {
    socket.end()
  })
  let openPort = 0
  let closedPort = 0

  beforeAll(async () => {
    await new Promise<void>(resolve => tcpServer.listen(0, '127.0.0.1', resolve))
    openPort = (tcpServer.address() as AddressInfo).port

    const tempServer = createServer()

    await new Promise<void>(resolve => tempServer.listen(0, '127.0.0.1', resolve))
    closedPort = (tempServer.address() as AddressInfo).port
    await new Promise<void>(resolve => tempServer.close(() => resolve()))
  })

  afterAll(async () => {
    await new Promise<void>(resolve => tcpServer.close(() => resolve()))
  })

  test('connects to an open port and reports IP, port and timings in text and JSON', async () => {
    const text = await probe(['tcp', `127.0.0.1:${openPort}`])

    expect(text.code).toBe(0)
    expect(text.out).toMatch(new RegExp(`ok: connected 127\\.0\\.0\\.1:${openPort}\\s+127\\.0\\.0\\.1:${openPort}\\s+dns \\d+ms, connect \\d+ms, total \\d+ms`))

    const json = await probe(['tcp', `127.0.0.1:${openPort}`, '--json'])

    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toMatchObject({
      target: `127.0.0.1:${openPort}`,
      host: '127.0.0.1',
      port: openPort,
      connected: true,
      remoteIp: '127.0.0.1',
      remotePort: openPort,
    })
  })

  test('supports --resolve and reports closed ports with exit 1', async () => {
    const resolved = await probe(['tcp', `db.test:${openPort}`, '--resolve', 'db.test:127.0.0.1', '--json'])

    expect(resolved.code).toBe(0)
    expect(JSON.parse(resolved.out)).toMatchObject({ host: 'db.test', remoteIp: '127.0.0.1', connected: true })

    const refused = await probe(['tcp', `127.0.0.1:${closedPort}`, '-t', '2s', '--json'])

    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out)).toMatchObject({ target: `127.0.0.1:${closedPort}`, connected: false, error: expect.any(String) })

    const mixed = await probe(['tcp', `127.0.0.1:${openPort}`, `127.0.0.1:${closedPort}`, '--json'])

    expect(mixed.code).toBe(1)

    const items = JSON.parse(mixed.out) as { connected: boolean }[]

    expect(items.map(i => i.connected)).toEqual([true, false])
  })

  test('exits 2 on invalid tcp targets or options', async () => {
    expect((await probe(['tcp'])).code).toBe(2)
    expect((await probe(['tcp', 'example.com'])).code).toBe(2)
    expect((await probe(['tcp', 'example.com:0'])).code).toBe(2)
    expect((await probe(['tcp', `127.0.0.1:${openPort}`, '--resolve', 'bad'])).code).toBe(2)
  })
})

const openssl = Bun.which('openssl')

describe.skipIf(openssl === null)('probe against a local tls server', () => {
  const dir = temp('probe-')
  const key = join(dir, 'key.pem')
  const cert = join(dir, 'cert.pem')

  // A skipped describe still runs its body, so the certificate and the server wait for a hook that a skip does not run.
  let secure: ReturnType<typeof Bun.serve>

  beforeAll(() => {
    Bun.spawnSync([openssl ?? 'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '5', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdout: 'ignore', stderr: 'ignore' })
    secure = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch(request) {
        if (new URL(request.url).pathname === '/cookies') {
          const headers = new Headers({ 'strict-transport-security': 'max-age=1' })

          headers.append('set-cookie', 'weak=1; HttpOnly; SameSite=Lax')
          headers.append('set-cookie', 'strong=1; HttpOnly; Secure; SameSite=Strict')

          return new Response('ok', { headers })
        }

        return new Response('ok', { headers: { 'strict-transport-security': 'max-age=1', 'server': 'bun-test' } })
      },
    })
  })

  afterAll(async () => secure.stop(true))

  test('reads the certificate and warns that it expires soon and is not trusted', async () => {
    const { code, out } = await probe([`https://localhost:${secure.port}/`, '--insecure', '--json'])
    const report = parsed(out)

    expect(code).toBe(0)
    expect(report.status).toBe(200)
    expect(report.tls?.protocol).toBe('TLSv1.3')
    expect(report.certificate?.names).toEqual(['localhost', '127.0.0.1'])
    expect(report.certificate?.daysLeft).toBeGreaterThanOrEqual(4)
    expect(report.certificate?.daysLeft).toBeLessThanOrEqual(5)
    expect(report.headers['strict-transport-security']).toBe('max-age=1')
    expect(report.warnings.some((line: string) => line.startsWith('certificate expires in'))).toBe(true)
    expect(report.warnings.some((line: string) => line.startsWith('certificate not trusted'))).toBe(true)
  })

  test('without --insecure curl refuses the certificate and probe exits 1', async () => {
    expect((await probe([`https://localhost:${secure.port}/`])).code).toBe(1)
  })

  test('probe tls inspects TLS protocol and certificate directly without HTTP', async () => {
    const res = await probe(['tls', `localhost:${secure.port}`, '--json'])

    expect(res.code).toBe(0)

    const info = JSON.parse(res.out) as { protocol: string, certificate: { names: string[] }, warnings: string[] }

    expect(info.protocol).toBe('TLSv1.3')
    expect(info.certificate.names).toEqual(['localhost', '127.0.0.1'])
    expect(info.warnings.some(w => w.includes('expires in'))).toBe(true)

    expect((await probe(['tls', `localhost:${secure.port}`, '--fail-on-warn'])).code).toBe(1)
    expect((await probe(['tls', `localhost:${secure.port}`, '--fail-on-warn', '--json'])).code).toBe(1)
  })

  test('audits missing Secure flag on cookies served over HTTPS', async () => {
    const res = await probe([`https://localhost:${secure.port}/cookies`, '--insecure', '--json'])
    const report = parsed(res.out)

    expect(res.code).toBe(0)
    expect(report.cookies).toEqual([
      { name: 'weak', httpOnly: true, secure: false, sameSite: 'Lax', issues: ['missing Secure'] },
      { name: 'strong', httpOnly: true, secure: true, sameSite: 'Strict', issues: [] },
    ])
    expect(report.warnings).toContain('cookie "weak": missing Secure')
    expect((await probe([`https://localhost:${secure.port}/cookies`, '--insecure', '--fail-on-warn'])).code).toBe(1)
  })
})
