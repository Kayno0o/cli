import type { ExitRow } from '@kaynooo/cli-kit'
import type { UnusedReport } from '../unused'
import { resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printJson, role, table, writeErr } from '@kaynooo/cli-kit'
import { nearestWith } from '../root'
import { findUnused } from '../unused'

const usage = `pkg unused [dir]

Scans source files, config files and package.json scripts/bin for imports and references, reporting declared dependencies and devDependencies that appear unused as well as undeclared imports.`

const EXITS: ExitRow[] = [
  [0, 'no unused or undeclared dependencies found'],
  [1, 'unused or undeclared dependencies found'],
  [2, 'no package.json found, unreadable manifest or a usage error'],
]

const options = {
  ignore: { type: 'string', multiple: true, description: 'package name or glob to ignore (repeatable or comma-separated)' },
  json: jsonOption('{dir, unusedDependencies, unusedDevDependencies, undeclared, scannedFiles}'),
} as const

function parseIgnoreList(raw: readonly string[] | undefined): string[] {
  if (raw === undefined || raw.length === 0)
    return []

  const items = raw.flatMap(entry => entry.split(',').map(part => part.trim()).filter(part => part !== ''))

  if (items.length === 0)
    badUsage('--ignore needs at least one package name or glob')

  return [...new Set(items)]
}

export function renderUnused(report: UnusedReport, stream: { isTTY?: boolean } = process.stdout, env: Record<string, string | undefined> = process.env): string {
  const id = role('id', stream, env)
  const label = role('label', stream, env)
  const warning = role('warn', stream, env)
  const problem = role('problem', stream, env)

  const totalIssues = report.unusedDependencies.length + report.unusedDevDependencies.length + report.undeclared.length

  if (totalIssues === 0)
    return `no unused or undeclared dependencies (${report.scannedFiles} file${report.scannedFiles === 1 ? '' : 's'} scanned)`

  const sections: string[] = []

  if (report.unusedDependencies.length > 0)
    sections.push(`${label('Unused dependencies:')}\n${report.unusedDependencies.map(name => `  ${warning(name)}`).join('\n')}`)

  if (report.unusedDevDependencies.length > 0)
    sections.push(`${label('Unused devDependencies:')}\n${report.unusedDevDependencies.map(name => `  ${warning(name)}`).join('\n')}`)

  if (report.undeclared.length > 0) {
    const rows = report.undeclared.map(entry => [id(entry.name), entry.files.slice(0, 3).join(', ') + (entry.files.length > 3 ? ` (+${entry.files.length - 3} more)` : '')])

    sections.push(`${label('Undeclared imports:')}\n${table([['PACKAGE', 'FILES'], ...rows], { header: true })}`)
  }

  const parts: string[] = []

  if (report.unusedDependencies.length > 0)
    parts.push(warning(`${report.unusedDependencies.length} unused dep${report.unusedDependencies.length === 1 ? '' : 's'}`))

  if (report.unusedDevDependencies.length > 0)
    parts.push(warning(`${report.unusedDevDependencies.length} unused devDep${report.unusedDevDependencies.length === 1 ? '' : 's'}`))

  if (report.undeclared.length > 0)
    parts.push(problem(`${report.undeclared.length} undeclared`))

  sections.push(`${parts.join(', ')} (${report.scannedFiles} file${report.scannedFiles === 1 ? '' : 's'} scanned)`)

  return sections.join('\n\n')
}

export function unused(args: string[]): number {
  const { values, positionals: [askedDir] } = parse(args, usage, options, {
    positionals: ['[dir]'],
    exits: EXITS,
    examples: ['pkg unused', ['pkg unused --ignore @types/* --json', 'report unused and undeclared packages as JSON']],
  })
  const ignore = parseIgnoreList(values.ignore)
  const from = resolve(askedDir ?? process.cwd())
  const dir = nearestWith(from, 'package.json')

  if (dir === undefined)
    fail(`no package.json in ${from} or above`)

  if (dir !== from)
    writeErr(`using package.json in ${dir}`)

  const report = findUnused(dir, ignore)

  if (values.json === true)
    printJson(report)
  else
    console.log(renderUnused(report))

  const hasFindings = report.unusedDependencies.length > 0 || report.unusedDevDependencies.length > 0 || report.undeclared.length > 0

  return hasFindings ? 1 : 0
}
