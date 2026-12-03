import type { PerfEntry } from '../src/perf'
import type { InPagePerf } from '../src/types'
import { Buffer } from 'node:buffer'
import { deflateSync } from 'node:zlib'
import { afterAll, describe, expect, test } from 'bun:test'
import { buildPerfEntry, perfLines } from '../src/perf'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const FIXTURES = new URL('fixtures/', import.meta.url).pathname
const PLAIN = { isTTY: false }

async function page(args: string[]): Promise<{ code: number, out: string, err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: FIXTURES, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

function solidPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n

    for (let k = 0; k < 8; k++)
      c = (c & 1) !== 0 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1

    return c >>> 0
  })
  const crc32 = (buf: Buffer): number => {
    let c = 0xFFFFFFFF

    for (const byte of buf)
      c = crcTable[(c ^ byte) & 0xFF]! ^ (c >>> 8)

    return (c ^ 0xFFFFFFFF) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8)

    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 4, 'ascii')
    const tail = Buffer.alloc(4)

    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)

    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)

  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const raw = Buffer.alloc(height * (1 + width))

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('buildPerfEntry & perfLines', () => {
  test('merges network transfer sizes, in-page resources, top 5 largest assets and deduplicated render-blocking entries', () => {
    const inPagePerf: InPagePerf = {
      ttfb: 18,
      domContentLoaded: 64,
      load: 145,
      lcp: 112,
      lcpElement: 'h1.hero',
      cls: 0.025,
      docTransferSize: 4096,
      docEncodedSize: 3800,
      docDecodedSize: 9000,
      resources: [
        { url: 'http://example.test/app.css', initiatorType: 'link', transferSize: 8192, encodedBodySize: 8000, decodedBodySize: 20000, renderBlocking: true },
        { url: 'http://example.test/app.js', initiatorType: 'script', transferSize: 51200, encodedBodySize: 50000, decodedBodySize: 120000, renderBlocking: false },
        { url: 'http://example.test/vendor.js', initiatorType: 'script', transferSize: 20480, encodedBodySize: 20000, decodedBodySize: 40000, renderBlocking: true },
        { url: 'http://example.test/hero.png', initiatorType: 'img', transferSize: 102400, encodedBodySize: 102000, decodedBodySize: 102000, renderBlocking: false },
        { url: 'http://example.test/icon.svg', initiatorType: 'img', transferSize: 1024, encodedBodySize: 1000, decodedBodySize: 1000, renderBlocking: false },
        { url: 'http://example.test/font.woff2', initiatorType: 'css', transferSize: 30720, encodedBodySize: 30000, decodedBodySize: 30000, renderBlocking: false },
        { url: 'data:image/svg+xml,<svg/>', initiatorType: 'img', transferSize: 0, encodedBodySize: 0, decodedBodySize: 0, renderBlocking: false },
      ],
      domBlocking: [
        { url: 'http://example.test/app.css', type: 'stylesheet' },
        { url: 'http://example.test/vendor.js', type: 'script' },
      ],
    }

    const entry = buildPerfEntry('http://example.test/', 1440, 'http://example.test/', inPagePerf, [
      { url: 'http://example.test/', type: 'document', bytes: 4096 },
      { url: 'http://example.test/app.css', type: 'stylesheet', bytes: 8192 },
      { url: 'http://example.test/app.js', type: 'script', bytes: 51200 },
      { url: 'http://example.test/vendor.js', type: 'script', bytes: 0 }, // falls back to in-page transferSize
      { url: 'http://example.test/hero.png', type: 'image', bytes: 102400 },
      { url: 'http://example.test/icon.svg', type: 'image', bytes: 1024 },
      { url: 'http://example.test/font.woff2', type: 'font', bytes: 30720 },
    ])

    expect(entry.requests).toBe(7)
    expect(entry.totalBytes).toBe(4096 + 8192 + 51200 + 20480 + 102400 + 1024 + 30720)
    expect(entry.totalKb).toBe(213)
    expect(entry.lcp).toBe(112)
    expect(entry.lcpElement).toBe('h1.hero')
    expect(entry.cls).toBe(0.025)
    expect(entry.byType).toEqual({
      image: { count: 2, bytes: 103424 },
      script: { count: 2, bytes: 71680 },
      font: { count: 1, bytes: 30720 },
      stylesheet: { count: 1, bytes: 8192 },
      document: { count: 1, bytes: 4096 },
    })
    expect(entry.largest).toHaveLength(5)
    expect(entry.largest.map(a => a.url)).toEqual([
      'http://example.test/hero.png',
      'http://example.test/app.js',
      'http://example.test/font.woff2',
      'http://example.test/vendor.js',
      'http://example.test/app.css',
    ])
    expect(entry.renderBlocking).toEqual([
      { url: 'http://example.test/vendor.js', type: 'script', bytes: 20480 },
      { url: 'http://example.test/app.css', type: 'stylesheet', bytes: 8192 },
    ])

    const lines = perfLines([entry], PLAIN)

    expect(lines[0]).toBe('http://example.test/ 1440px perf')
    expect(lines[1]).toBe('  timing: TTFB 18ms · DCL 64ms · Load 145ms · LCP 112ms (h1.hero) · CLS 0.025')
    expect(lines[2]).toBe('  weight: 213.0 KB across 7 requests (image 101.0 KB, script 70.0 KB, font 30.0 KB, stylesheet 8.0 KB, document 4.0 KB)')
    expect(lines[3]).toBe('  largest:')
    expect(lines[4]).toContain('100.0 KB')
    expect(lines[4]).toContain('http://example.test/hero.png')
    expect(lines.at(-3)).toBe('  render-blocking (2):')
    expect(lines.at(-2)).toContain('script')
    expect(lines.at(-2)).toContain('http://example.test/vendor.js (20.0 KB)')
    expect(lines.at(-1)).toContain('stylesheet')
    expect(lines.at(-1)).toContain('http://example.test/app.css (8.0 KB)')
  })

  test('formats null metrics and zero render-blocking resources cleanly', () => {
    const entry: PerfEntry = {
      target: 'clean.html',
      width: 400,
      ttfb: null,
      domContentLoaded: 10,
      load: 20,
      lcp: null,
      cls: 0,
      requests: 1,
      totalBytes: 512,
      totalKb: 0.5,
      byType: { document: { count: 1, bytes: 512 } },
      largest: [{ url: 'file:///clean.html', type: 'document', bytes: 512 }],
      renderBlocking: [],
    }

    expect(perfLines([entry], PLAIN)).toEqual([
      'clean.html 400px perf',
      '  timing: TTFB - · DCL 10ms · Load 20ms · LCP - · CLS 0.000',
      '  weight: 0.5 KB across 1 request (document 0.5 KB)',
      '  largest:',
      '       0.5 KB  document    file:///clean.html',
      '  render-blocking: none',
    ])
  })
})

