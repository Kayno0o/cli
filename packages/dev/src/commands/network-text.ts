import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, jsonOption, paint, parse, printJson } from '@kaynooo/cli-kit'
import { cidrContains, parseCidr, parseIp } from '../cidr'
import { matchRegex } from '../regex'
import { urlParts } from '../url'
import { printRows, reading, textInput } from './shared'

const URL_USAGE = `dev url [url]: the parts of a URL and its query decoded, one per line

The URL is the argument or what is piped on stdin, and has to include its scheme.`

const URL_EXITS: ExitRow[] = [[0, 'it printed the parts'], [1, 'the text is not a URL'], [2, 'a usage error']]

export async function url(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, URL_USAGE, { json: jsonOption('{href, protocol, username, password, host, hostname, port, pathname, query: [{key, value}], hash}') }, {
    exits: URL_EXITS,
    positionals: ['[url]'],
    replaces: 'reading a long query string by eye or decoding it with python urllib',
    examples: ['dev url "https://example.com:8443/a%20b?q=x%26y&page=2#top"', ['dev url "https://example.com/?a=1" --json', 'for a script']],
  })
  const input = await textInput(positionals[0], 'the URL')
  const parts = reading(() => urlParts(input))

  if (values.json === true) {
    printJson(parts)

    return 0
  }

  const { query, ...fields } = parts
  const shown = Object.entries(fields).filter(([, value]) => value !== '')

  printRows([...shown, ...query.map(({ key, value }): [string, string] => [`?${key}`, value])])

  return 0
}

const CIDR_USAGE = `dev cidr <cidr> [--contains <ip>]: calculates IPv4 or IPv6 subnet details, or checks if an IP belongs to the CIDR`

const CIDR_EXITS: ExitRow[] = [
  [0, 'it described the CIDR or the IP is inside it'],
  [1, 'the CIDR is invalid or the IP is outside it'],
  [2, 'a usage error'],
]

export function cidr(args: string[]): number {
  const { values, positionals } = parse(args, CIDR_USAGE, {
    contains: { type: 'string', description: 'check whether this IP address falls inside <cidr>' },
    json: jsonOption('{cidr, version, prefix, network, broadcast?, netmask?, firstHost, lastHost, total, usable} or with --contains {cidr, version, ip, contained}'),
  }, {
    exits: CIDR_EXITS,
    positionals: ['<cidr>'],
    replaces: 'ipcalc, sipcalc and subnet math by hand',
    examples: [
      'dev cidr 192.168.1.42/24',
      'dev cidr 2001:db8::1/64',
      ['dev cidr 10.0.0.0/8 --contains 10.42.0.1', 'check membership (exits 0 if inside, 1 if outside)'],
    ],
  })
  const info = reading(() => parseCidr(positionals[0]))

  if (values.contains !== undefined) {
    try {
      parseIp(values.contains)
    }
    catch {
      badUsage(`--contains takes an IP address, not ${values.contains}`)
    }

    const result = cidrContains(positionals[0], values.contains)

    if (values.json === true) {
      printJson({ cidr: result.cidr.cidr, version: result.cidr.version, ip: result.ip.normalized, contained: result.contained })

      return result.contained ? 0 : 1
    }

    const { green, red } = paint(process.stdout)

    printRows([
      ['cidr', result.cidr.cidr],
      ['ip', result.ip.normalized],
      ['contained', result.contained ? green('yes') : red('no')],
    ])

    return result.contained ? 0 : 1
  }

  if (values.json === true) {
    printJson(info)

    return 0
  }

  const rows: [string, string][] = [
    ['cidr', info.cidr],
    ['version', `IPv${info.version}`],
    ['network', info.network],
    ...info.broadcast !== undefined ? [['broadcast', info.broadcast] as [string, string]] : [],
    ...info.netmask !== undefined ? [['netmask', info.netmask] as [string, string]] : [],
    ['first host', info.firstHost],
    ['last host', info.lastHost],
    ['total', info.total],
    ['usable', info.usable],
  ]

  printRows(rows)

  return 0
}

const REGEX_USAGE = `dev regex <pattern> [text] [-f|--flags <flags>]: tests a JavaScript regular expression against an argument or stdin

Accepts either a pattern (default flags: g, override with -f/--flags) or a /pattern/flags literal. Prints each match with its character range and any numbered or named capture groups.`

const REGEX_EXITS: ExitRow[] = [
  [0, 'at least one match was found'],
  [1, 'no match was found'],
  [2, 'invalid regex or a usage error'],
]

export async function regex(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, REGEX_USAGE, {
    flags: { type: 'string', short: 'f', description: 'regex flags such as gi (default g unless /pattern/flags literal sets them)' },
    json: jsonOption('{pattern, flags, matched, count, matches: [{match, index, end, groups, named}]}'),
  }, {
    exits: REGEX_EXITS,
    positionals: ['<pattern>', '[text]'],
    replaces: 'opening regex101.com or one-off node -e regex scripts',
    examples: [
      'dev regex "(?<year>\\d{4})-(?<month>\\d{2})" "date: 2026-12"',
      ['dev regex "/foo/i" "FOO bar foo"', 'regex literal syntax with flags'],
      ['echo "v1.2.3" | dev regex "v(\\d+)\\.(\\d+)\\.(\\d+)" --json', 'match piped text as JSON'],
    ],
  })
  const text = await textInput(positionals[1], 'the text')
  let result

  try {
    result = matchRegex(positionals[0], text, values.flags)
  }
  catch (error) {
    badUsage(error instanceof Error ? error.message : String(error))
  }

  if (values.json === true) {
    printJson(result)

    return result.matched ? 0 : 1
  }

  const { dim } = paint(process.stdout)

  if (!result.matched) {
    console.log(dim('no match'))

    return 1
  }

  const rows: [string, string][] = []

  for (const [index, item] of result.matches.entries()) {
    rows.push([`#${index + 1} [${item.index}..${item.end}]`, item.match === '' ? dim('(empty)') : item.match])

    for (const [groupIndex, value] of item.groups.entries())
      rows.push([`  $${groupIndex + 1}`, value ?? dim('(unmatched)')])

    for (const [name, value] of Object.entries(item.named))
      rows.push([`  ${name}`, value ?? dim('(unmatched)')])
  }

  printRows(rows)

  return 0
}
