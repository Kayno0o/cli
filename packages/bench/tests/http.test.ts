import type { HttpReport } from '../src/schema'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { httpCmd } from '../src/commands/http'

const tempDir = tempDirs()

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''
let flakyCounter = 0

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)

      if (url.pathname === '/ok')
        return new Response('hello world', { status: 200 })

      if (url.pathname === '/flaky') {
        flakyCounter++

        return flakyCounter % 4 === 0
          ? new Response('server error', { status: 500 })
          : new Response('ok', { status: 200 })
      }

      if (url.pathname === '/fail')
        return new Response('broken', { status: 500 })

      if (url.pathname === '/echo') {
        const text = await req.text()
        const header = req.headers.get('x-custom') ?? ''

        return Response.json({ method: req.method, header, body: text })
      }

      return new Response('not found', { status: 404 })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  void server.stop(true)
})

async function expectExitCode(fn: () => Promise<number>, code: number): Promise<void> {
  try {
    await fn()

    throw new Error(`expected exit code ${code}, but resolved`)
  }
  catch (error) {
    expect(error).toMatchObject({ code })
  }
}

describe('bench http', () => {
  test('benchmarks an HTTP endpoint with concurrency and prints JSON report', async () => {
    const { result, out } = await capture(async () => httpCmd(['-c', '4', '-n', '12', '--json', `${baseUrl}/ok`]))

    expect(result).toBe(0)

    const report = JSON.parse(out) as HttpReport

    expect(report.kind).toBe('http')
    expect(report.total).toBe(12)
    expect(report.succeeded).toBe(12)
    expect(report.failed).toBe(0)
    expect(report.networkErrors).toBe(0)
    expect(report.errorRate).toBe(0)
    expect(report.statusCodes['200']).toBe(12)
    expect(report.bytesRead).toBe(12 * 'hello world'.length)
    expect(report.requestsPerSec).toBeGreaterThan(0)
    expect(report.latency.runs).toBe(12)
    expect(report.latency.p99).toBeGreaterThanOrEqual(report.latency.median)
  })

  test('renders human output with status codes and latency distribution bars', async () => {
    const { result, out } = await capture(async () => httpCmd(['-c', '2', '-n', '6', `${baseUrl}/ok`]))

    expect(result).toBe(0)
    expect(out).toContain('200: 6')
    expect(out).toContain('req/s')
    expect(out).toContain('Distribution')
  })

  test('supports -d duration mode, custom method, headers, --body and --save', async () => {
    const dir = tempDir('bench-http-')
    const saveFile = join(dir, 'http.json')
    const { result, out } = await capture(async () => httpCmd([
      '-c',
      '2',
      '-d',
      '60ms',
      '-m',
      'POST',
      '-H',
      'X-Custom: bench-test',
      '--body',
      'payload-123',
      '--save',
      saveFile,
      '--json',
      `${baseUrl}/echo`,
    ]))

    expect(result).toBe(0)
    expect(existsSync(saveFile)).toBe(true)

    const report = JSON.parse(out) as HttpReport

    expect(report.method).toBe('POST')
    expect(report.total).toBeGreaterThan(0)
    expect(report.statusCodes['200']).toBe(report.total)
    expect((JSON.parse(readFileSync(saveFile, 'utf8')) as HttpReport).kind).toBe('http')
  })

  test('reports status breakdown and enforces --max-error-rate', async () => {
    flakyCounter = 0

    const over = await capture(async () => httpCmd([
      '-c',
      '1',
      '-n',
      '8',
      '--max-error-rate',
      '10',
      '--json',
      `${baseUrl}/flaky`,
    ]))

    expect(over.result).toBe(1)

    const report = JSON.parse(over.out) as HttpReport

    expect(report.statusCodes['200']).toBe(6)
    expect(report.statusCodes['500']).toBe(2)
    expect(report.errorRate).toBeCloseTo(25, 4)

    flakyCounter = 0

    const under = await capture(async () => httpCmd([
      '-c',
      '1',
      '-n',
      '8',
      '--max-error-rate',
      '30',
      '--json',
      `${baseUrl}/flaky`,
    ]))

    expect(under.result).toBe(0)
  })

  test('measures latency over successful responses only', async () => {
    flakyCounter = 0

    const { out } = await capture(async () => httpCmd(['-c', '1', '-n', '8', '--json', `${baseUrl}/flaky`]))
    const report = JSON.parse(out) as HttpReport

    expect(report.total).toBe(8)
    expect(report.failed).toBe(2)
    expect(report.latency.runs).toBe(6)
  })

  test('has no latency to report when nothing succeeded', async () => {
    const { out } = await capture(async () => httpCmd(['-c', '1', '-n', '3', '--json', `${baseUrl}/fail`]))

    expect((JSON.parse(out) as HttpReport).latency.runs).toBe(0)
  })

  test('shows a short run in milliseconds, not as 0.0s', async () => {
    const { out } = await capture(async () => httpCmd(['-c', '2', '-n', '6', `${baseUrl}/ok`]))
    const duration = out.split('\n').find(line => line.includes('Duration'))!

    expect(duration).toMatch(/\d (µs|ms)$/)
    expect(duration).not.toContain('0.0s')
  })

  test('exits 1 when all requests fail (500 or unreachable)', async () => {
    const all500 = await capture(async () => httpCmd(['-c', '2', '-n', '4', '--json', `${baseUrl}/fail`]))

    expect(all500.result).toBe(1)

    const report = JSON.parse(all500.out) as HttpReport

    expect(report.failed).toBe(4)
    expect(report.succeeded).toBe(0)
  })

  test('exits 2 on invalid URL, invalid header, or conflicting -n and -d', async () => {
    await expectExitCode(async () => httpCmd(['not-a-url']), 2)
    await expectExitCode(async () => httpCmd(['ftp://example.com']), 2)
    await expectExitCode(async () => httpCmd(['-H', 'BadHeader', `${baseUrl}/ok`]), 2)
    await expectExitCode(async () => httpCmd(['-n', '5', '-d', '1s', `${baseUrl}/ok`]), 2)
  })
})
