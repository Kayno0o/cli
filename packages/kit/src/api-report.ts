import process from 'node:process'
import { failureOf, runCommand } from './process'

export interface ApiChange {
  entry: string
  name: string
  kind: 'removed' | 'added' | 'changed'
  breaking: boolean
  before?: string
  after?: string
  reasons: string[]
  // A check the compiler could not run: it may break code, unknown which way.
  unchecked?: true
}

export interface ApiReport {
  name: string
  from: string
  to: string
  level: 'major' | 'minor' | 'patch'
  breaking: number
  untyped?: boolean
  changes: ApiChange[]
}

export const API_HINT = 'api bin not found, API changes not checked: bun install -g @kaynooo/cli-api'

export function hasApi(): boolean {
  return Bun.which('api', { PATH: process.env.PATH ?? '' }) !== null
}

function isReport(value: unknown): value is ApiReport {
  return typeof value === 'object' && value !== null && typeof (value as ApiReport).name === 'string' && Array.isArray((value as ApiReport).changes)
}

// Runs the `api` bin: undefined when it is not installed, else its report (exit 0 or 1) or why there is none.
export async function runApi(args: string[], cwd: string): Promise<ApiReport | { error: string } | undefined> {
  const bin = Bun.which('api', { PATH: process.env.PATH ?? '' })

  if (bin === null)
    return undefined

  const ran = await runCommand([bin, ...args], { cwd })

  if (ran.code !== 0 && ran.code !== 1)
    return { error: failureOf(ran) }

  try {
    const parsed: unknown = JSON.parse(ran.stdout)

    if (isReport(parsed))
      return parsed
  }
  catch {}

  const error = failureOf(ran)

  return { error: error === `exit ${ran.code}` ? 'api printed no report' : error }
}

// One change as a line: its entry point when not the main one, then why.
export function apiChangeLine(change: ApiChange): string {
  const entry = change.entry === '.' ? '' : `${change.entry} `

  return `${entry}${change.name}: ${change.reasons.length > 0 ? change.reasons.join('; ') : change.kind}`
}
