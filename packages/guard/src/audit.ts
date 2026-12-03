import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { findSecrets } from '@kaynooo/cli-env/mask'
import { badUsage, bar, formatAge, formatPercent, MASK, maskText, role, section, stateHome, table, textWidth } from '@kaynooo/cli-kit'
import { parseCommand, splitCommand } from '@kaynooo/cli-kit/shell'

export type AuditSource = 'check' | 'hook'
export type AuditAction = 'block' | 'rewrite'

export interface AuditEvent {
  ts: string
  source: AuditSource
  action: AuditAction
  rule: string
  program: string | null
  command: string
  cwd: string
}

export interface AuditFilter {
  rule?: string | undefined
  action?: AuditAction | undefined
  since?: number | undefined
}

export interface RankedCount {
  name: string
  count: number
}

export interface AuditStats {
  total: number
  blocks: number
  rewrites: number
  bySource: { check: number, hook: number }
  topRules: RankedCount[]
  topPrograms: RankedCount[]
}

// Cap before trimming events.jsonl to the newest half of lines so the audit log stays bounded.
export const MAX_AUDIT_BYTES = 5 * 1024 * 1024

const TOP = 10

const RELATIVE_DURATION = /^(?:\d+(?:\.\d+)?(?:ms|min|[smhdw]))+$/
const RELATIVE_PART = /(\d+(?:\.\d+)?)(ms|min|[smhdw])/g
const SINCE_UNITS = {
  ms: 1,
  s: 1000,
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
} as const
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

export function auditLogPath(env: Record<string, string | undefined> = process.env): string {
  return join(stateHome(env), 'guard', 'events.jsonl')
}

export function isAuditEnabled(configLog = true, env: Record<string, string | undefined> = process.env): boolean {
  if (!configLog)
    return false

  const off = env.KAYNOOO_GUARD_NO_LOG

  return off === undefined || off === '' || off === '0'
}

// Masks every secret before anything lands on disk, wholly rather than with ev's hint: `maskText` first takes private keys spanning lines, then each line's keyed values, flags, pairs and tokens.
export function redactCommand(command: string): string {
  return maskText(command).split('\n').map(maskSecrets).join('\n')
}

function maskSecrets(line: string): string {
  let out = line

  for (const { start, end } of findSecrets(line, undefined, { command: true }).reverse())
    out = out.slice(0, start) + MASK + out.slice(end)

  return out
}

// Extracts the main program name from a shell command, skipping leading `cd` steps and wrappers (`env`, `sudo`, etc.).
export function extractProgram(command: string): string | null {
  const pieces = splitCommand(command)
  let fallback: string | null = null

  for (const piece of pieces) {
    const program = parseCommand(piece.command).program

    if (program === '')
      continue

    if (fallback === null)
      fallback = program

    if (program !== 'cd')
      return program
  }

  return fallback
}

// Keeps the newest half of lines once the log passes `maxBytes`, best effort and atomic via rename.
function trimAuditLog(path: string, maxBytes: number): void {
  const info = statSync(path, { throwIfNoEntry: false })

  if (info === undefined || info.size <= maxBytes)
    return

  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  const kept = `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`
  const temp = `${path}.${process.pid}.tmp`

  writeFileSync(temp, kept, { mode: 0o600 })
  renameSync(temp, path)
}

export interface RecordAuditOptions {
  path?: string
  enabled?: boolean
  env?: Record<string, string | undefined>
  maxBytes?: number
}

// Appends one redacted JSONL audit event, silently ignoring I/O errors so logging never breaks a hook or check.
export function recordAuditEvent(event: Omit<AuditEvent, 'ts'> & { ts?: string }, options: RecordAuditOptions = {}): void {
  const env = options.env ?? process.env

  if (!isAuditEnabled(options.enabled ?? true, env))
    return

  const entry: AuditEvent = {
    ts: event.ts ?? new Date().toISOString(),
    source: event.source,
    action: event.action,
    rule: event.rule,
    program: event.program,
    command: redactCommand(event.command),
    cwd: event.cwd,
  }

  try {
    const path = options.path ?? auditLogPath(env)

    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    trimAuditLog(path, options.maxBytes ?? MAX_AUDIT_BYTES)
  }
  catch {
    // Logging is best effort: never break a hook or check on disk failure.
  }
}

// Parses a relative duration (`30m`, `2h`, `7d`, `1w`, `1h30m`) or ISO date into epoch ms; exits 2 on invalid input.
export function parseSince(value: string, now = Date.now()): number {
  const trimmed = value.trim()

  if (RELATIVE_DURATION.test(trimmed)) {
    let ms = 0

    for (const [, amount, unit] of trimmed.matchAll(RELATIVE_PART))
      ms += Number(amount) * SINCE_UNITS[unit as keyof typeof SINCE_UNITS]

    if (ms > 0 && Number.isFinite(ms))
      return now - ms
  }

  const isoMatch = ISO_DATE.exec(trimmed)

  if (isoMatch !== null) {
    const year = Number(isoMatch[1])
    const month = Number(isoMatch[2])
    const day = Number(isoMatch[3])
    const parsed = Date.parse(trimmed)
    const check = new Date(Date.UTC(year, month - 1, day))

    if (!Number.isNaN(parsed) && check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day)
      return parsed
  }

  badUsage(`--since takes a duration such as 30m, 2h, 7d, 1w or an ISO date (2026-01-15), not ${value}`)
}

