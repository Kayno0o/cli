import { Buffer } from 'node:buffer'
import { maskLine } from '@kaynooo/cli-env/mask'
import { Redactor } from '@kaynooo/cli-env/redactor'
import { formatSeconds, stripAnsi, truncate } from '@kaynooo/cli-kit'

export interface UnitInfo {
  unit: string
  load: string
  active: string
  sub: string
  description: string
}

export interface UnitDetail {
  unit: string
  description: string
  load: string
  active: string
  sub: string
  unitFileState: string
  mainPid: number | undefined
  memoryBytes: number | undefined
  cpuNsec: number | undefined
  activeSince: string | undefined
  uptimeSeconds: number | undefined
  fragmentPath: string | undefined
  execStart: string | undefined
  restarts: number
  result: string | undefined
  exitCode: number | undefined
  tasks: number | undefined
  triggeredBy: string | undefined
}

export interface TimerInfo {
  unit: string
  activates: string
  next: string
  left: string
  last: string
  passed: string
  nextTimestampUs: number | undefined
  lastTimestampUs: number | undefined
}

export interface JournalEntry {
  timestamp: string
  unit: string
  priority: number | undefined
  priorityName: string
  pid: number | undefined
  identifier: string
  message: string
}

export interface ErrorLine {
  line: string
  count: number
}

const LEADING_BULLET = /^[●×*]\s+/
const UNIT_LINE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S.*))?$/
const UNITS_FOOTER = /^\d+ loaded units/
const ISO_LIKE_DATE = /(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/
const BLANK_LINES = /\n{2,}/
const LOCAL_STAMP: Intl.DateTimeFormatOptions = { weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }
const MULTI_SPACE = / {2,}/
const TIMERS_FOOTER = /^\d+ timers listed/
const UINT64_MAX = '18446744073709551615'
const EXEC_ARGV = /argv\[\]=([^;]+)/
const EXEC_PATH = /path=([^;\s]+)/
const TRAILING_NEWLINE = /\n$/

const PRIORITY_NAMES: Record<number, string> = {
  0: 'emerg',
  1: 'alert',
  2: 'crit',
  3: 'err',
  4: 'warning',
  5: 'notice',
  6: 'info',
  7: 'debug',
}

const TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}[/-][A-Za-z]{3}[/-]\d{4}:\d{2}:\d{2}:\d{2}(?: [+-]\d{4})?|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?/g
const IDENTIFIER_PATTERN = /\b(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|0x[\da-f]+|[\da-f]{12,})\b/gi
const NUMBER_PATTERN = /\d+/g
const LEADING_BRACKETS = /^(?:\[\s*\]|\s)+/

const MAX_ERROR_WIDTH = 220

export const COMPACT_TIMESPAN = /^(?:\d+(?:ms|us|[smhdw]|sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days|week|weeks))+$/i

/** Normalizes compact relative timespans like `1h` or `15m` into systemd's `-1h` form. */
export function normalizeSince(value: string): string {
  const trimmed = value.trim()

  if (trimmed === '')
    return trimmed

  return COMPACT_TIMESPAN.test(trimmed) ? `-${trimmed}` : trimmed
}

/** Parses `systemctl list-units` output in either `--output=json` or plain tabular format. */
export function parseUnits(output: string): UnitInfo[] {
  const trimmed = output.trim()

  if (trimmed === '')
    return []

  if (trimmed.startsWith('[')) {
    const raw = JSON.parse(trimmed) as Record<string, unknown>[]

    return raw.map(row => ({
      unit: String(row.unit ?? ''),
      load: String(row.load ?? ''),
      active: String(row.active ?? ''),
      sub: String(row.sub ?? ''),
      description: maskLine(String(row.description ?? '')),
    })).filter(unit => unit.unit !== '')
  }

  const units: UnitInfo[] = []

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim().replace(LEADING_BULLET, '')

    if (line === '' || line.startsWith('UNIT ') || line.startsWith('LOAD ') || UNITS_FOOTER.test(line))
      continue

    const match = UNIT_LINE.exec(line)

    if (match === null)
      continue

    units.push({
      unit: match[1]!,
      load: match[2]!,
      active: match[3]!,
      sub: match[4]!,
      description: maskLine((match[5] ?? '').trim()),
    })
  }

  return units
}

function parseOptionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value === '' || value === '[not set]' || value === UINT64_MAX || value === 'infinity')
    return undefined

  const parsed = Number(value)

  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parseNonZeroPid(value: string | undefined): number | undefined {
  const parsed = parseOptionalInt(value)

  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

function parseExecStart(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '')
    return undefined

  const argvMatch = EXEC_ARGV.exec(raw)

  if (argvMatch?.[1] !== undefined)
    return argvMatch[1].trim()

  const pathMatch = EXEC_PATH.exec(raw)

  return pathMatch?.[1] !== undefined ? pathMatch[1].trim() : raw.trim()
}

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '' || raw === 'n/a')
    return undefined

  const trimmed = raw.trim()

  if (trimmed.startsWith('@')) {
    const seconds = Number(trimmed.slice(1))

    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
  }

  const direct = Date.parse(trimmed)

  if (!Number.isNaN(direct))
    return direct

  // Handle systemd dates with non-standard timezone abbreviations like "Wed 2026-12-02 18:10:00 CET".
  const isoLike = ISO_LIKE_DATE.exec(trimmed)

  if (isoLike !== null) {
    const fallback = Date.parse(`${isoLike[1]}T${isoLike[2]}`)

    if (!Number.isNaN(fallback))
      return fallback
  }

  return undefined
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined
}

/** Parses one `systemctl show` property block into a structured `UnitDetail`. */
export function parseShow(output: string, nowMs = Date.now()): UnitDetail {
  const props = new Map<string, string>()

  for (const line of output.split('\n')) {
    const sep = line.indexOf('=')

    if (sep <= 0)
      continue

    const key = line.slice(0, sep).trim()
    const val = line.slice(sep + 1)

    props.set(key, key === 'ExecStart' && props.has(key) ? `${props.get(key)} ; ${val}` : val)
  }

  const active = props.get('ActiveState') ?? ''
  const activeSinceRaw = nonEmpty(props.get('ActiveEnterTimestamp'))
  const activeStartMs = active === 'active' || active === 'reloading'
    ? parseTimestampMs(activeSinceRaw)
    : undefined
  const uptimeSeconds = activeStartMs !== undefined
    ? Math.max(0, Math.floor((nowMs - activeStartMs) / 1000))
    : undefined
  const execStartRaw = parseExecStart(props.get('ExecStart'))
  const rawExit = props.get('ExecMainStatus')
  const exitCode = rawExit !== undefined && rawExit !== '' && Number.isFinite(Number(rawExit))
    ? Number(rawExit)
    : undefined

  return {
    unit: props.get('Id') ?? '',
    description: maskLine(props.get('Description') ?? ''),
    load: props.get('LoadState') ?? '',
    active,
    sub: props.get('SubState') ?? '',
    unitFileState: props.get('UnitFileState') ?? '',
    mainPid: parseNonZeroPid(props.get('MainPID')),
    memoryBytes: parseOptionalInt(props.get('MemoryCurrent')),
    cpuNsec: parseOptionalInt(props.get('CPUUsageNSec')),
    activeSince: activeSinceRaw,
    uptimeSeconds,
    fragmentPath: nonEmpty(props.get('FragmentPath')),
    execStart: execStartRaw === undefined ? undefined : maskLine(execStartRaw),
    restarts: parseOptionalInt(props.get('NRestarts')) ?? 0,
    result: nonEmpty(props.get('Result')),
    exitCode,
    tasks: parseOptionalInt(props.get('TasksCurrent')),
    triggeredBy: nonEmpty(props.get('TriggeredBy')),
  }
}

