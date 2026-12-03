import type { ExitRow } from '@kaynooo/cli-kit'
import { duration, jsonOption, wholeNumber } from '@kaynooo/cli-kit'
import { composeServices } from './compose'

export const DEFAULT_ENV = 'DATABASE_URL'
export const DEFAULT_LIMIT = 20
export const DEFAULT_TIMEOUT_MS = 30_000

// The exit code of a statement handed back instead of run: it would write.
export const WRITE_EXIT = 1

export const EXITS: ExitRow[] = [[0, 'it ran'], [1, 'the database refused it, was unreachable, or the statement would write and was not run'], [2, 'a usage error or a host that is not allowed']]

export const HOSTS_NOTE = 'db connects to a local SQLite file, a local host (localhost, 127.0.0.1, ::1), or a compose service only: any other host is refused (exit 2) unless it is listed under "allowedHosts" in ~/.config/kaynooo-cli/config.jsonc (or db.json).'

export const WRITE_NOTE = 'A write is printed for you to run (exit 1), and runs only on a database whose name ends in _test, checked on the server.'

async function dbServiceCandidates(): Promise<[string, string][]> {
  try {
    return (await composeServices()).filter(service => service.engine !== 'other').map(service => [service.name, service.engine])
  }
  catch {
    return []
  }
}

export const connectionOptions = {
  'file': { type: 'string', short: 'f', description: 'open a local SQLite database file directly (e.g. -f ./app.db)' },
  'env': { type: 'string', short: 'e', description: `environment key holding the connection URL (${DEFAULT_ENV}, postgres://, mysql:// or sqlite://), a compose service's host in it reached from here` },
  'env-file': { type: 'string', description: 'read the connection URL from this .env file instead of process.env' },
  'service': { type: 'string', short: 's', description: 'read the running Postgres, MySQL or MariaDB service of this name in the compose project, credentials from its environment', candidates: dbServiceCandidates },
  'container': { type: 'string', short: 'c', description: 'read the running Postgres, MySQL or MariaDB container of this name, in any compose project or none, credentials from its environment' },
  'database': { type: 'string', short: 'd', description: 'database to read instead of the URL\'s or the service\'s' },
  'timeout': { type: 'string', description: `stop a statement after this long, a duration such as 500ms, 30s or 2m (${DEFAULT_TIMEOUT_MS / 1000}s)` },
} as const

// The statement timeout in milliseconds: --timeout, else the default.
export function statementTimeout(values: { timeout?: string | undefined }): number {
  return Math.ceil(duration(values.timeout, 'timeout', DEFAULT_TIMEOUT_MS))
}

// The rows flag every listing words alike (-n), --limit being the name it had before.
export const rowsOption = { type: 'string', short: 'n', aliases: ['limit'], description: `show at most this many rows, the rest counted (${DEFAULT_LIMIT}), 0 for none` } as const
const rows = rowsOption
const all = { type: 'boolean', description: 'show all rows with no row cap', conflicts: ['rows'] } as const

// The cap a listing shows: --all (uncapped), else -n, else the fallback.
export function rowLimit(values: { rows?: string | undefined, all?: boolean | undefined }, fallback = DEFAULT_LIMIT): number {
  return values.all === true ? Number.POSITIVE_INFINITY : wholeNumber(values.rows, 'rows', fallback, 0)
}

const COMMA = /\s*,\s*/

// Column names selectively unmasked via --unmask col1,col2 (lowercased).
export function unmaskSet(value: string | undefined): Set<string> | undefined {
  if (value === undefined || value.trim() === '')
    return undefined

  const names = value.split(COMMA).map(name => name.trim().toLowerCase()).filter(Boolean)

  return names.length === 0 ? undefined : new Set(names)
}

const format = { type: 'string', choices: ['tsv', 'csv', 'jsonl', 'json', 'vertical'], description: 'print the rows as tab-separated values, CSV (RFC 4180), JSON Lines, JSON array or one `column | value` block per row, cells whole (a table by default)', conflicts: ['json'] } as const

// The catalog commands list names, types and sizes: no column of theirs is masked, so there is no --raw.
export const catalogOptions = {
  rows,
  all,
  json: jsonOption(),
  format,
} as const

export const outputOptions = {
  rows,
  all,
  raw: { type: 'boolean', description: 'show columns masked by default (emails, phones, tokens, password hashes, secret-named keys inside JSON values)' },
  unmask: { type: 'string', description: 'comma-separated column names to show unmasked while keeping other sensitive columns masked' },
  json: jsonOption(),
  format,
} as const
