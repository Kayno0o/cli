import type { ExitRow } from '@kaynooo/cli-kit'
import type { CertInfo, CookieAudit, Headers, Hop, HttpRedirect, Offers, SecurityAudit, Target, Timings } from '../analyze'
import type { Addresses, TlsResult, Wire } from '../net'
import process from 'node:process'
import { badUsage, duration, fail, jsonOption, marked, paint, parse, printJson, role, table, writeErr } from '@kaynooo/cli-kit'
import { auditCookies, cdnHint, daysLeftLabel, httpRedirectOf, isRedirect, MAX_HOPS, nextUrl, offersOf, parseTarget, securityAudit, versionLabel, wantsHttpCheck, warningsOf, worthKnowing } from '../analyze'
import { addressesOf, curlHasHttp3, curlHop, portOf, tlsInfo } from '../net'
import { LABEL_WIDTH, ms, resolvesOf, validateHeaders } from './shared'

const HTTP_USAGE = `probe [http] [options] <url|domain>...: reports each site's HTTP version, redirect chain, timings, addresses, TLS, certificate, headers, security headers, cookies and warnings

A single target prints the full summary by default (--compact forces one line); multiple targets print one line each (--verbose forces full summaries).
A bare domain is tried over https first, then http, following up to ${MAX_HOPS} redirects.`

const HTTP_EXITS: ExitRow[] = [
  [0, 'every site answered (and had no warnings with --fail-on-warn)'],
  [1, 'a site could not be reached, redirects where nothing answers, or warned with --fail-on-warn'],
  [2, 'a usage error'],
]

const HTTP_OPTIONS = {
  'insecure': { type: 'boolean', short: 'k', description: 'let curl go on with a certificate it does not trust' },
  'header': { type: 'string', short: 'H', multiple: true, description: 'a `Name: value` header sent with every request, repeatable' },
  'resolve': { type: 'string', multiple: true, description: 'host:ip, reach the host at that address instead of the DNS answer, repeatable' },
  'timeout': { type: 'string', short: 't', description: 'longest one request may take (20s): 5s, 1m, a bare number in seconds' },
  'verbose': { type: 'boolean', description: 'print the full table for every target (default for a single target)' },
  'compact': { type: 'boolean', description: 'print one line per target (default for multiple targets)' },
  'all-headers': { type: 'boolean', description: 'include all response headers, not just the notable ones' },
  'fail-on-warn': { type: 'boolean', description: 'exit 1 when any target reports a warning' },
  'json': jsonOption('one object per target {target, url, version, status, chain, timings, addresses, tls, certificate, headers, securityHeaders, cookies, cdn, offers, httpRedirect, failedHop, warnings}, or an array for several'),
} as const

interface Report {
  target: string
  url: string
  version: string
  status: number
  chain: { url: string, status: number, version: string, location?: string, ms: number }[]
  timings: Timings
  addresses: Addresses
  tls: { protocol: string, cipher: string, alpn?: string } | null
  certificate: CertInfo | null
  headers: Headers
  securityHeaders: SecurityAudit
  cookies: CookieAudit[]
  cdn: string | null
  offers: Offers
  httpRedirect: HttpRedirect | null
  failedHop: { url: string, error: string } | null
  warnings: string[]
}

interface Followed {
  chain: Hop[]
  failed?: { url: string, error: string }
  tooMany: boolean
}

interface Settings {
  insecure: boolean
  wire: Wire
  allHeaders: boolean
}

async function follow(start: string, { insecure, wire }: Pick<Settings, 'insecure' | 'wire'>, http3: boolean): Promise<Followed> {
  const chain: Hop[] = []
  let url = start

  while (chain.length <= MAX_HOPS) {
    const { hop, errormsg } = await curlHop(url, { ...wire, http3: http3 && url.startsWith('https:'), insecure, get: false })

    if (hop === undefined)
      return { chain, failed: { url, error: errormsg ?? 'no response' }, tooMany: false }

    chain.push(hop)

    const next = hop.location === undefined ? undefined : nextUrl(hop.url, hop.location)

    if (!isRedirect(hop.status) || next === undefined)
      return { chain, tooMany: false }

    url = next
  }

  return { chain, tooMany: true }
}

async function twinOf(url: URL, { insecure, wire }: Pick<Settings, 'insecure' | 'wire'>): Promise<Hop | undefined> {
  const plain = new URL(url.href)

  plain.protocol = 'http:'

  return (await curlHop(plain.href, { ...wire, http3: false, insecure, get: false })).hop
}