/** Parses `systemctl show` output containing one or more units separated by blank lines. */
export function parseShowMulti(output: string, nowMs = Date.now()): UnitDetail[] {
  const trimmed = output.trim()

  if (trimmed === '')
    return []

  return trimmed
    .split(BLANK_LINES)
    .map(block => parseShow(block, nowMs))
    .filter(detail => detail.unit !== '')
}

// Local time as systemctl prints it (`Thu 2026-12-03 14:36:00 CET`); en-GB names the zone CET or UTC where en-US says GMT+1.
function formatEpochUs(us: number | undefined): string {
  if (us === undefined || !Number.isFinite(us) || us <= 0)
    return '-'

  const date = new Date(Math.floor(us / 1000))

  if (Number.isNaN(date.getTime()))
    return '-'

  const part = Object.fromEntries(new Intl.DateTimeFormat('en-GB', LOCAL_STAMP).formatToParts(date).map(({ type, value }) => [type, value]))

  return `${part.weekday} ${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}:${part.second} ${part.timeZoneName}`
}

function formatRelativeUs(us: number | undefined, suffix: 'left' | 'ago'): string {
  if (us === undefined || !Number.isFinite(us) || us < 0)
    return '-'

  return `${formatSeconds(Math.floor(us / 1_000_000))} ${suffix}`
}

function toOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

const TIMER_STAMP = '[A-Z][a-z]{2}\\s+\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\s+\\S+)?|-|n/a'
const TIMER_REL = '\\S+(?:\\s+\\S+)*?\\s+(?:left|ago)|-|n/a'
const TIMER_LINE = new RegExp(`^(${TIMER_STAMP})\\s+(${TIMER_REL})\\s+(${TIMER_STAMP})\\s+(${TIMER_REL})\\s+(\\S+)\\s+(\\S+)$`)

function parseTimerLine(line: string): TimerInfo | undefined {
  const matched = TIMER_LINE.exec(line)

  if (matched !== null) {
    return {
      unit: matched[5]!,
      activates: matched[6]!,
      next: matched[1]!,
      left: matched[2]!,
      last: matched[3]!,
      passed: matched[4]!,
      nextTimestampUs: undefined,
      lastTimestampUs: undefined,
    }
  }

  const columns = line.split(MULTI_SPACE)

  if (columns.length >= 6) {
    const [next, left, last, passed, unit, activates] = columns

    return {
      unit: unit!.trim(),
      activates: activates!.trim() || '-',
      next: next!.trim() || '-',
      left: left!.trim() || '-',
      last: last!.trim() || '-',
      passed: passed!.trim() || '-',
      nextTimestampUs: undefined,
      lastTimestampUs: undefined,
    }
  }

  return undefined
}

/** Parses `systemctl list-timers` output in either `--output=json` or plain tabular format. */
export function parseTimers(output: string, nowMs = Date.now()): TimerInfo[] {
  const trimmed = output.trim()

  if (trimmed === '')
    return []

  if (trimmed.startsWith('[')) {
    const nowUs = nowMs * 1000
    const rows = JSON.parse(trimmed) as Record<string, unknown>[]

    return rows.map((row) => {
      // systemd 262 prints `left` as the absolute `next` and `passed` as no delta from now, so both come from the timestamps.
      const nextUs = toOptionalNumber(row.next)
      const lastUs = toOptionalNumber(row.last)
      const leftUs = nextUs === undefined ? undefined : Math.max(0, nextUs - nowUs)
      const passedUs = lastUs === undefined ? undefined : Math.max(0, nowUs - lastUs)

      return {
        unit: String(row.unit ?? ''),
        activates: row.activates === null || row.activates === undefined || row.activates === '' ? '-' : String(row.activates),
        next: formatEpochUs(nextUs),
        left: formatRelativeUs(leftUs, 'left'),
        last: formatEpochUs(lastUs),
        passed: formatRelativeUs(passedUs, 'ago'),
        nextTimestampUs: nextUs,
        lastTimestampUs: lastUs,
      }
    }).filter(timer => timer.unit !== '')
  }

  const timers: TimerInfo[] = []

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim()

    if (line === '' || line.startsWith('NEXT ') || TIMERS_FOOTER.test(line) || line.startsWith('Pass --all'))
      continue

    const parsed = parseTimerLine(line)

    if (parsed !== undefined)
      timers.push(parsed)
  }

  return timers
}

