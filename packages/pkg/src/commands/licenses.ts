import type { ExitRow } from '@kaynooo/cli-kit'
import type { AuditedLicense, LicenseReport } from '../licenses'
import { resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printJson, role, table, writeErr } from '@kaynooo/cli-kit'
import { loadSettings } from '../config'
import { auditLicenses, hasLicenseSource, scanInstalledLicenses } from '../licenses'
import { nearestFolder } from '../root'

const usage = `pkg licenses [dir]

Audits licences of installed dependencies (reading node_modules, package-lock.json, composer.lock, Cargo.lock or uv.lock), checks them against the configured allowlist (from .pkgrc.json / config and --allow), summarizes counts and flags disallowed, missing and copyleft licences. Cargo licences are read from vendor/ or the cargo registry ($CARGO_HOME, else ~/.cargo) and PyPI ones from .venv; a package whose sources are not on this machine shows as "not installed" and does not fail --fail-on-disallowed.`

const EXITS: ExitRow[] = [
  [0, 'it listed the licences (and none failed --fail-on-disallowed)'],
  [1, '--fail-on-disallowed found a disallowed or missing licence'],
  [2, 'no node_modules or lockfile found, unreadable config or lockfile, or a usage error'],
]

const options = {
  'allow': { type: 'string', multiple: true, description: 'comma-separated additional allowed SPDX licences, repeatable' },
  'fail-on-disallowed': { type: 'boolean', description: 'exit 1 if any disallowed or missing licence is found' },
  'json': jsonOption('{total, allowlist, summary, flagged, packages}'),
} as const

function parseAllowList(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined || raw.length === 0)
    return undefined

  const items = raw.flatMap(entry => entry.split(',').map(part => part.trim()).filter(part => part !== ''))

  if (items.length === 0)
    badUsage('--allow needs at least one licence id')

  return [...new Set(items)]
}

function flagsFor(entry: { disallowed: boolean, missing: boolean, copyleft: boolean }): string[] {
  const tags: string[] = []

  if (entry.disallowed)
    tags.push('disallowed')

  if (entry.missing)
    tags.push('missing')

  if (entry.copyleft)
    tags.push('copyleft')

  return tags
}

export function renderLicenses(report: LicenseReport, stream: { isTTY?: boolean } = process.stdout, env: Record<string, string | undefined> = process.env): string {
  const id = role('id', stream, env)
  const label = role('label', stream, env)
  const warning = role('warn', stream, env)
  const problem = role('problem', stream, env)

  if (report.total === 0)
    return 'no installed packages found'

  const paintFlags = (entry: { disallowed: boolean, missing: boolean, copyleft: boolean }): string => {
    const tags = flagsFor(entry)

    return tags.length === 0 ? '' : (entry.disallowed || entry.missing ? problem : warning)(tags.join(', '))
  }

  const sections: string[] = []
  const summaryRows = report.summary.map(row => [row.license, String(row.count), paintFlags(row)])

  sections.push(table([['LICENSE', 'COUNT', 'FLAGS'], ...summaryRows], { header: true }))

  if (report.flagged.length > 0) {
    const flaggedRows = report.flagged.map((pkg: AuditedLicense) => [
      id(`${pkg.name}@${pkg.version}`),
      pkg.missing ? '(missing)' : pkg.license!,
      paintFlags(pkg),
    ])

    sections.push(`${label('Flagged packages:')}\n${table([['PACKAGE', 'LICENSE', 'REASON'], ...flaggedRows], { header: true })}`)
  }

  const disallowedCount = report.packages.filter(pkg => pkg.disallowed).length
  const missingCount = report.packages.filter(pkg => pkg.missing).length
  const copyleftCount = report.packages.filter(pkg => pkg.copyleft).length
  const notInstalledCount = report.packages.filter(pkg => pkg.notInstalled).length
  const parts = [`${report.total} packages`, `${report.summary.length} licence${report.summary.length === 1 ? '' : 's'}`]

  if (notInstalledCount > 0)
    parts.push(`${notInstalledCount} not installed`)

  if (disallowedCount > 0)
    parts.push(problem(`${disallowedCount} disallowed`))

  if (missingCount > 0)
    parts.push(problem(`${missingCount} missing`))

  if (copyleftCount > 0)
    parts.push(warning(`${copyleftCount} copyleft`))

  sections.push(parts.join(', '))

  return sections.join('\n\n')
}

export async function licenses(args: string[]): Promise<number> {
  const { values, positionals: [askedDir] } = parse(args, usage, options, {
    positionals: ['[dir]'],
    exits: EXITS,
    examples: ['pkg licenses', ['pkg licenses --allow MIT,Apache-2.0 --fail-on-disallowed', 'fail CI when a dependency uses another licence']],
  })
  const extraAllow = parseAllowList(values.allow)
  const from = resolve(askedDir ?? process.cwd())
  const dir = nearestFolder(from, hasLicenseSource)

  if (dir === undefined)
    fail(`no node_modules or supported lockfile in ${from} or above`)

  if (dir !== from)
    writeErr(`using dependencies in ${dir}`)

  const settings = await loadSettings(dir)
  const allowlist = settings.licenses !== undefined || extraAllow !== undefined
    ? [...new Set([...settings.licenses ?? [], ...extraAllow ?? []])]
    : undefined
  const installed = scanInstalledLicenses(dir)
  const report = auditLicenses(installed, allowlist)

  if (values.json === true)
    printJson(report)
  else
    console.log(renderLicenses(report))

  return values['fail-on-disallowed'] === true && report.packages.some(pkg => pkg.disallowed || pkg.missing) ? 1 : 0
}
