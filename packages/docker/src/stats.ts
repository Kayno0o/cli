import type { ExitRow } from '@kaynooo/cli-kit'
import type { Service, Stack } from './stack'
import process from 'node:process'
import { captureOutput, composeError, fail, jsonOption, paint, parse, printHeader, printJson, table } from '@kaynooo/cli-kit'
import { allServices, attempt, containers, key } from './stack'

const usage = `dc stats [service...] [--json]

Prints a one-shot resource usage table (CPU, memory, network I/O, block I/O, PIDs) for running containers of the compose stack via \`docker stats --no-stream\`.
Pass service names to narrow the table to those services.`

const EXITS: ExitRow[] = [
  [0, 'printed container resource usage'],
  [1, 'no compose service, no running containers, or docker stats failed'],
  [2, 'a usage error'],
]

const options = {
  json: jsonOption('[{service, container, id, cpu, cpuPercent, mem, memPercent, memPercentValue, netIO, blockIO, pids}]'),
} as const

const TRAILING_PERCENT = /%$/
const DIGITS = /^\d+$/
const LEADING_SLASH = /^\//

export interface RawDockerStat {
  ID?: string
  Container?: string
  Name?: string
  CPUPerc?: string
  MemUsage?: string
  MemPerc?: string
  NetIO?: string
  BlockIO?: string
  PIDs?: string
}

export interface ServiceStat {
  service: string
  container: string
  id: string
  cpu: string
  cpuPercent: number | null
  mem: string
  memPercent: string
  memPercentValue: number | null
  netIO: string
  blockIO: string
  pids: number | null
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

function parsePercent(text: string | undefined): number | null {
  if (text === undefined)
    return null

  const cleaned = text.trim().replace(TRAILING_PERCENT, '')

  if (cleaned === '' || cleaned === '--')
    return null

  const value = Number(cleaned)

  return Number.isFinite(value) ? value : null
}

function parsePids(text: string | undefined): number | null {
  if (text === undefined)
    return null

  const cleaned = text.trim()

  return DIGITS.test(cleaned) ? Number(cleaned) : null
}

function lookupService(raw: RawDockerStat, cleanName: string, serviceNames?: ReadonlyMap<string, string>): string | undefined {
  if (serviceNames === undefined)
    return undefined

  const candidates = [raw.Container, raw.ID, raw.ID?.slice(0, 12), cleanName].filter((value): value is string => value !== undefined && value !== '')

  for (const candidate of candidates) {
    const hit = serviceNames.get(candidate)

    if (hit !== undefined)
      return hit
  }

  // Fallback prefix match when docker stats reports a 12-char ID while the map holds a 64-char ID (or vice versa).
  const id = nonEmpty(raw.ID) ?? nonEmpty(raw.Container)

  if (id !== undefined && id.length >= 12) {
    for (const [known, service] of serviceNames) {
      if (known.length >= 12 && (known.startsWith(id) || id.startsWith(known)))
        return service
    }
  }

  return undefined
}

/** Parses NDJSON (or JSON array) output from `docker stats --no-stream --format '{{json .}}'`. */
export function parseStats(text: string, serviceNames?: ReadonlyMap<string, string>): ServiceStat[] {
  const trimmed = text.trim()

  if (trimmed === '')
    return []

  const items: RawDockerStat[] = trimmed.startsWith('[')
    ? JSON.parse(trimmed) as RawDockerStat[]
    : trimmed.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as RawDockerStat)

  return items.map((raw) => {
    const cleanName = (raw.Name ?? '').replace(LEADING_SLASH, '')
    const id = nonEmpty(raw.ID) ?? nonEmpty(raw.Container) ?? ''
    const container = nonEmpty(cleanName) ?? id
    const service = lookupService(raw, cleanName, serviceNames) ?? container
    const cpu = nonEmpty(raw.CPUPerc?.trim()) ?? '--'
    const mem = nonEmpty(raw.MemUsage?.trim()) ?? '--'
    const memPercent = nonEmpty(raw.MemPerc?.trim()) ?? '--'
    const netIO = nonEmpty(raw.NetIO?.trim()) ?? '--'
    const blockIO = nonEmpty(raw.BlockIO?.trim()) ?? '--'

    return {
      service,
      container,
      id,
      cpu,
      cpuPercent: parsePercent(cpu),
      mem,
      memPercent,
      memPercentValue: parsePercent(memPercent),
      netIO,
      blockIO,
      pids: parsePids(raw.PIDs),
    }
  })
}

