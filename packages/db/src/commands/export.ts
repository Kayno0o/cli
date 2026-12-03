import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fail, parse } from '@kaynooo/cli-kit'
import { connectionOptions, EXITS, HOSTS_NOTE, outputOptions, rowLimit, statementTimeout, unmaskSet } from '../args'
import { inspect } from '../guard'
import { render, shape } from '../output'
import { connectionUrl, fetchRows, isSqliteTarget, withReadSession } from '../run'
import { detectLatestColumn, sampleSql } from './table'

export const EXPORT_FORMATS = ['csv', 'jsonl', 'json'] as const
export type ExportFormat = typeof EXPORT_FORMATS[number]

const exportOptions = {
  ...connectionOptions,
  rows: { type: 'string', short: 'n', aliases: ['limit'], description: 'export at most this many rows (all matching rows by default), 0 for none' },
  format: { type: 'string', choices: EXPORT_FORMATS, description: 'output format: csv (default), jsonl, or json' },
  out: { type: 'string', short: 'o', description: 'write the export to this file instead of stdout' },
  where: { type: 'string', short: 'w', description: 'only export rows matching this SQL condition' },
  latest: { type: 'boolean', short: 'L', description: 'order newest rows first (auto-detects created_at/updated_at/timestamp/id)', conflicts: ['order'] },
  order: { type: 'string', description: 'sort by "<column>" or "<column> asc|desc"', conflicts: ['latest'] },
  unmask: outputOptions.unmask,
} as const

export async function exportTable(args: string[]): Promise<number> {
  const usage = `db export [sqlite-file] <table> [--format csv|jsonl|json] [--out <file>] [-n <rows>] [--latest | --order "<col> [asc|desc]"] [--where <sql>] [--unmask <cols>]

Exports rows of a table (\`schema.table\` to pick a schema) as RFC 4180 CSV (default), JSON Lines, or a JSON array, to stdout or --out <file>.
Sensitive columns (emails, phones, tokens, passwords...) are always masked by default; pass --unmask <cols> to selectively reveal specific columns.

${HOSTS_NOTE}`

  const { values, positionals } = parse(args, usage, exportOptions, { exits: EXITS })
  let file = values.file
  let rest = positionals

  // Support `db export ./app.db users` shorthand alongside `-f ./app.db`.
  if (file === undefined && rest.length >= 2 && isSqliteTarget(rest[0] ?? '')) {
    file = rest[0]
    rest = rest.slice(1)
  }

  const [target, ...extra] = rest

  if (target === undefined || extra.length > 0)
    fail('db export takes one table name')

  const format: ExportFormat = values.format ?? 'csv'
  const limit = rowLimit(values, Number.POSITIVE_INFINITY)
  const unmask = unmaskSet(values.unmask)
  const url = await connectionUrl({ ...values, file })

  const rows = await withReadSession(url, async (tx, dialect) => {
    let order = values.order

    if (values.latest === true) {
      const col = await detectLatestColumn(tx, dialect, target)

      if (col !== undefined)
        order = `${col} desc`
    }

    const sql = sampleSql(target, dialect, limit, values.where, order)
    const verdict = inspect(sql, dialect)

    if (verdict.reasons.length > 0 || verdict.statements > 1)
      fail(`not a plain read: ${verdict.reasons.join('; ') || 'one statement at a time'}`)

    return [...await fetchRows(tx, dialect, sql, [], limit)]
  }, undefined, statementTimeout(values))

  // Masking stays enforced on exports (no --raw); selective --unmask still works for explicit columns.
  const shown = shape(rows, limit, false, false, unmask)
  const rendered = render(shown, false, format, { maskHint: '' })

  if (values.out !== undefined) {
    const outPath = resolve(values.out)

    try {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, rendered === '' ? '' : `${rendered}\n`, 'utf8')
    }
    catch (error) {
      fail(`could not write ${values.out}: ${error instanceof Error ? error.message : String(error)}`, 1)
    }

    console.log(`exported ${shown.rows.length} ${shown.rows.length === 1 ? 'row' : 'rows'} (${format}) to ${values.out}`)

    return 0
  }

  if (rendered !== '')
    console.log(rendered)

  return 0
}