function decodeJournalMessage(value: unknown): string {
  if (typeof value === 'string')
    return value

  if (Array.isArray(value))
    return Buffer.from(value.filter((item): item is number => typeof item === 'number')).toString('utf8')

  return value === undefined || value === null ? '' : String(value)
}

/** Parses `journalctl -o json` NDJSON lines into structured `JournalEntry` items. */
export function parseJournalJson(output: string, redact = true): JournalEntry[] {
  const entries: JournalEntry[] = []

  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim()

    if (trimmed === '' || !trimmed.startsWith('{'))
      continue

    let record: Record<string, unknown>

    try {
      record = JSON.parse(trimmed) as Record<string, unknown>
    }
    catch {
      continue
    }

    const rawTimestamp = record.__REALTIME_TIMESTAMP
    const timestampUs = typeof rawTimestamp === 'string' || typeof rawTimestamp === 'number'
      ? Number(rawTimestamp)
      : Number.NaN
    const timestamp = Number.isFinite(timestampUs) && timestampUs > 0
      ? new Date(Math.floor(timestampUs / 1000)).toISOString()
      : ''
    // A line systemd writes about a unit ("Main process exited") comes from init.scope and names its subject in USER_UNIT or UNIT.
    const unit = String(
      record.USER_UNIT
      ?? record.UNIT
      ?? record._SYSTEMD_USER_UNIT
      ?? record._SYSTEMD_UNIT
      ?? '',
    )
    const priorityNum = record.PRIORITY !== undefined ? Number(record.PRIORITY) : Number.NaN
    const priority = Number.isInteger(priorityNum) && priorityNum >= 0 && priorityNum <= 7 ? priorityNum : undefined
    const pidNum = record._PID !== undefined ? Number(record._PID) : Number.NaN
    const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : undefined
    const identifier = String(record.SYSLOG_IDENTIFIER ?? record._COMM ?? '')
    const rawMessage = decodeJournalMessage(record.MESSAGE)
    const message = redact ? redactMessage(rawMessage) : rawMessage

    entries.push({
      timestamp,
      unit,
      priority,
      priorityName: priority === undefined ? '' : (PRIORITY_NAMES[priority] ?? ''),
      pid,
      identifier,
      message,
    })
  }

  return entries
}

// One journal message masked on its own, so a key block left open in one message hides nothing of the next.
function redactMessage(message: string): string {
  const redactor = new Redactor()

  return (redactor.push(`${message}\n`) + redactor.end()).replace(TRAILING_NEWLINE, '')
}

function errorShape(line: string): string {
  return line
    .replace(TIMESTAMP_PATTERN, '')
    .replace(IDENTIFIER_PATTERN, '#')
    .replace(NUMBER_PATTERN, '#')
    .replace(LEADING_BRACKETS, '')
    .trim()
}

/** Deduplicates error lines (collapsing timestamps, UUIDs and numbers), preserving order of latest occurrences. The lines come masked from `parseJournalJson`. */
export function dedupeErrors(lines: readonly string[], limit: number): ErrorLine[] {
  const seen = new Map<string, ErrorLine>()

  for (const raw of lines) {
    const cleaned = stripAnsi(raw).trim()

    if (cleaned === '')
      continue

    const shape = errorShape(cleaned)
    const previous = seen.get(shape)

    seen.delete(shape)
    seen.set(shape, {
      line: truncate(cleaned, MAX_ERROR_WIDTH),
      count: (previous?.count ?? 0) + 1,
    })
  }

  return [...seen.values()].slice(-limit)
}
