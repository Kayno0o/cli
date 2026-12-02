import type { KnownSecrets } from '@kaynooo/cli-env/mask'
import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { loadKnown } from '@kaynooo/cli-env/files'
import { maskValue } from '@kaynooo/cli-env/mask'
import { badUsage, captureOutput, closest, composeError, fail, isSecretName, jsonOption, paint, parse, printHeader, printJson, role, table } from '@kaynooo/cli-kit'
import { allServices, attempt, containers, key } from './stack'

const usage = `dc env <service> [--grep <pattern>] [--json]

Reads a compose service container's environment via \`docker inspect\` (works even in distroless containers without an \`env\` binary) and prints it with secret values masked.
Secrets are always masked using key-name heuristics, token/URL patterns, and known .env values.`

const EXITS: ExitRow[] = [
  [0, 'printed the container environment'],
  [1, 'no matching service, no container for the service, or docker inspect failed'],
  [2, 'a usage error'],
]

const options = {
  grep: { type: 'string', short: 'g', description: 'keep only keys matching this regex (case-insensitive)' },
  json: jsonOption('{service, container, env: [{key, value, masked}]}'),
} as const

const LEADING_SLASH = /^\//

export interface EnvEntry {
  key: string
  value: string
  masked: boolean
}

export interface EnvReport {
  service: string
  container: string
  env: EnvEntry[]
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

function compareKeys(a: string, b: string): number {
  if (a < b)
    return -1

  return a > b ? 1 : 0
}

function compileGrep(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined)
    return undefined

  try {
    return new RegExp(pattern, 'i')
  }
  catch {
    return badUsage(`--grep takes a regex, ${pattern} is not one`)
  }
}

/** Parses the JSON array printed by `docker inspect --format '{{json .Config.Env}}'`. */
export function parseInspectEnv(text: string): [key: string, value: string][] {
  const trimmed = text.trim()

  if (trimmed === '' || trimmed === 'null')
    return []

  const parsed = JSON.parse(trimmed) as unknown

  if (!Array.isArray(parsed))
    return []

  const entries: [string, string][] = []

  for (const item of parsed) {
    if (typeof item !== 'string' || item === '')
      continue

    const eq = item.indexOf('=')

    entries.push(eq === -1 ? [item, ''] : [item.slice(0, eq), item.slice(eq + 1)])
  }

  return entries
}

function escapeNewlines(value: string): string {
  return value.replaceAll('\n', '\\n').replaceAll('\r', '\\r')
}

/** Filters by key, sorts alphabetically, and masks secret values via @kaynooo/cli-kit & @kaynooo/cli-env. */
export function maskEnvEntries(
  entries: readonly [key: string, value: string][],
  settings: { grep?: RegExp | undefined, known?: KnownSecrets | undefined } = {},
): EnvEntry[] {
  const filtered = settings.grep === undefined
    ? [...entries]
    : entries.filter(([name]) => settings.grep!.test(name))

  filtered.sort(([a], [b]) => compareKeys(a, b))

  return filtered.map(([name, raw]) => {
    const normalized = escapeNewlines(raw)
    const shown = escapeNewlines(maskValue(name, raw, settings.known))
    const masked = shown !== normalized || (raw !== '' && isSecretName(name))

    return { key: name, value: shown, masked }
  })
}

export function formatEnvTable(entries: readonly EnvEntry[], stream: { isTTY?: boolean } = process.stdout): string {
  const colors = paint(stream)
  const keyStyle = role('value', stream)

  return table(entries.map(entry => [keyStyle(entry.key), entry.masked ? colors.yellow(entry.value) : entry.value]), { stream })
}

async function serviceCandidates(): Promise<[string, string][]> {
  try {
    return (await allServices()).map(service => [key(service), service.state])
  }
  catch {
    return []
  }
}

export async function dcEnv(args: string[]): Promise<number> {
  const parsed = parse(args, usage, options, {
    positionals: ['<service>'],
    candidates: { '<service>': serviceCandidates },
    exits: EXITS,
    examples: [
      ['dc env api', 'masked environment of the api service'],
      ['dc env api --grep ^DB_', 'only keys starting with DB_'],
      ['dc env api --json', 'structured JSON with masked flags'],
    ],
  })

  const [named] = parsed.positionals
  const grep = compileGrep(parsed.values.grep)
  const services = await allServices()

  if (services.length === 0)
    fail('no compose service here', 1)

  const found = services.find(service => key(service) === named) ?? services.find(service => service.name === named)

  if (found === undefined) {
    const nearest = closest(named, services.map(key))

    fail(`no service named ${named}${nearest === undefined ? '' : `, did you mean ${nearest}?`}`, 1)
  }

  const ps = await attempt(found.stack, ['ps', '--all', '--format', 'json', found.name])

  if (ps.error !== undefined)
    fail(ps.error, 1)

  const list = containers(ps.text)
  const container = list.find(item => item.State === 'running') ?? list[0]
  const containerId = nonEmpty(container?.ID) ?? nonEmpty(container?.Name)

  if (container === undefined || containerId === undefined)
    fail(`no container for service ${key(found)}`, 1, `start it with: dc up -d ${found.name}`)

  const containerName = (nonEmpty(container.Name) ?? containerId).replace(LEADING_SLASH, '')
  const [inspect, known] = await Promise.all([
    captureOutput(['docker', 'inspect', '--format', '{{json .Config.Env}}', containerId]),
    loadKnown(),
  ])

  if (inspect.code !== 0)
    fail(composeError(inspect), 1)

  const env = maskEnvEntries(parseInspectEnv(inspect.stdout), { grep, known })
  const report: EnvReport = { service: key(found), container: containerName, env }

  if (parsed.values.json === true) {
    printJson(report)

    return 0
  }

  printHeader('dc env', `${report.service} (${report.container}) · ${env.length} ${env.length === 1 ? 'var' : 'vars'}`)

  if (env.length > 0)
    console.log(formatEnvTable(env))

  return 0
}
