import type { ExitRow } from '@kaynooo/cli-kit'
import type { DnsReport, RecordType, TypedRecords } from '../dns'
import { isIP } from 'node:net'
import process from 'node:process'
import { badUsage, duration, jsonOption, marked, parse, printJson, role, table } from '@kaynooo/cli-kit'
import { parseTarget } from '../analyze'
import { dnsReport, known, network, queryRecordTypes, RECORD_TYPES } from '../dns'
import { BRACKETS } from './shared'

const DNS_USAGE = `probe dns [options] <domain>...: compares DNS answers across system, public and authoritative resolvers, or queries specific record types (-t MX,TXT,CAA,NS,SOA)`

const DNS_EXITS: ExitRow[] = [
  [0, 'every domain resolved (and had no warnings with --fail-on-warn)'],
  [1, 'no resolver found records for a domain or warned with --fail-on-warn'],
  [2, 'a usage error'],
]

const DNS_OPTIONS = {
  'type': { type: 'string', short: 't', multiple: true, description: `record types to query, comma separated or repeatable: ${RECORD_TYPES.join(', ')}` },
  'timeout': { type: 'string', description: 'per-query timeout (3s): 5s, 500ms, a bare number in seconds' },
  'fail-on-warn': { type: 'boolean', description: 'exit 1 when any target reports a warning' },
  'json': jsonOption('resolver comparison report, or {target, records} when -t is passed'),
} as const

export function parseRecordTypes(entries: readonly string[]): RecordType[] {
  const raw = entries.flatMap(entry => entry.split(',')).map(item => item.trim().toUpperCase()).filter(Boolean)
  const unknown = raw.find(item => !(RECORD_TYPES as readonly string[]).includes(item))

  if (unknown !== undefined || raw.length === 0)
    badUsage(`--type takes ${RECORD_TYPES.join(', ')}, not ${entries.join(',')}`)

  return [...new Set(raw)] as RecordType[]
}

function printDns(report: DnsReport): void {
  const label = role('label', process.stdout)
  const listed = (values: string[]): string => values.length === 0 ? '-' : values.join(' ')

  console.log(`${role('path', process.stdout)(report.target)}  ${label(report.zone === null ? 'no zone found' : `zone ${report.zone}`)}`)
  console.log(table([
    ['RESOLVER', 'SERVER', 'A', 'AAAA', 'CNAME', 'TTL'],
    ...report.answers.map(answer => [
      answer.authoritative ? `${answer.resolver} (ns)` : answer.resolver,
      answer.server,
      ...(answer.error === undefined ? [listed(answer.a), listed(answer.aaaa), listed(answer.cname)] : [answer.error, '', '']),
      answer.ttl === null ? '-' : `${answer.ttl}s`,
    ]),
  ], { header: true }))

  if (report.agree)
    console.log(marked('ok', 'every resolver gives the same answer', process.stdout))

  for (const warning of report.warnings)
    console.log(marked('warn', warning, process.stdout))
}

function printTypedRecords(target: string, records: readonly TypedRecords[]): void {
  const rows = records.flatMap((record) => {
    if (record.error !== undefined)
      return [[record.type, record.error]]

    return record.values.length === 0 ? [[record.type, '-']] : record.values.map(value => [record.type, value])
  })

  console.log(role('path', process.stdout)(target))
  console.log(table([['TYPE', 'VALUE'], ...rows], { header: true }))
}

export async function dnsCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DNS_USAGE, DNS_OPTIONS, {
    positionals: ['<domain>...'],
    exits: DNS_EXITS,
    examples: ['probe dns example.com', ['probe dns -t MX,TXT,CAA example.com', 'query mail, TXT and CAA records'], ['probe dns example.com --fail-on-warn', 'exit 1 if resolvers disagree or fail']],
  })
  const failOnWarn = values['fail-on-warn'] === true
  const timeoutMs = values.timeout === undefined ? undefined : duration(values.timeout, 'timeout', 0, 's')
  const types = values.type === undefined ? undefined : parseRecordTypes(values.type)

  const hosts = positionals.map((input) => {
    const host = parseTarget(input)?.url.hostname

    if (host === undefined)
      badUsage(`not a URL or domain: ${input}`)

    if (isIP(host.replace(BRACKETS, '')) !== 0)
      badUsage(`probe dns takes a name, not the address ${input}`)

    return { input, host }
  })

  if (types !== undefined) {
    const results = await Promise.all(hosts.map(async ({ input, host }) => ({ target: input, records: await queryRecordTypes(host, types, timeoutMs) })))

    if (values.json === true) {
      printJson(results.length === 1 ? results[0] : results)
    }
    else {
      for (const [at, result] of results.entries()) {
        if (at > 0)
          console.log('')

        printTypedRecords(result.target, result.records)
      }
    }

    return results.every(r => r.records.some(rec => rec.values.length > 0) && (!failOnWarn || r.records.every(rec => rec.error === undefined))) ? 0 : 1
  }

  const client = network(timeoutMs)
  const reports = await Promise.all(hosts.map(async ({ input, host }) => dnsReport(input, host, client)))

  if (values.json === true) {
    printJson(reports.length === 1 ? reports[0] : reports)
  }
  else {
    for (const [at, report] of reports.entries()) {
      if (at > 0)
        console.log('')

      printDns(report)
    }
  }

  return reports.every(report => known(report) && (!failOnWarn || report.warnings.length === 0)) ? 0 : 1
}
