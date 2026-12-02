export type IpVersion = 4 | 6

export interface ParsedIp {
  version: IpVersion
  value: bigint
  normalized: string
}

export interface CidrInfo {
  cidr: string
  version: IpVersion
  prefix: number
  network: string
  broadcast?: string
  netmask?: string
  firstHost: string
  lastHost: string
  total: string
  usable: string
}

export interface CidrContainsResult {
  cidr: CidrInfo
  ip: ParsedIp
  contained: boolean
}

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const HEX_GROUP = /^[0-9a-f]{1,4}$/i
const DIGITS_ONLY = /^\d+$/

const IPV4_ALL_ONES = (1n << 32n) - 1n
const IPV6_ALL_ONES = (1n << 128n) - 1n

function parseIpv4(raw: string): bigint | undefined {
  const match = IPV4_PATTERN.exec(raw)

  if (match === null)
    return undefined

  let value = 0n

  for (let i = 1; i <= 4; i++) {
    const part = match[i]!

    if (part.length > 1 && part.startsWith('0'))
      return undefined

    const octet = Number(part)

    if (octet > 255)
      return undefined

    value = (value << 8n) | BigInt(octet)
  }

  return value
}

function formatIpv4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map(shift => Number((value >> shift) & 0xFFn)).join('.')
}

function parseIpv6Half(parts: string[]): number[] | undefined {
  const groups: number[] = []

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!

    if (part.includes('.')) {
      if (i !== parts.length - 1)
        return undefined

      const v4 = parseIpv4(part)

      if (v4 === undefined)
        return undefined

      groups.push(Number((v4 >> 16n) & 0xFFFFn), Number(v4 & 0xFFFFn))

      continue
    }

    if (!HEX_GROUP.test(part))
      return undefined

    groups.push(Number.parseInt(part, 16))
  }

  return groups
}

function parseIpv6(raw: string): bigint | undefined {
  if (!raw.includes(':'))
    return undefined

  const halves = raw.split('::')

  if (halves.length > 2)
    return undefined

  let groups: number[]

  if (halves.length === 2) {
    const leftRaw = halves[0]!
    const rightRaw = halves[1]!

    if (leftRaw.startsWith(':') || leftRaw.endsWith(':') || rightRaw.startsWith(':') || rightRaw.endsWith(':'))
      return undefined

    const left = leftRaw === '' ? [] : parseIpv6Half(leftRaw.split(':'))
    const right = rightRaw === '' ? [] : parseIpv6Half(rightRaw.split(':'))

    if (left === undefined || right === undefined)
      return undefined

    const missing = 8 - (left.length + right.length)

    if (missing < 1)
      return undefined

    groups = [...left, ...Array.from<number>({ length: missing }).fill(0), ...right]
  }
  else {
    const parsed = parseIpv6Half(raw.split(':'))

    if (parsed === undefined || parsed.length !== 8)
      return undefined

    groups = parsed
  }

  let value = 0n

  for (const group of groups)
    value = (value << 16n) | BigInt(group)

  return value
}

function formatIpv6(value: bigint): string {
  const groups: number[] = []

  for (let shift = 112n; shift >= 0n; shift -= 16n)
    groups.push(Number((value >> shift) & 0xFFFFn))

  // RFC 5952: compress the longest run of consecutive zero groups of length >= 2 (leftmost on ties).
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0

  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1)
        curStart = i

      curLen++

      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    }
    else {
      curStart = -1
      curLen = 0
    }
  }

  const hex = groups.map(group => group.toString(16))

  if (bestLen < 2)
    return hex.join(':')

  const left = hex.slice(0, bestStart).join(':')
  const right = hex.slice(bestStart + bestLen).join(':')

  return `${left}::${right}`
}

export function parseIp(raw: string): ParsedIp {
  const trimmed = raw.trim()
  const v4 = parseIpv4(trimmed)

  if (v4 !== undefined)
    return { version: 4, value: v4, normalized: formatIpv4(v4) }

  const v6 = parseIpv6(trimmed)

  if (v6 !== undefined)
    return { version: 6, value: v6, normalized: formatIpv6(v6) }

  throw new Error(`invalid IP address: ${raw}`)
}

function parseCidrInternal(raw: string): { info: CidrInfo, networkValue: bigint, mask: bigint } {
  const trimmed = raw.trim()
  const parts = trimmed.split('/')

  if (parts.length !== 2 || !DIGITS_ONLY.test(parts[1]!))
    throw new Error(`invalid CIDR: ${raw}`)

  const ip = parseIp(parts[0]!)
  const prefix = Number(parts[1]!)
  const maxPrefix = ip.version === 4 ? 32 : 128

  if (prefix > maxPrefix)
    throw new Error(`prefix /${prefix} is out of range for IPv${ip.version} (0..${maxPrefix})`)

  const bits = BigInt(maxPrefix)
  const allOnes = ip.version === 4 ? IPV4_ALL_ONES : IPV6_ALL_ONES
  const hostBits = bits - BigInt(prefix)
  const mask = prefix === 0 ? 0n : (allOnes << hostBits) & allOnes
  const networkValue = ip.value & mask
  const lastValue = networkValue | (~mask & allOnes)
  const total = 1n << hostBits

  if (ip.version === 4) {
    const network = formatIpv4(networkValue)
    const broadcast = formatIpv4(lastValue)
    const netmask = formatIpv4(mask)
    const firstHost = prefix >= 31 ? network : formatIpv4(networkValue + 1n)
    const lastHost = prefix >= 31 ? broadcast : formatIpv4(lastValue - 1n)
    const usable = prefix >= 31 ? total : total - 2n

    return {
      info: {
        cidr: `${network}/${prefix}`,
        version: 4,
        prefix,
        network,
        broadcast,
        netmask,
        firstHost,
        lastHost,
        total: total.toString(),
        usable: usable.toString(),
      },
      networkValue,
      mask,
    }
  }

  const network = formatIpv6(networkValue)
  const lastHost = formatIpv6(lastValue)

  return {
    info: {
      cidr: `${network}/${prefix}`,
      version: 6,
      prefix,
      network,
      firstHost: network,
      lastHost,
      total: total.toString(),
      usable: total.toString(),
    },
    networkValue,
    mask,
  }
}

export function parseCidr(raw: string): CidrInfo {
  return parseCidrInternal(raw).info
}

export function cidrContains(cidrRaw: string, ipRaw: string): CidrContainsResult {
  const { info, networkValue, mask } = parseCidrInternal(cidrRaw)
  const ip = parseIp(ipRaw)
  const contained = info.version === ip.version && (ip.value & mask) === networkValue

  return { cidr: info, ip, contained }
}
