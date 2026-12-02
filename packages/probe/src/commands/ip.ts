import type { ExitRow } from '@kaynooo/cli-kit'
import { fail, jsonOption, parse, printJson } from '@kaynooo/cli-kit'
import { publicIp } from '../ip'

const IP_USAGE = `probe ip [-4|-6] [--json]: prints this machine's public IP address`

const IP_EXITS: ExitRow[] = [
  [0, 'printed public IP'],
  [1, 'could not reach IP service'],
  [2, 'a usage error'],
]

const IP_OPTIONS = {
  ipv4: { type: 'boolean', short: '4', conflicts: ['ipv6'], description: 'IPv4 address only' },
  ipv6: { type: 'boolean', short: '6', conflicts: ['ipv4'], description: 'IPv6 address only' },
  json: jsonOption('{ip}'),
} as const

export async function ipCmd(args: string[]): Promise<number> {
  const { values } = parse(args, IP_USAGE, IP_OPTIONS, {
    positionals: [],
    exits: IP_EXITS,
    examples: ['probe ip', 'probe ip -4 --json'],
  })

  let family: 4 | 6 | undefined

  if (values.ipv4 === true)
    family = 4
  else if (values.ipv6 === true)
    family = 6

  try {
    const ip = await publicIp(family)

    if (values.json === true)
      printJson({ ip })
    else
      console.log(ip)

    return 0
  }
  catch (error) {
    fail(error instanceof Error ? error.message : String(error), 1)
  }
}