function paintPercent(text: string, value: number | null, colors: ReturnType<typeof paint>): string {
  if (value === null)
    return colors.dim(text)

  if (value >= 80)
    return colors.red(text)

  return value >= 50 ? colors.yellow(text) : text
}

export function formatStatsTable(stats: readonly ServiceStat[], stream: { isTTY?: boolean } = process.stdout): string {
  const colors = paint(stream)
  const header = ['SERVICE', 'CPU', 'MEM', 'MEM %', 'NET I/O', 'BLOCK I/O', 'PIDS']
  const rows = stats.map(stat => [
    stat.service,
    paintPercent(stat.cpu, stat.cpuPercent, colors),
    stat.mem,
    paintPercent(stat.memPercent, stat.memPercentValue, colors),
    colors.dim(stat.netIO),
    colors.dim(stat.blockIO),
    stat.pids === null ? colors.dim('-') : String(stat.pids),
  ])

  return table([header, ...rows], {
    header: true,
    align: ['left', 'right', 'left', 'right', 'left', 'left', 'right'],
    stream,
  })
}

async function serviceCandidates(): Promise<[string, string][]> {
  try {
    return (await allServices()).map(service => [key(service), service.state])
  }
  catch {
    return []
  }
}

export async function dcStats(args: string[]): Promise<number> {
  const parsed = parse(args, usage, options, {
    positionals: ['[service...]'],
    candidates: { '[service...]': serviceCandidates },
    exits: EXITS,
    examples: [
      ['dc stats', 'resource usage across all running services'],
      ['dc stats api db', 'resource usage for api and db'],
      ['dc stats --json', 'structured JSON stats'],
    ],
  })

  const services = await allServices()

  if (services.length === 0)
    fail('no compose service here', 1)

  const wanted = parsed.positionals
  const unknown = wanted.filter(name => !services.some(service => key(service) === name || service.name === name))

  if (unknown.length > 0)
    fail(`no service named ${unknown.join(', ')}`, 1)

  const chosen = wanted.length === 0
    ? services
    : services.filter(service => wanted.includes(key(service)) || wanted.includes(service.name))

  const byStack = new Map<Stack, Service[]>()

  for (const service of chosen) {
    const group = byStack.get(service.stack) ?? []

    group.push(service)
    byStack.set(service.stack, group)
  }

  const containerIds: string[] = []
  const serviceNames = new Map<string, string>()

  for (const [stack, group] of byStack) {
    const ps = await attempt(stack, ['ps', '--all', '--format', 'json', ...group.map(service => service.name)])

    if (ps.error !== undefined)
      fail(ps.error, 1)

    const byName = new Map(group.map(service => [service.name, key(service)]))

    for (const container of containers(ps.text)) {
      if (container.State !== 'running')
        continue

      const id = nonEmpty(container.ID) ?? nonEmpty(container.Name)

      if (id === undefined)
        continue

      containerIds.push(id)

      const serviceKey = byName.get(container.Service) ?? container.Service

      serviceNames.set(id, serviceKey)

      if (container.ID !== undefined && container.ID !== '') {
        serviceNames.set(container.ID, serviceKey)
        serviceNames.set(container.ID.slice(0, 12), serviceKey)
      }

      if (container.Name !== undefined && container.Name !== '')
        serviceNames.set(container.Name.replace(LEADING_SLASH, ''), serviceKey)
    }
  }

  if (containerIds.length === 0)
    fail('no running containers for the selected services', 1)

  const result = await captureOutput(['docker', 'stats', '--no-stream', '--format', '{{json .}}', ...containerIds])

  if (result.code !== 0)
    fail(composeError(result), 1)

  const stats = parseStats(result.stdout, serviceNames)

  if (parsed.values.json === true) {
    printJson(stats)

    return 0
  }

  printHeader('dc stats', `${stats.length} ${stats.length === 1 ? 'container' : 'containers'}`)
  console.log(formatStatsTable(stats))

  return 0
}
