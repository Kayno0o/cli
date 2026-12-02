import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, duration, fail, jsonOption, marked, parse, printJson, role, writeErr } from '@kaynooo/cli-kit'
import { daysLeftLabel, parseTarget, warningsOf } from '../analyze'
import { portOf, tlsInfo } from '../net'
import { LABEL_WIDTH, resolvesOf } from './shared'

const TLS_USAGE = `probe tls [options] <host[:port]|url>...: inspects TLS protocol, cipher, ALPN and certificate directly without sending an HTTP request`

const TLS_EXITS: ExitRow[] = [
  [0, 'TLS handshake succeeded (and had no warnings with --fail-on-warn)'],
  [1, 'could not complete TLS handshake or warned with --fail-on-warn'],
  [2, 'a usage error'],
]

const TLS_OPTIONS = {
  'resolve': { type: 'string', multiple: true, description: 'host:ip override, repeatable' },
  'timeout': { type: 'string', short: 't', description: 'handshake timeout (10s)' },
  'fail-on-warn': { type: 'boolean', description: 'exit 1 when any target reports a warning' },
  'json': jsonOption('{target, host, port, protocol, cipher, alpn, certificate, authorizationError, warnings}'),
} as const

export async function tlsCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, TLS_USAGE, TLS_OPTIONS, {
    positionals: ['<host[:port]|url>...'],
    exits: TLS_EXITS,
    examples: ['probe tls example.com', 'probe tls localhost:8443 --json', ['probe tls example.com --fail-on-warn', 'exit 1 if cert is expiring or untrusted']],
  })
  const failOnWarn = values['fail-on-warn'] === true
  const timeoutMs = values.timeout === undefined ? undefined : duration(values.timeout, 'timeout', 0, 's')
  const resolveMap = resolvesOf(values.resolve ?? [])
  const targets = positionals.map((input) => {
    const target = parseTarget(input)

    if (target === undefined)
      badUsage(`not a URL or host: ${input}`)

    return { input, host: target.url.hostname, port: portOf(target.url) }
  })

  const results = await Promise.all(targets.map(async ({ input, host, port }) => {
    const info = await tlsInfo(host, port, { address: resolveMap.get(host.toLowerCase()), ...(timeoutMs === undefined ? {} : { timeoutS: timeoutMs / 1000 }) })

    if ('error' in info)
      return { target: input, error: `TLS handshake failed for ${host}:${port}: ${info.error}` }

    const warnings = warningsOf({ cert: info.cert, authorizationError: info.authorizationError, tooManyRedirects: false })

    return { target: input, host, port, protocol: info.protocol, cipher: info.cipher, alpn: info.alpn ?? null, certificate: info.cert ?? null, authorizationError: info.authorizationError ?? null, warnings }
  }))

  const [only] = results
  const hasFailure = results.some(r => 'error' in r || (failOnWarn && r.warnings.length > 0))

  if (values.json === true) {
    printJson(results.length === 1 ? only : results)

    return hasFailure ? 1 : 0
  }

  if (results.length === 1 && only !== undefined && 'error' in only)
    fail(only.error, 1)

  const label = role('label', process.stdout)
  const row = (name: string, text: string): void => console.log(`${label(name.padEnd(LABEL_WIDTH))} ${text}`)

  for (const [at, result] of results.entries()) {
    if (at > 0)
      console.log('')

    if ('error' in result) {
      writeErr(marked('problem', result.error, process.stderr))

      continue
    }

    console.log(`${role('accent', process.stdout)(result.protocol)} ${role('path', process.stdout)(`${result.host}:${result.port}`)}`)
    row('cipher', result.cipher)

    if (result.alpn !== null)
      row('alpn', result.alpn)

    if (result.certificate !== null) {
      row('subject', result.certificate.subject)
      row('issuer', result.certificate.issuer)
      row('expires', `${result.certificate.validTo.slice(0, 10)} (${daysLeftLabel(result.certificate.daysLeft)})`)
      row('names', result.certificate.names.join(', '))
    }

    for (const warning of result.warnings)
      console.log(marked('warn', warning, process.stdout))
  }

  return hasFailure ? 1 : 0
}
