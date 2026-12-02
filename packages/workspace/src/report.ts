import type { AdvisoryRow, Severity } from '@kaynooo/cli-kit'
import { isIgnored, severityRank } from '@kaynooo/cli-kit'
import { fixedVersionFromRange } from '@kaynooo/cli-kit/audit'

export { SEVERITIES } from '@kaynooo/cli-kit'
export type { Severity } from '@kaynooo/cli-kit'

/** What `bun audit --json` lists per package. */
export interface Advisory {
  id: number
  url: string
  title: string
  severity: Severity
  vulnerable_versions: string
}

export interface Finding {
  package: string
  /** The worst of its advisories. */
  severity: Severity
  advisories: AdvisoryRow[]
  /** Whether the package is needed by a production dependency, else only by development ones. */
  scope: 'prod' | 'dev'
  /** Whether the repository's own package.json asks for the package, rather than a dependency of one. */
  direct: boolean
  /** The packages the repository asks for that lead to this one, empty when it asks for it itself or the lockfile cannot say; upgrading one of them is how a dependency's advisory gets fixed. */
  via: string[]
  /** The lowest version past every advisory, undefined when a range names no fixed version. */
  fix: string | undefined
}

const GHSA = /GHSA-[\w-]+$/

/** The output of `bun audit --json`: undefined when it is no object of advisories. */
export function parseAudit(text: string): Record<string, Advisory[]> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)

    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, Advisory[]> : undefined
  }
  catch {
    return undefined
  }
}

/** The version past every advisory at once, undefined when one of them names none. */
export function fixFor(advisories: Advisory[]): string | undefined {
  const fixes = advisories.map(advisory => fixedVersionFromRange(advisory.vulnerable_versions))

  if (fixes.length === 0 || fixes.includes(undefined))
    return undefined

  return (fixes as string[]).reduce((highest, fix) => Bun.semver.order(fix, highest) > 0 ? fix : highest)
}

/** The audit as one finding per package, the worst first; `reaching` holds the names the production audit lists and `direct` the ones package.json asks for. */
export function findingsOf(audit: Record<string, Advisory[]>, reaching: ReadonlySet<string>, direct: ReadonlySet<string>, level: Severity, ignore: readonly string[] = [], via: ReadonlyMap<string, string[]> = new Map()): Finding[] {
  const found: Finding[] = []

  for (const [name, all] of Object.entries(audit)) {
    const kept = all.filter(advisory => severityRank(advisory.severity) >= severityRank(level) && !isIgnored({ id: advisory.id, ghsa: GHSA.exec(advisory.url)?.[0] }, ignore))

    if (kept.length === 0)
      continue

    const advisories = kept.map((advisory): AdvisoryRow => ({ id: advisory.id, ghsa: GHSA.exec(advisory.url)?.[0], url: advisory.url, title: advisory.title, severity: advisory.severity, fixed: fixedVersionFromRange(advisory.vulnerable_versions) }))

    found.push({
      package: name,
      severity: advisories.reduce((worst, advisory) => severityRank(advisory.severity) > severityRank(worst) ? advisory.severity : worst, advisories[0]!.severity),
      advisories,
      scope: reaching.has(name) ? 'prod' : 'dev',
      direct: direct.has(name),
      via: direct.has(name) ? [] : via.get(name) ?? [],
      fix: fixFor(kept),
    })
  }

  return found.toSorted((a, b) => severityRank(b.severity) - severityRank(a.severity) || Number(b.scope === 'prod') - Number(a.scope === 'prod') || a.package.localeCompare(b.package))
}
