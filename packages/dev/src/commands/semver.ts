import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, jsonOption, paint, parse, printJson } from '@kaynooo/cli-kit'
import { bumpSemver, compareSemver, parseSemver, satisfiesSemver, SEMVER_BUMPS, sortSemver } from '../semver'
import { printRows } from './shared'

const SEMVER_USAGE = `dev semver <version> <range> | --bump <kind> <version> | --compare <a> <b> | --sort <versions...>: check ranges, bump, compare and sort SemVer 2.0.0 versions

Supports npm range syntax (^, ~, >=, <=, >, <, =, x-ranges, hyphen ranges and || disjunctions).`

const SEMVER_EXITS: ExitRow[] = [
  [0, 'the version satisfied the range, or --bump, --compare or --sort succeeded'],
  [1, 'the version did not satisfy the range'],
  [2, 'an invalid semver, invalid range or a usage error'],
]

const SEMVER_OPTIONS = {
  bump: { type: 'string', choices: SEMVER_BUMPS, conflicts: ['compare', 'sort', 'desc'], description: 'bump a version: patch, minor, major or prerelease' },
  preid: { type: 'string', conflicts: ['compare', 'sort', 'desc'], description: 'prerelease identifier for --bump prerelease (e.g. alpha, rc)' },
  compare: { type: 'boolean', conflicts: ['bump', 'preid', 'sort', 'desc'], description: 'compare two versions (<, =, > and -1, 0, 1)' },
  sort: { type: 'boolean', conflicts: ['bump', 'preid', 'compare'], description: 'sort versions ascending (combine with --desc for descending)' },
  desc: { type: 'boolean', aliases: ['reverse'], conflicts: ['bump', 'preid', 'compare'], description: 'sort descending when used with --sort' },
  json: jsonOption('{version, range, satisfies}, --bump {from, release, preid?, to}, --compare {left, right, order, symbol}, or --sort ["version"]'),
} as const

const ORDER_SYMBOL: Record<-1 | 0 | 1, '<' | '=' | '>'> = { '-1': '<', '0': '=', '1': '>' }

export function semver(args: string[]): number {
  const { values, positionals } = parse(args, SEMVER_USAGE, SEMVER_OPTIONS, {
    exits: SEMVER_EXITS,
    positionals: ['<args>...'],
    replaces: 'npx semver and ad-hoc version comparison scripts',
    examples: [
      ['dev semver 1.2.3 "^1.0.0"', 'check whether a version satisfies a range'],
      ['dev semver --bump minor 1.2.3', 'bump minor version to 1.3.0'],
      ['dev semver --bump prerelease --preid alpha 1.2.3', 'bump to 1.2.4-alpha.0'],
      ['dev semver --compare 1.2.3 1.10.0', 'compare two versions'],
      ['dev semver --sort 1.10.0 1.2.0 2.0.0-alpha.1', 'sort versions ascending'],
    ],
  })

  if (values.preid !== undefined && values.bump !== 'prerelease')
    badUsage('--preid only goes with --bump prerelease')

  if (values.desc === true && values.sort !== true)
    badUsage('--desc only goes with --sort')

  if (values.bump !== undefined) {
    if (positionals.length !== 1)
      badUsage('--bump takes a single <version>')

    const rawVersion = positionals[0]!
    let from
    let to

    try {
      from = parseSemver(rawVersion).version
      to = bumpSemver(rawVersion, values.bump, values.preid)
    }
    catch (error) {
      badUsage(error instanceof Error ? error.message : String(error))
    }

    if (values.json === true)
      printJson({ from, release: values.bump, ...values.preid === undefined ? {} : { preid: values.preid }, to })
    else
      console.log(to)

    return 0
  }

  if (values.compare === true) {
    if (positionals.length !== 2)
      badUsage('--compare takes two versions: <a> <b>')

    let left
    let right
    let order: -1 | 0 | 1

    try {
      const a = parseSemver(positionals[0]!)
      const b = parseSemver(positionals[1]!)

      left = a.version
      right = b.version
      order = compareSemver(a, b)
    }
    catch (error) {
      badUsage(error instanceof Error ? error.message : String(error))
    }

    const symbol = ORDER_SYMBOL[order]

    if (values.json === true) {
      printJson({ left, right, order, symbol })

      return 0
    }

    printRows([
      ['result', `${left} ${symbol} ${right}`],
      ['order', String(order)],
    ])

    return 0
  }

  if (values.sort === true) {
    let sorted: string[]

    try {
      sorted = sortSemver(positionals, values.desc === true)
    }
    catch (error) {
      badUsage(error instanceof Error ? error.message : String(error))
    }

    if (values.json === true)
      printJson(sorted)
    else
      console.log(sorted.join('\n'))

    return 0
  }

  if (positionals.length !== 2)
    badUsage('give <version> <range>, or use --bump, --compare or --sort')

  const rawVersion = positionals[0]!
  const range = positionals[1]!
  let version
  let satisfies

  try {
    version = parseSemver(rawVersion).version
    satisfies = satisfiesSemver(rawVersion, range)
  }
  catch (error) {
    badUsage(error instanceof Error ? error.message : String(error))
  }

  if (values.json === true) {
    printJson({ version, range, satisfies })

    return satisfies ? 0 : 1
  }

  const { green, red } = paint(process.stdout)

  printRows([
    ['version', version],
    ['range', range],
    ['satisfies', satisfies ? green('yes') : red('no')],
  ])

  return satisfies ? 0 : 1
}