async function probeOne(target: Target, input: string, settings: Settings): Promise<Report | { target: string, error: string }> {
  const { wire } = settings
  const http3 = await curlHasHttp3()
  let followed = await follow(target.url.href, settings, http3)
  let httpsError: string | undefined

  if (followed.chain.length === 0 && target.bare) {
    const plain = new URL(target.url.href)

    plain.protocol = 'http:'

    const second = await follow(plain.href, settings, http3)

    if (second.chain.length > 0) {
      httpsError = followed.failed?.error
      followed = second
    }
  }

  const final = followed.chain.at(-1)

  if (final === undefined)
    return { target: input, error: `could not reach ${target.url.host}: ${followed.failed?.error ?? 'no response'}` }

  const finalUrl = new URL(final.url)
  const secure = finalUrl.protocol === 'https:'
  const [addresses, tlsResult, twin] = await Promise.all([
    addressesOf(target.url.hostname, wire.resolve),
    secure ? tlsInfo(finalUrl.hostname, portOf(finalUrl), { address: wire.resolve?.get(finalUrl.hostname), ...(wire.timeoutS === undefined ? {} : { timeoutS: wire.timeoutS }) }) : Promise.resolve(undefined as TlsResult | undefined),
    wantsHttpCheck(target) && secure ? twinOf(target.url, settings) : Promise.resolve(undefined),
  ])
  const tls = tlsResult !== undefined && !('error' in tlsResult) ? tlsResult : undefined
  const httpRedirect = httpRedirectOf(twin)
  const offers = offersOf({ alpn: tls?.alpn, version: final.version, altSvc: final.headers['alt-svc'] })
  const cookies = auditCookies(final.setCookies ?? [], secure)
  const warnings = warningsOf({ cert: tls?.cert, authorizationError: tls?.authorizationError, httpRedirect, cookies, tooManyRedirects: followed.tooMany })

  if (followed.failed !== undefined)
    warnings.unshift(`the redirect to ${followed.failed.url} got no answer: ${followed.failed.error}`)

  if (!secure)
    warnings.push(httpsError === undefined ? 'the site is not served over https' : `the site is not served over https: ${httpsError}`)

  return {
    target: input,
    url: final.url,
    version: final.version,
    status: final.status,
    chain: followed.chain.map(hop => ({ url: hop.url, status: hop.status, version: hop.version, ...(hop.location === undefined ? {} : { location: hop.location }), ms: hop.timings.total })),
    timings: final.timings,
    addresses,
    tls: tls === undefined ? null : { protocol: tls.protocol, cipher: tls.cipher, ...(tls.alpn === undefined ? {} : { alpn: tls.alpn }) },
    certificate: tls?.cert ?? null,
    headers: settings.allHeaders ? final.headers : worthKnowing(final.headers),
    securityHeaders: securityAudit(final.headers, secure),
    cookies,
    cdn: cdnHint(final.headers) ?? null,
    offers,
    httpRedirect: httpRedirect ?? null,
    failedHop: followed.failed ?? null,
    warnings,
  }
}

const unreached = (report: Report | { error: string }) => 'error' in report || report.failedHop !== null

function compact(report: Report): string {
  const { dim } = paint(process.stdout)
  const redirects = report.chain.length - 1
  const parts = [`${role('accent', process.stdout)(versionLabel(report.version))} ${role('value', process.stdout)(String(report.status))} ${role('path', process.stdout)(report.url)}`, ms(report.timings.total)]
  const address = report.addresses.a[0] ?? report.addresses.aaaa[0]

  if (redirects > 0)
    parts.push(`${redirects} ${redirects === 1 ? 'redirect' : 'redirects'}`)

  if (report.certificate !== null)
    parts.push(`cert ${daysLeftLabel(report.certificate.daysLeft)}`)

  if (address !== undefined)
    parts.push(address)

  const line = parts.join(dim('  '))

  return report.warnings.length === 0 ? line : `${line}  ${marked('warn', report.warnings.join('; '), process.stdout)}`
}

