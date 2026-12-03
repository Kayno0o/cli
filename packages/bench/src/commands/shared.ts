import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { badUsage, fail } from '@kaynooo/cli-kit'

const PERCENT_PATTERN = /^\d+(?:\.\d+)?%?$/

export function parsePercent(value: string | undefined, name: string, fallback?: number): number | undefined {
  if (value === undefined)
    return fallback

  const trimmed = value.trim()

  if (!PERCENT_PATTERN.test(trimmed))
    badUsage(`--${name} takes a non-negative percentage (e.g. 5 or 10%), not ${value}`)

  const parsed = Number(trimmed.endsWith('%') ? trimmed.slice(0, -1) : trimmed)

  if (!Number.isFinite(parsed) || parsed < 0)
    badUsage(`--${name} takes a non-negative percentage, not ${value}`)

  return parsed
}

export function parseHeaders(raw: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {}

  for (const item of raw) {
    const colon = item.indexOf(':')

    if (colon <= 0)
      badUsage(`--header must be "Name: Value", not ${item}`)

    const key = item.slice(0, colon).trim()
    const val = item.slice(colon + 1).trim()

    if (key === '')
      badUsage(`--header must have a non-empty name, not ${item}`)

    headers[key] = val
  }

  return headers
}

export function saveJsonReport(path: string, data: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  }
  catch (error) {
    fail(`could not write ${path}: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
}
