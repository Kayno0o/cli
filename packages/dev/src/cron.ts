import process from 'node:process'
import { formatZoned, offsetAt } from './time'

export interface CronSchedule {
  expression: string
  normalized: string
  description: string
  next: { iso: string, local: string, utc: string }[]
}

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const DAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTH_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WHITESPACE = /\s+/
const STEP_SPEC = /^([^/]+)(?:\/(\d+))?$/
const INTEGER = /^\d+$/

interface ParsedField {
  values: Set<number>
  wildcard: boolean
  raw: string
}

function parseAtom(token: string, min: number, max: number, names?: readonly string[], wrapSunday = false): number {
  const upper = token.toUpperCase()

  if (names !== undefined) {
    const idx = names.indexOf(upper)

    if (idx !== -1)
      return min + idx
  }

  if (!INTEGER.test(token))
    throw new Error(`invalid cron token '${token}'`)

  const value = Number(token)
  const upperBound = wrapSunday ? 7 : max

  if (value < min || value > upperBound)
    throw new Error(`cron value ${value} out of range ${min}-${upperBound}`)

  return value
}

function parseField(raw: string, min: number, max: number, names?: readonly string[], wrapSunday = false): ParsedField {
  const values = new Set<number>()

  for (const part of raw.split(',')) {
    const match = STEP_SPEC.exec(part)

    if (match === null)
      throw new Error(`invalid cron field '${raw}'`)

    const [, rangeRaw, stepRaw] = match
    const step = stepRaw === undefined ? 1 : Number(stepRaw)

    if (step < 1)
      throw new Error(`cron step must be positive in '${raw}'`)

    let start = min
    let end = max

    if (rangeRaw !== '*') {
      const dash = rangeRaw!.indexOf('-')

      if (dash === -1) {
        start = parseAtom(rangeRaw!, min, max, names, wrapSunday)

        if (stepRaw === undefined) {
          end = start
        }
        else {
          if (wrapSunday && start === 7)
            start = 0

          end = max
        }
      }
      else {
        const left = rangeRaw!.slice(0, dash)
        const right = rangeRaw!.slice(dash + 1)

        start = parseAtom(left, min, max, names, wrapSunday)
        end = parseAtom(right, min, max, names, wrapSunday)

        if (end < start)
          throw new Error(`cron range ${rangeRaw} is reversed`)
      }
    }

    for (let v = start; v <= end; v += step)
      values.add(wrapSunday && v === 7 ? 0 : v)
  }

  return { values, wildcard: raw === '*', raw }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function describeFields(min: ParsedField, hour: ParsedField, dom: ParsedField, month: ParsedField, dow: ParsedField): string {
  const parts: string[] = []

  if (min.raw === '*' && hour.raw === '*') {
    parts.push('Every minute')
  }
  else if (min.raw.startsWith('*/') && hour.raw === '*') {
    parts.push(`Every ${min.raw.slice(2)} minutes`)
  }
  else if (hour.raw === '*') {
    parts.push(`At minute ${[...min.values].join(', ')} of every hour`)
  }
  else if (hour.raw.startsWith('*/') && min.values.size === 1) {
    parts.push(`Every ${hour.raw.slice(2)} hours at minute ${pad2([...min.values][0]!)}`)
  }
  else if (min.values.size === 1 && hour.values.size === 1) {
    parts.push(`At ${pad2([...hour.values][0]!)}:${pad2([...min.values][0]!)}`)
  }
  else {
    parts.push(`At minute ${min.raw} past hour ${hour.raw}`)
  }

  if (!dom.wildcard)
    parts.push(`on day ${dom.raw} of the month`)

  if (!month.wildcard) {
    const names = [...month.values].sort((a, b) => a - b).map(m => MONTH_FULL[m - 1] ?? String(m))

    parts.push(`in ${names.join(', ')}`)
  }

  if (!dow.wildcard) {
    const sorted = [...dow.values].sort((a, b) => a - b)
    const names = sorted.map(d => DAY_FULL[d] ?? String(d))

    parts.push(`on ${names.join(', ')}`)
  }

  return parts.join(' ')
}

function canonicalField(field: ParsedField): string {
  return field.wildcard ? '*' : [...field.values].sort((a, b) => a - b).join(',')
}

// Maps a wall-clock timestamp (encoded as UTC ms) into a real UTC instant in `timeZone`, returning undefined for non-existent spring-forward gaps.
function resolveWallTime(wallMs: number, timeZone: string, afterUtcMs: number): number | undefined {
  const first = wallMs - offsetAt(wallMs, timeZone)
  const settled = wallMs - offsetAt(first, timeZone)

  if (settled + offsetAt(settled, timeZone) !== wallMs)
    return undefined

  // On a fall-back overlap, prefer the earlier UTC occurrence when it is still strictly after `afterUtcMs`.
  const earlier = wallMs - offsetAt(settled - 7_200_000, timeZone)

  if (earlier < settled && earlier > afterUtcMs && earlier + offsetAt(earlier, timeZone) === wallMs)
    return earlier

  return settled > afterUtcMs ? settled : undefined
}

function nextRunsUtc(canonical: string, count: number, fromUtc: number, maxMs: number, timeZone: string | undefined): number[] {
  const previousTz = process.env.TZ
  const switched = previousTz !== 'UTC'

  if (switched)
    process.env.TZ = 'UTC'

  try {
    const hits: number[] = []

    if (timeZone === undefined || timeZone === 'UTC') {
      let cursor = new Date(fromUtc)

      while (hits.length < count) {
        const hit = Bun.cron.parse(canonical, cursor)

        if (hit === null)
          break

        const ms = hit.getTime()

        if (ms > maxMs)
          break

        hits.push(ms)
        cursor = hit
      }

      return hits
    }

    let wallCursor = fromUtc + offsetAt(fromUtc, timeZone)

    while (hits.length < count) {
      const hitWall = Bun.cron.parse(canonical, new Date(wallCursor))

      if (hitWall === null)
        break

      const hitWallMs = hitWall.getTime()
      const resolved = resolveWallTime(hitWallMs, timeZone, fromUtc)

      wallCursor = hitWallMs

      if (resolved === undefined) {
        if (hitWallMs > maxMs + 86_400_000)
          break

        continue
      }

      if (resolved > maxMs)
        break

      hits.push(resolved)
    }

    return hits
  }
  finally {
    if (switched) {
      if (previousTz === undefined)
        delete process.env.TZ
      else
        process.env.TZ = previousTz
    }
  }
}

export function evaluateCron(expression: string, count = 5, fromMs = Date.now(), timeZone?: string): CronSchedule {
  const trimmed = expression.trim()
  const normalized = MACROS[trimmed.toLowerCase()] ?? trimmed
  const fields = normalized.split(WHITESPACE)

  if (fields.length !== 5)
    throw new Error(`cron expression must have 5 fields (minute hour day month weekday) or a @macro, got '${expression}'`)

  const min = parseField(fields[0]!, 0, 59)
  const hour = parseField(fields[1]!, 0, 23)
  const dom = parseField(fields[2]!, 1, 31)
  const month = parseField(fields[3]!, 1, 12, MONTHS)
  const dow = parseField(fields[4]!, 0, 6, DAYS, true)
  const description = describeFields(min, hour, dom, month, dow)

  if (count <= 0)
    return { expression: trimmed, normalized, description, next: [] }

  const canonical = `${canonicalField(min)} ${canonicalField(hour)} ${canonicalField(dom)} ${canonicalField(month)} ${canonicalField(dow)}`
  const fromUtc = Math.floor(fromMs / 60_000) * 60_000
  const maxMs = fromMs + 4 * 366 * 86_400_000
  const hits = nextRunsUtc(canonical, count, fromUtc, maxMs, timeZone)
  const next = hits.map(ms => ({
    iso: new Date(ms).toISOString(),
    local: formatZoned(ms, timeZone),
    utc: formatZoned(ms, 'UTC'),
  }))

  return { expression: trimmed, normalized, description, next }
}
