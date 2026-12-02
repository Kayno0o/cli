import type { ExitRow } from '@kaynooo/cli-kit'
import { isIP } from 'node:net'
import process from 'node:process'
import { badUsage, duration, fail, jsonOption, marked, parse, printJson, role, writeErr } from '@kaynooo/cli-kit'
import { DEFAULT_TCP_TIMEOUT_MS, parseTcpTarget, tcpProbe } from '../tcp'
import { ms, resolvesOf } from './shared'

const TCP_USAGE = `probe tcp [options] <host:port>...: opens a direct non-TLS TCP connection and reports remote IP, port and DNS/connect latency`

const TCP_EXITS: ExitRow[] = [
  [0, 'every target accepted a TCP connection'],
  [1, 'a target refused, timed out or could not be resolved'],
  [2, 'a usage error'],
]

const TCP_OPTIONS = {
  resolve: { type: 'string', multiple: true, description: 'host:ip override, repeatable' },
  timeout: { type: 'string', short: 't', description: `connect timeout (${DEFAULT_TCP_TIMEOUT_MS / 1000}s): 5s, 500ms, a bare number in seconds` },
  json: jsonOption('{target, host, port, connected, remoteIp, remotePort, timings} (or {target, host, port, connected, error, timings} on failure), or an array for several'),
} as const

export async function tcpCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, TCP_USAGE, TCP_OPTIONS, {
    positionals: ['<host:port>...'],
    exits: TCP_EXITS,
    examples: ['probe tcp example.com:443', ['probe tcp localhost:5432 localhost:6379', 'check multiple ports'], 'probe tcp db.internal:5432 --resolve db.internal:127.0.0.1 --json'],
  })
  const timeoutMs = values.timeout === undefined ? DEFAULT_TCP_TIMEOUT_MS : duration(values.timeout, 'timeout', 0, 's')
  const resolveMap = resolvesOf(values.resolve ?? [])
  const targets = positionals.map((input) => {
    const parsed = parseTcpTarget(input)

    if (parsed === undefined)
      badUsage(`expected host:port, not ${input}`)

    return { input, ...parsed }
  })

  const results = await Promise.all(targets.map(async ({ input, host, port }) => tcpProbe(input, host, port, { address: resolveMap.get(host.toLowerCase()), timeoutMs })))
  const [only] = results

  if (values.json === true) {
    printJson(results.length === 1 ? only : results)

    return results.some(result => !result.connected) ? 1 : 0
  }

  if (results.length === 1 && only !== undefined && !only.connected)
    fail(`${only.target}: ${only.error}`, 1)

  for (const result of results) {
    if (!result.connected) {
      writeErr(marked('problem', `${result.target}: ${result.error}`, process.stderr))

      continue
    }

    const remote = `${isIP(result.remoteIp) === 6 ? `[${result.remoteIp}]` : result.remoteIp}:${result.remotePort}`
    const { timings } = result

    console.log(`${marked('ok', 'connected', process.stdout)} ${role('path', process.stdout)(result.target)}  ${role('value', process.stdout)(remote)}  dns ${ms(timings.dns)}, connect ${ms(timings.connect)}, total ${ms(timings.total)}`)
  }

  return results.some(result => !result.connected) ? 1 : 0
}