function print(report: Report): void {
  const label = role('label', process.stdout)
  const value = role('value', process.stdout)
  const accent = role('accent', process.stdout)
  const row = (name: string, text: string): void => console.log(`${label(name.padEnd(LABEL_WIDTH))} ${text}`)

  console.log(`${accent(versionLabel(report.version))} ${value(String(report.status))} ${role('path', process.stdout)(report.url)}`)
  console.log('')

  if (report.chain.length > 1) {
    console.log(table(report.chain.map(hop => [String(hop.status), versionLabel(hop.version), ms(hop.ms), hop.url]), { align: ['right', 'left', 'right', 'left'] }))
    console.log('')
  }

  const { timings } = report

  row('timings', `dns ${ms(timings.dns)}, connect ${ms(timings.connect)}, tls ${ms(timings.tls)}, first byte ${ms(timings.firstByte)}, total ${ms(timings.total)}`)
  row('addresses', [...report.addresses.a, ...report.addresses.aaaa].join(', ') || 'none found')

  if (report.tls !== null)
    row('tls', `${report.tls.protocol} ${report.tls.cipher}`)

  const cert = report.certificate

  if (cert !== null) {
    row('issuer', cert.issuer)
    row('expires', `${cert.validTo.slice(0, 10)} (${daysLeftLabel(cert.daysLeft)})`)
    row('names', cert.names.join(', '))
  }

  row('offers', `h2 ${report.offers.h2 ? 'yes' : 'no'}, h3 ${report.offers.h3 ? 'yes' : 'no'}${report.offers.altSvc.length === 0 ? '' : ` (alt-svc ${report.offers.altSvc.join(' ')})`}`)

  for (const [name, text] of Object.entries(report.headers))
    row(name === 'strict-transport-security' ? 'hsts' : name, text)

  if (report.securityHeaders.missing.length > 0)
    row('security', `missing ${report.securityHeaders.missing.join(', ')}`)
  else
    row('security', 'all key headers present')

  if (report.cookies.length > 0)
    row('cookies', report.cookies.map(cookie => cookie.issues.length === 0 ? `${cookie.name} (ok)` : `${cookie.name} (${cookie.issues.join(', ')})`).join('; '))

  if (report.cdn !== null)
    row('cdn', report.cdn)

  if (report.httpRedirect !== null)
    row('http://', report.httpRedirect.toHttps ? `redirects to https (${report.httpRedirect.status})` : `answers ${report.httpRedirect.status}`)

  for (const warning of report.warnings)
    console.log(marked('warn', warning, process.stdout))
}

export async function httpCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, HTTP_USAGE, HTTP_OPTIONS, {
    positionals: ['<url|domain>...'],
    exits: HTTP_EXITS,
    examples: ['probe example.com', ['probe a.test b.test', 'one line each'], ['probe https://example.com --all-headers', 'include every response header'], ['probe example.com --fail-on-warn', 'exit 1 on any warning']],
  })

  if (values.verbose === true && values.compact === true)
    badUsage('pass either --verbose or --compact, not both')

  const headers = values.header ?? []

  validateHeaders(headers)

  const failOnWarn = values['fail-on-warn'] === true
  const timeoutMs = values.timeout === undefined ? undefined : duration(values.timeout, 'timeout', 0, 's')
  const wire: Wire = { headers, resolve: resolvesOf(values.resolve ?? []), ...(timeoutMs === undefined ? {} : { timeoutS: timeoutMs / 1000 }) }
  const targets = positionals.map((input) => {
    const target = parseTarget(input)

    if (target === undefined)
      badUsage(`not a URL or domain: ${input}`)

    return { input, target }
  })
  const reports = await Promise.all(targets.map(async ({ input, target }) => probeOne(target, input, { insecure: values.insecure === true, wire, allHeaders: values['all-headers'] === true })))
  const [only] = reports
  const hasFailure = reports.some(report => unreached(report) || (failOnWarn && !('error' in report) && report.warnings.length > 0))

  if (values.json === true) {
    printJson(reports.length === 1 ? only : reports)

    return hasFailure ? 1 : 0
  }

  if (reports.length === 1 && only !== undefined && 'error' in only)
    fail(only.error, 1)

  const detailed = values.verbose === true || (values.compact !== true && reports.length === 1)
  let first = true

  for (const report of reports) {
    if ('error' in report) {
      writeErr(marked('problem', report.error, process.stderr))
    }
    else if (detailed) {
      if (!first)
        console.log('')

      if (reports.length > 1)
        console.log(role('label', process.stdout)(report.target))

      print(report)
    }
    else {
      console.log(compact(report))
    }

    first = false
  }

  return hasFailure ? 1 : 0
}
