import type { ExitRow } from '@kaynooo/cli-kit'
import type { CorsRequest, CorsVerdict } from '../cors'
import type { Wire } from '../net'
import process from 'node:process'
import { badUsage, duration, fail, jsonOption, marked, parse, printJson, role, writeErr } from '@kaynooo/cli-kit'
import { parseTarget } from '../analyze'
import { corsVerdict, methodOf, originOf, requestedHeaders } from '../cors'
import { curlPreflight } from '../net'
import { resolvesOf, validateHeaders } from './shared'

const CORS_USAGE = `probe cors [options] <origin> <url>...: sends a browser CORS preflight and reports whether the request would be allowed, and why not`

const CORS_EXITS: ExitRow[] = [
  [0, 'preflight allowed for every target (and had no warnings with --fail-on-warn)'],
  [1, 'preflight refused, target unreachable, or warned with --fail-on-warn'],
  [2, 'a usage error'],
]

const CORS_OPTIONS = {
  'method': { type: 'string', short: 'm', description: 'Access-Control-Request-Method (POST)' },
  'cors-headers': { type: 'string', description: 'Access-Control-Request-Headers, comma separated, empty for none (content-type)' },
  'header': { type: 'string', short: 'H', multiple: true, description: 'extra `Name: value` request header, repeatable' },
  'resolve': { type: 'string', multiple: true, description: 'host:ip override, repeatable' },
  'insecure': { type: 'boolean', short: 'k', description: 'ignore untrusted TLS certificates' },
  'timeout': { type: 'string', short: 't', description: 'request timeout (20s)' },
  'fail-on-warn': { type: 'boolean', description: 'exit 1 when any target reports a warning' },
  'json': jsonOption('{target, url, status, request, allowed, reasons, warnings, headers}'),
} as const

interface CorsReport extends CorsVerdict {
  target: string
  url: string
  status: number
  request: CorsRequest
}

function printCors(report: CorsReport): void {
  const label = role('label', process.stdout)
  const { request } = report
  const asked = `from ${request.origin}, ${request.method}${request.headers.length === 0 ? '' : ` with ${request.headers.join(', ')}`}`

  console.log(`${marked(report.allowed ? 'ok' : 'problem', report.allowed ? 'allowed' : 'refused', process.stdout)} ${role('value', process.stdout)(String(report.status))} ${role('path', process.stdout)(report.url)}  ${label(asked)}`)

  for (const [name, value] of Object.entries(report.headers))
    console.log(`  ${label(name)} ${value}`)

  for (const reason of report.reasons)
    console.log(marked('problem', reason, process.stdout))

  for (const warning of report.warnings)
    console.log(marked('warn', warning, process.stdout))
}

export async function corsCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, CORS_USAGE, CORS_OPTIONS, {
    positionals: ['<origin>', '<url>...'],
    exits: CORS_EXITS,
    examples: [['probe cors https://app.example.com https://api.example.com/items --method PUT', 'check whether a browser preflight succeeds']],
  })
  const [rawOrigin, ...inputs] = positionals
  const origin = originOf(rawOrigin)

  if (origin === undefined)
    badUsage(`origin takes an origin such as https://app.example.com, not ${rawOrigin}`)

  const headers = values.header ?? []

  validateHeaders(headers)

  const failOnWarn = values['fail-on-warn'] === true
  const timeoutMs = values.timeout === undefined ? undefined : duration(values.timeout, 'timeout', 0, 's')
  const wire: Wire = { headers, resolve: resolvesOf(values.resolve ?? []), ...(timeoutMs === undefined ? {} : { timeoutS: timeoutMs / 1000 }) }
  const targets = inputs.map((input) => {
    const target = parseTarget(input)

    if (target === undefined)
      badUsage(`not a URL or domain: ${input}`)

    return { input, target }
  })
  const request: CorsRequest = { origin, method: methodOf(values.method ?? 'POST'), headers: requestedHeaders(values['cors-headers'] ?? 'content-type') }
  const reports = await Promise.all(targets.map(async ({ input, target }): Promise<CorsReport | { target: string, error: string }> => {
    const { hop, errormsg } = await curlPreflight(target.url.href, request, { ...wire, insecure: values.insecure === true })

    if (hop === undefined)
      return { target: input, error: `could not reach ${target.url.host}: ${errormsg ?? 'no response'}` }

    return { target: input, url: hop.url, status: hop.status, request, ...corsVerdict(hop.status, hop.headers, request) }
  }))
  const [only] = reports
  const hasFailure = reports.some(report => 'error' in report || !report.allowed || (failOnWarn && report.warnings.length > 0))

  if (values.json === true) {
    printJson(reports.length === 1 ? only : reports)

    return hasFailure ? 1 : 0
  }

  if (reports.length === 1 && only !== undefined && 'error' in only)
    fail(only.error, 1)

  for (const report of reports) {
    if ('error' in report)
      writeErr(marked('problem', report.error, process.stderr))
    else
      printCors(report)
  }

  return hasFailure ? 1 : 0
}
