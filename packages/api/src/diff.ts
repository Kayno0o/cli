import type { ExitRow } from '@kaynooo/cli-kit'
import type { Change } from './compare'
import type { Level } from './level'
import type { Version } from './sources'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printJson, role } from '@kaynooo/cli-kit'
import { compareSides } from './compare'
import { suggestLevel } from './level'
import { folderVersion, installedRoot, lastTag, makeTemp, npmVersion } from './sources'
import { usageOf } from './used'

const DIFF_USAGE = `api diff <package>: the exported TypeScript API of two versions of a package compared

<package> is a package folder, compared at two git refs (--from defaults to its last \`<folder>-v*\` tag, else the last tag; --to to the working tree), or a package name, compared at two published versions (--from defaults to the version installed for the current folder, --to to latest).

Each removed, added or changed export is checked by the TypeScript compiler: a change is breaking when code written against the old version no longer type-checks against the new one. Types the package hands back are checked for code reading them, types code passes in for code building them. The suggested level is major for a break (minor below 1.0), minor for an addition, patch otherwise.`

const DIFF_EXITS: ExitRow[] = [
  [0, 'no breaking change'],
  [1, 'breaking changes found'],
  [2, 'could not compare (no types, an unknown ref or version, an install that failed) or a usage error'],
]

export interface ApiReport {
  name: string
  from: string
  to: string
  level: Level
  breaking: number
  changes: Omit<Change, 'addition'>[]
}

// Breaking changes first, then the other changes, the additions last.
function rank(change: Change): number {
  if (change.breaking)
    return 0

  return change.kind === 'added' ? 2 : 1
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function render(report: ApiReport, changes: Change[]): string {
  const stream = process.stdout
  const problem = role('problem', stream)
  const ok = role('ok', stream)
  const label = role('label', stream)
  const added = changes.filter(change => change.kind === 'added').length
  const other = changes.length - report.breaking - added
  const counts = [report.breaking > 0 ? plural(report.breaking, 'breaking change') : '', added > 0 ? `${added} added` : '', other > 0 ? `${other} changed` : ''].filter(Boolean)
  const lines = [`${report.name} ${report.from} -> ${report.to}: suggests ${label(report.level)}${counts.length === 0 ? ', no API change' : ` (${counts.join(', ')})`}`]
  const marks = [problem('breaking'), 'changed ', ok('added   ')]

  for (const change of [...changes].sort((a, b) => rank(a) - rank(b))) {
    const name = change.entry === '.' ? change.name : `${change.entry} ${change.name}`
    const mark = marks[rank(change)]

    lines.push(`  ${mark}  ${name}${change.kind === 'removed' ? ' removed' : ''}${change.reasons.length > 0 && change.kind !== 'added' && change.kind !== 'removed' ? `: ${change.reasons.join('; ')}` : ''}`)

    if (change.breaking && change.before !== undefined)
      lines.push(`            was ${change.before}`)

    if (change.breaking && change.after !== undefined && change.kind === 'changed')
      lines.push(`            now ${change.after}`)
  }

  return lines.join('\n')
}

export async function diffCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DIFF_USAGE, {
    from: { type: 'string', short: 'f', description: 'the older version: a git ref for a folder, a version or dist-tag for a package name' },
    to: { type: 'string', short: 't', description: 'the newer version (default: the working tree for a folder, latest for a package name)' },
    used: { type: 'boolean', short: 'u', description: 'only the entries and exports the current folder imports from the package' },
    json: jsonOption('{name, from, to, level, breaking, changes}'),
  }, {
    exits: DIFF_EXITS,
    positionals: ['<package>'],
    replaces: 'reading two versions of a .d.ts side by side, api-extractor reports diffed by hand',
    examples: [
      ['api diff packages/kit', 'the kit since its last release tag'],
      ['api diff packages/kit --from kit-v0.54.0 --to kit-v0.55.0', 'two releases of a workspace package'],
      ['api diff @kaynooo/utils --to 3.2.0 --used', 'what upgrading the installed version breaks in this project'],
    ],
  })

  const target = positionals[0]

  if (target === undefined)
    badUsage('give a package folder or name')

  const cwd = process.cwd()
  const folder = existsSync(join(resolve(cwd, target), 'package.json')) ? resolve(cwd, target) : undefined
  const temp = makeTemp()

  try {
    let before: Version
    let after: Version

    if (folder !== undefined) {
      const from = values.from ?? await lastTag(folder)

      if (from === undefined)
        badUsage(`${target} has no release tag to compare with: give --from <ref>`)

      before = await folderVersion(folder, from, temp)
      after = await folderVersion(folder, values.to, temp)
    }
    else {
      const installed = installedRoot(target, cwd)
      const from = values.from ?? (installed === undefined ? undefined : (await Bun.file(join(installed, 'package.json')).json() as { version?: string }).version)

      if (from === undefined)
        badUsage(`${target} is not installed here: give --from <version>`)

      before = await npmVersion(target, from, cwd, temp)
      after = await npmVersion(target, values.to ?? 'latest', cwd, temp)
    }

    const name = folder === undefined ? target : await packageName(folder)

    for (const side of [before, after]) {
      if (side.declared && side.side.entries.size === 0)
        fail(`${name} has no types at ${side.label}`, 2)
    }

    const only = values.used === true ? await usageOf(name, cwd) : undefined
    const changes = await compareSides(before.side, after.side, only)
    const breaking = changes.filter(change => change.breaking).length
    const report: ApiReport = {
      name,
      from: before.label,
      to: after.label,
      level: suggestLevel(changes, before.version),
      breaking,
      changes: changes.map(({ addition: _, ...change }) => change),
    }

    if (values.json === true)
      printJson(report)
    else
      console.log(render(report, changes))

    return breaking > 0 ? 1 : 0
  }
  finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function packageName(folder: string): Promise<string> {
  return (await Bun.file(join(folder, 'package.json')).json() as { name?: string }).name ?? folder
}