function isAuditEvent(value: unknown): value is AuditEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false

  const obj = value as Record<string, unknown>

  return typeof obj.ts === 'string'
    && (obj.source === 'check' || obj.source === 'hook')
    && (obj.action === 'block' || obj.action === 'rewrite')
    && typeof obj.rule === 'string'
    && (typeof obj.program === 'string' || obj.program === null)
    && typeof obj.command === 'string'
    && typeof obj.cwd === 'string'
}

export async function readAuditEvents(path = auditLogPath(), filter: AuditFilter = {}): Promise<AuditEvent[]> {
  const file = Bun.file(path)

  if (!await file.exists())
    return []

  const events: AuditEvent[] = []

  for (const line of (await file.text()).split('\n')) {
    if (line.trim() === '')
      continue

    try {
      const parsed: unknown = JSON.parse(line)

      if (!isAuditEvent(parsed))
        continue

      if (filter.since !== undefined) {
        const at = Date.parse(parsed.ts)

        if (Number.isNaN(at) || at < filter.since)
          continue
      }

      if (filter.rule !== undefined && parsed.rule !== filter.rule)
        continue

      if (filter.action !== undefined && parsed.action !== filter.action)
        continue

      events.push(parsed)
    }
    catch {
      // Ignore malformed lines so a partial write never breaks reading.
    }
  }

  return events
}

function rankCounts(counts: ReadonlyMap<string, number>): RankedCount[] {
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

export function summarizeAuditEvents(events: readonly AuditEvent[]): AuditStats {
  let blocks = 0
  let rewrites = 0
  let checkCount = 0
  let hookCount = 0
  const rules = new Map<string, number>()
  const programs = new Map<string, number>()

  for (const event of events) {
    if (event.action === 'block')
      blocks++
    else
      rewrites++

    if (event.source === 'check')
      checkCount++
    else
      hookCount++

    rules.set(event.rule, (rules.get(event.rule) ?? 0) + 1)

    if (event.action === 'block' && event.program !== null && event.program !== '')
      programs.set(event.program, (programs.get(event.program) ?? 0) + 1)
  }

  return {
    total: events.length,
    blocks,
    rewrites,
    bySource: { check: checkCount, hook: hookCount },
    topRules: rankCounts(rules),
    topPrograms: rankCounts(programs),
  }
}

export function renderAuditLog(events: readonly AuditEvent[], stream: { isTTY?: boolean, columns?: number } = process.stdout, now = Date.now()): string {
  if (events.length === 0)
    return 'no guard events recorded'

  const rows = [
    ['time', 'source', 'action', 'rule', 'program', 'command'],
    ...events.map(event => [
      formatAge(event.ts, now),
      event.source,
      role(event.action === 'block' ? 'problem' : 'warn', stream)(event.action),
      role('id', stream)(event.rule),
      event.program ?? '-',
      event.command,
    ]),
  ]

  return table(rows, { header: true, cellWidth: 80, ...(stream.columns === undefined ? {} : { fit: stream.columns }), stream })
}

function renderRankedBars(rows: readonly RankedCount[], stream: { isTTY?: boolean }, max = TOP): string {
  const shown = rows.slice(0, max)
  const largest = Math.max(0, ...shown.map(row => row.count))
  const labelWidth = Math.max(0, ...shown.map(row => textWidth(row.name)))
  const countWidth = Math.max(0, ...shown.map(row => String(row.count).length))

  return shown.map(({ name, count }) => {
    const ratio = largest === 0 ? 0 : count / largest
    const labelPad = ' '.repeat(labelWidth - textWidth(name))
    const countPad = ' '.repeat(countWidth - String(count).length)

    return `  ${name}${labelPad}  ${bar(ratio, { width: 20, stream })}  ${countPad}${count}`
  }).join('\n')
}

export function renderAuditStats(stats: AuditStats, stream: { isTTY?: boolean, columns?: number } = process.stdout): string {
  if (stats.total === 0)
    return 'no guard events recorded'

  const blocksRatio = stats.blocks / stats.total
  const rewritesRatio = stats.rewrites / stats.total
  const countWidth = Math.max(String(stats.blocks).length, String(stats.rewrites).length)
  const lines = [
    `${stats.total} events (${stats.blocks} blocked, ${stats.rewrites} rewritten; ${stats.bySource.hook} hook, ${stats.bySource.check} check)`,
    `  blocked    ${bar(blocksRatio, { width: 20, stream })}  ${String(stats.blocks).padStart(countWidth)} (${formatPercent(blocksRatio)})`,
    `  rewritten  ${bar(rewritesRatio, { width: 20, stream })}  ${String(stats.rewrites).padStart(countWidth)} (${formatPercent(rewritesRatio)})`,
  ]

  if (stats.topRules.length > 0) {
    const shown = stats.topRules.slice(0, TOP)

    lines.push('', section('top rules', shown.length, stream), renderRankedBars(shown, stream))
  }

  if (stats.topPrograms.length > 0) {
    const shown = stats.topPrograms.slice(0, TOP)

    lines.push('', section('top blocked programs', shown.length, stream), renderRankedBars(shown, stream))
  }

  return lines.join('\n')
}