describe('page check --perf integration', () => {
  const pngBytes = solidPng(400, 200)
  const bigScript = `window.__big = ${JSON.stringify('x'.repeat(24_000))};`
  const blockingScript = `window.__blocking = ${JSON.stringify('b'.repeat(8_000))};`
  const css = `body { font-family: monospace; margin: 16px; color: #111; background: #fff; } /* ${'c'.repeat(4_000)} */`
  const printCss = `@media print { body { color: #000; } }`

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const { pathname } = new URL(request.url)

      if (pathname === '/app.css')
        return new Response(css, { headers: { 'content-type': 'text/css; charset=utf-8' } })

      if (pathname === '/print.css')
        return new Response(printCss, { headers: { 'content-type': 'text/css; charset=utf-8' } })

      if (pathname === '/blocking.js')
        return new Response(blockingScript, { headers: { 'content-type': 'application/javascript; charset=utf-8' } })

      if (pathname === '/deferred.js')
        return new Response(bigScript, { headers: { 'content-type': 'application/javascript; charset=utf-8' } })

      if (pathname === '/hero.png')
        return new Response(pngBytes, { headers: { 'content-type': 'image/png' } })

      return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Perf Test</title>
  <link rel="stylesheet" href="/app.css">
  <link rel="stylesheet" media="print" href="/print.css">
  <script src="/blocking.js"></script>
  <script defer src="/deferred.js"></script>
</head>
<body>
  <h1 class="hero">Performance Page</h1>
  <img src="/hero.png" alt="Hero" width="400" height="200">
</body>
</html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    },
  })

  afterAll(async () => {
    await server.stop(true)
  })

  test('collects navigation timing, LCP, CLS, asset weights, largest assets and render-blocking resources in --json', async () => {
    const { code, out } = await page(['check', server.url.href, '-w', '1280', '--perf', '--no-shots', '--json'])
    const report = JSON.parse(out) as { shots: unknown[], findings: unknown[], failed: unknown[], perf?: PerfEntry[] }

    expect(code).toBe(0)
    expect(report.failed).toEqual([])
    expect(report.perf).toHaveLength(1)

    const [perf] = report.perf!

    expect(perf!.target).toBe(server.url.href)
    expect(perf!.width).toBe(1280)
    expect(perf!.ttfb).toBeGreaterThanOrEqual(0)
    expect(perf!.domContentLoaded).toBeGreaterThanOrEqual(0)
    expect(perf!.load).toBeGreaterThanOrEqual(0)
    expect(perf!.lcp).not.toBeNull()
    expect(perf!.lcp!).toBeGreaterThanOrEqual(0)
    expect(perf!.cls).toBe(0)
    expect(perf!.requests).toBeGreaterThanOrEqual(5)
    expect(perf!.totalBytes).toBeGreaterThan(36_000)
    expect(perf!.totalKb).toBeGreaterThan(35)
    expect(perf!.byType.document).toBeDefined()
    expect(perf!.byType.script).toBeDefined()
    expect(perf!.byType.stylesheet).toBeDefined()
    expect(perf!.byType.image).toBeDefined()
    expect(perf!.largest.length).toBeGreaterThan(0)
    expect(perf!.largest.length).toBeLessThanOrEqual(5)
    expect(perf!.largest[0]!.url).toContain('/deferred.js')
    expect(perf!.largest[0]!.bytes).toBeGreaterThan(24_000)

    const blockingUrls = perf!.renderBlocking.map(item => `${item.type}:${new URL(item.url).pathname}`)

    expect(blockingUrls).toContain('stylesheet:/app.css')
    expect(blockingUrls).toContain('script:/blocking.js')
    expect(blockingUrls).not.toContain('script:/deferred.js')
    expect(blockingUrls).not.toContain('stylesheet:/print.css')
  }, 60_000)

  test('prints a compact performance summary section in human output and omits perf in --json without --perf', async () => {
    const human = await page(['check', server.url.href, '-w', '1280', '--perf', '--no-shots'])

    expect(human.code).toBe(0)
    expect(human.out).toContain(`${server.url.href} 1280px perf`)
    expect(human.out).toContain('timing: TTFB ')
    expect(human.out).toContain('LCP ')
    expect(human.out).toContain('CLS 0.000')
    expect(human.out).toContain('weight: ')
    expect(human.out).toContain('largest:')
    expect(human.out).toContain('/deferred.js')
    expect(human.out).toContain('render-blocking (2):')
    expect(human.out).toContain('/app.css')
    expect(human.out).toContain('/blocking.js')

    const withoutPerf = await page(['check', server.url.href, '-w', '1280', '--no-shots', '--json'])
    const plainReport = JSON.parse(withoutPerf.out) as Record<string, unknown>

    expect(withoutPerf.code).toBe(0)
    expect('perf' in plainReport).toBe(false)
  }, 60_000)

  test('captures non-zero CLS on layout-shift.html', async () => {
    const { code, out } = await page(['check', 'layout-shift.html', '-w', '400', '--perf', '--no-shots', '--json'])
    const report = JSON.parse(out) as { perf?: PerfEntry[] }

    expect(code).toBe(1)
    expect(report.perf).toHaveLength(1)
    expect(report.perf![0]!.cls).toBeGreaterThan(0.1)
  }, 60_000)
})
