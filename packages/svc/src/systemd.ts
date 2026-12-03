import type { JournalEntry, TimerInfo, UnitDetail, UnitInfo } from './parse'
import process from 'node:process'
import { normalizeSince, parseJournalJson, parseShowMulti, parseTimers, parseUnits } from './parse'

export type Scope = 'user' | 'system'

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface SystemdExecutor {
  run: (argv: string[]) => Promise<ExecResult>
  stream: (argv: string[], onStdout: (chunk: string) => void, onStderr: (chunk: string) => void) => Promise<number>
}

export const SHOW_PROPERTIES = [
  'Id',
  'Description',
  'LoadState',
  'ActiveState',
  'SubState',
  'UnitFileState',
  'MainPID',
  'MemoryCurrent',
  'CPUUsageNSec',
  'ActiveEnterTimestamp',
  'FragmentPath',
  'ExecStart',
  'NRestarts',
  'Result',
  'ExecMainStatus',
  'TasksCurrent',
  'TriggeredBy',
] as const

const UNIT_SUFFIXES = new Set([
  '.service',
  '.timer',
  '.socket',
  '.target',
  '.mount',
  '.automount',
  '.swap',
  '.path',
  '.slice',
  '.scope',
  '.device',
])

export function hasUnitSuffix(unit: string): boolean {
  const dot = unit.lastIndexOf('.')

  return dot !== -1 && UNIT_SUFFIXES.has(unit.slice(dot))
}

export function normalizeUnit(unit: string, defaultSuffix = '.service'): string {
  return hasUnitSuffix(unit) || defaultSuffix === '' ? unit : `${unit}${defaultSuffix}`
}

export function unitMatches(unitName: string, query: string): boolean {
  if (unitName === query)
    return true

  return !hasUnitSuffix(query) && unitName === `${query}.service`
}

export function scopeFlag(scope: Scope): '--user' | '--system' {
  return scope === 'system' ? '--system' : '--user'
}

export function systemctlArgs(scope: Scope, args: readonly string[]): string[] {
  return ['systemctl', scopeFlag(scope), '--no-pager', ...args]
}

export function journalctlArgs(scope: Scope, args: readonly string[]): string[] {
  return ['journalctl', scopeFlag(scope), '--no-pager', ...args]
}

async function pumpStream(stream: ReadableStream<Uint8Array>, onChunk: (chunk: string) => void): Promise<void> {
  const decoder = new TextDecoder()

  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })

    if (text !== '')
      onChunk(text)
  }

  const tail = decoder.decode()

  if (tail !== '')
    onChunk(tail)
}

export const bunExecutor: SystemdExecutor = {
  async run(argv) {
    try {
      const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', env: process.env })
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ])

      return { stdout, stderr, exitCode }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      return { stdout: '', stderr: message, exitCode: 127 }
    }
  },
  async stream(argv, onStdout, onStderr) {
    try {
      const proc = Bun.spawn(argv, { stdin: 'inherit', stdout: 'pipe', stderr: 'pipe', env: process.env })

      await Promise.all([
        pumpStream(proc.stdout, onStdout),
        pumpStream(proc.stderr, onStderr),
      ])

      return await proc.exited
    }
    catch (error) {
      onStderr(`${error instanceof Error ? error.message : String(error)}\n`)

      return 127
    }
  },
}

export function firstErrorLine(stderr: string, fallback: string): string {
  const line = stderr.split('\n').map(text => text.trim()).find(Boolean)

  return line ?? fallback
}

export interface ListUnitsOptions {
  type?: string | undefined
  all?: boolean | undefined
  failed?: boolean | undefined
}

const UNSUPPORTED_OPTION = /unrecognized option|unknown option|invalid option/i
const OUTPUT_OPTION = /output/i

function isUnsupportedOutputFlag(stderr: string): boolean {
  return UNSUPPORTED_OPTION.test(stderr) && OUTPUT_OPTION.test(stderr)
}

export async function listUnits(scope: Scope, options: ListUnitsOptions = {}, executor: SystemdExecutor = bunExecutor): Promise<{ units: UnitInfo[], error: string | undefined }> {
  const base = [
    'list-units',
    ...(options.type !== undefined && options.type !== 'all' ? [`--type=${options.type}`] : []),
    ...(options.all === true ? ['--all'] : []),
    ...(options.failed === true ? ['--state=failed'] : []),
  ]

  const jsonResult = await executor.run(systemctlArgs(scope, [...base, '--output=json']))

  if (jsonResult.exitCode === 0)
    return { units: parseUnits(jsonResult.stdout), error: undefined }

  if (isUnsupportedOutputFlag(jsonResult.stderr)) {
    const plainResult = await executor.run(systemctlArgs(scope, [...base, '--plain', '--no-legend', '--full']))

    if (plainResult.exitCode === 0)
      return { units: parseUnits(plainResult.stdout), error: undefined }

    return { units: [], error: firstErrorLine(plainResult.stderr, `systemctl exited ${plainResult.exitCode}`) }
  }

  return { units: [], error: firstErrorLine(jsonResult.stderr, `systemctl exited ${jsonResult.exitCode}`) }
}

