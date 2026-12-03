import type { ExitRow } from '@kaynooo/cli-kit'
import { badUsage, duration, jsonOption, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { runHttpBench } from '../http'
import { renderHttpReport } from '../render'
import { parseHeaders, parsePercent, saveJsonReport } from './shared'

const HTTP_USAGE = 'bench http [options] <url>: run a concurrent HTTP load benchmark and report throughput, status codes and latency percentiles'

const HTTP_EXITS: ExitRow[] = [
  [0, 'benchmark completed within error limits'],
  [1, 'all requests failed or error rate exceeded --max-error-rate'],
  [2, 'a usage error'],
]

const HTTP_OPTIONS = {
  'concurrency': { type: 'string', short: 'c', description: 'number of concurrent workers (default 10)' },
  'requests': { type: 'string', short: 'n', conflicts: ['duration'], description: 'total number of requests to send (default 100)' },
  'duration': { type: 'string', short: 'd', conflicts: ['requests'], description: 'run for a duration instead of a fixed request count (e.g. 5s, 500ms)' },
  'method': { type: 'string', short: 'm', description: 'HTTP method (default GET)' },
  'header': { type: 'string', short: 'H', multiple: true, description: 'request header "Name: Value", repeatable' },
  'body': { type: 'string', aliases: ['data'], description: 'request body text (alias --data)' },
  'timeout': { type: 'string', short: 't', description: 'per-request timeout (default 10s)' },
  'max-error-rate': { type: 'string', description: 'exit 1 if failed request percentage exceeds this threshold (e.g. 5)' },
  'save': { type: 'string', description: 'write JSON results to a file for later bench diff' },
  'json': jsonOption('{kind, timestamp, url, method, concurrency, durationMs, total, succeeded, failed, networkErrors, errorRate, requestsPerSec, bytesRead, statusCodes, errors, latency}'),
} as const

export async function httpCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, HTTP_USAGE, HTTP_OPTIONS, {
    positionals: ['<url>'],
    exits: HTTP_EXITS,
    examples: [
      ['bench http -c 20 -n 200 http://localhost:3000/health', '200 requests across 20 concurrent workers'],
      ['bench http -c 10 -d 5s -H "Accept: application/json" https://api.example.com/items', '5-second sustained load test'],
      ['bench http -m POST --body \'{"ok":true}\' -H "Content-Type: application/json" http://localhost:3000/events', 'POST with JSON body'],
    ],
  })

  const [rawUrl] = positionals
  let parsedUrl: URL

  try {
    parsedUrl = new URL(rawUrl)
  }
  catch {
    badUsage(`invalid URL: ${rawUrl}`)
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
    badUsage(`URL must use http:// or https://, not ${parsedUrl.protocol}`)

  const concurrency = wholeNumber(values.concurrency, 'concurrency', 10, 1)
  const durationMs = values.duration === undefined ? undefined : duration(values.duration, 'duration', 0, 's')
  const requests = durationMs === undefined ? wholeNumber(values.requests, 'requests', 100, 1) : undefined
  const timeoutMs = values.timeout === undefined ? 10_000 : duration(values.timeout, 'timeout', 10_000, 's')
  const method = (values.method ?? 'GET').toUpperCase()
  const headers = parseHeaders(values.header ?? [])
  const maxErrorRate = parsePercent(values['max-error-rate'], 'max-error-rate')

  const report = await runHttpBench({
    url: parsedUrl.toString(),
    method,
    headers,
    ...(values.body === undefined ? {} : { body: values.body }),
    concurrency,
    ...(requests === undefined ? {} : { requests }),
    ...(durationMs === undefined ? {} : { durationMs }),
    timeoutMs,
  })

  if (values.save !== undefined)
    saveJsonReport(values.save, report)

  if (values.json === true)
    printJson(report)
  else
    renderHttpReport(report)

  const allFailed = report.total === 0 || report.failed === report.total
  const overThreshold = maxErrorRate !== undefined && report.errorRate > maxErrorRate

  return allFailed || overThreshold ? 1 : 0
}