export async function showUnits(scope: Scope, units: readonly string[], executor: SystemdExecutor = bunExecutor, nowMs = Date.now()): Promise<{ details: UnitDetail[], error: string | undefined }> {
  if (units.length === 0)
    return { details: [], error: undefined }

  const args = [
    'show',
    ...SHOW_PROPERTIES.map(prop => `--property=${prop}`),
    '--',
    ...units,
  ]
  const result = await executor.run(systemctlArgs(scope, args))

  if (result.exitCode !== 0)
    return { details: [], error: firstErrorLine(result.stderr, `systemctl exited ${result.exitCode}`) }

  return { details: parseShowMulti(result.stdout, nowMs), error: undefined }
}

export async function listTimers(scope: Scope, all = true, executor: SystemdExecutor = bunExecutor, nowMs = Date.now()): Promise<{ timers: TimerInfo[], error: string | undefined }> {
  const base = ['list-timers', ...(all ? ['--all'] : [])]
  const jsonResult = await executor.run(systemctlArgs(scope, [...base, '--output=json']))

  if (jsonResult.exitCode === 0)
    return { timers: parseTimers(jsonResult.stdout, nowMs), error: undefined }

  if (isUnsupportedOutputFlag(jsonResult.stderr)) {
    const plainResult = await executor.run(systemctlArgs(scope, [...base, '--plain', '--no-legend', '--full']))

    if (plainResult.exitCode === 0)
      return { timers: parseTimers(plainResult.stdout, nowMs), error: undefined }

    return { timers: [], error: firstErrorLine(plainResult.stderr, `systemctl exited ${plainResult.exitCode}`) }
  }

  return { timers: [], error: firstErrorLine(jsonResult.stderr, `systemctl exited ${jsonResult.exitCode}`) }
}

export interface ReadJournalOptions {
  units?: readonly string[] | undefined
  since?: string | undefined
  tail?: number | undefined
  errorsOnly?: boolean | undefined
  grep?: string | undefined
  redact?: boolean | undefined
}

const SYSTEMD_FAILURE = /Main process exited, code=(?!exited, status=0\/)|Failed with result|Failed to start|Start request repeated too quickly|Killing process|out-of-memory|oom-kill/i

// systemd logs a unit's failure at notice or warning ("Main process exited", "Failed with result"), so errors are read from notice up and kept beside the err-and-worse lines.
function isErrorEntry(entry: JournalEntry): boolean {
  return (entry.priority ?? 7) <= 3 || (entry.identifier === 'systemd' && SYSTEMD_FAILURE.test(entry.message))
}

// journalctl's own search runs before -n keeps the last lines, which a filter over its output would not.
export function grepArgs(pattern: string | undefined): string[] {
  return pattern === undefined ? [] : [`--grep=${pattern}`, '--case-sensitive=false']
}

export async function readJournalJson(scope: Scope, options: ReadJournalOptions = {}, executor: SystemdExecutor = bunExecutor): Promise<{ entries: JournalEntry[], error: string | undefined }> {
  const args = [
    ...(options.units ?? []).flatMap(unit => ['-u', unit]),
    ...(options.since === undefined ? [] : [`--since=${normalizeSince(options.since)}`]),
    ...(options.errorsOnly === true ? ['-p', 'notice..emerg'] : []),
    ...grepArgs(options.grep),
    ...(options.tail === undefined ? [] : ['-n', String(options.tail)]),
    '-o',
    'json',
  ]
  const result = await executor.run(journalctlArgs(scope, args))

  if (result.exitCode !== 0)
    return { entries: [], error: firstErrorLine(result.stderr, `journalctl exited ${result.exitCode}`) }

  const entries = parseJournalJson(result.stdout, options.redact ?? true)

  return { entries: options.errorsOnly === true ? entries.filter(isErrorEntry) : entries, error: undefined }
}

export type LifecycleAction = 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable'

export function controlArgs(scope: Scope, action: LifecycleAction, units: readonly string[], now = false): string[] {
  return systemctlArgs(scope, [action, ...(now ? ['--now'] : []), '--', ...units])
}
