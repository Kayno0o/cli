export const SEMVER_BUMPS = ['patch', 'minor', 'major', 'prerelease'] as const

export type SemverBump = (typeof SEMVER_BUMPS)[number]

export interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: (string | number)[]
  build: string[]
  version: string
  raw: string
}

type ComparatorOp = '=' | '<' | '<=' | '>' | '>='

interface Comparator {
  op: ComparatorOp
  version: SemVer
  synthetic?: boolean
}

interface PartialSemVer {
  major: number | null
  minor: number | null
  patch: number | null
  prerelease: (string | number)[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const PARTIAL_RE = /^v?(\d+|[xX*])(?:\.(\d+|[xX*])(?:\.(\d+|[xX*]))?)?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const COMP_TOKEN_RE = /^(<=|>=|~>|[<>=^~])?(.+)$/
const DIGITS_RE = /^\d+$/
const PREID_RE = /^[0-9a-z-]+(?:\.[0-9a-z-]+)*$/i
const HYPHEN_SEP_RE = /\s+-\s+/
const OP_SPACE_RE = /(<=|>=|~>|[<>=^~])\s+/g
const WHITESPACE = /\s+/

function parseStrictUint(token: string, label: string): number {
  if (!DIGITS_RE.test(token) || (token.length > 1 && token.startsWith('0')))
    throw new Error(`invalid ${label}: ${token}`)

  const value = Number(token)

  if (!Number.isSafeInteger(value))
    throw new TypeError(`${label} is out of range: ${token}`)

  return value
}

function parsePrerelease(raw: string): (string | number)[] {
  return raw.split('.').map(part => (DIGITS_RE.test(part) ? parseStrictUint(part, 'prerelease identifier') : part))
}

function makeSemver(major: number, minor: number, patch: number, prerelease: (string | number)[] = [], build: string[] = [], raw?: string): SemVer {
  const pre = prerelease.length > 0 ? `-${prerelease.join('.')}` : ''
  const meta = build.length > 0 ? `+${build.join('.')}` : ''
  const version = `${major}.${minor}.${patch}${pre}${meta}`

  return { major, minor, patch, prerelease, build, version, raw: raw ?? version }
}

export function parseSemver(input: string): SemVer {
  const trimmed = input.trim()
  const match = SEMVER_RE.exec(trimmed)

  if (match === null)
    throw new Error(`invalid semver: ${input}`)

  const major = parseStrictUint(match[1]!, 'major version')
  const minor = parseStrictUint(match[2]!, 'minor version')
  const patch = parseStrictUint(match[3]!, 'patch version')
  const prerelease = match[4] === undefined ? [] : parsePrerelease(match[4])
  const build = match[5] === undefined ? [] : match[5].split('.')

  return makeSemver(major, minor, patch, prerelease, build, trimmed)
}

function compareCore(a: SemVer, b: SemVer): -1 | 0 | 1 {
  if (a.major !== b.major)
    return a.major < b.major ? -1 : 1

  if (a.minor !== b.minor)
    return a.minor < b.minor ? -1 : 1

  if (a.patch !== b.patch)
    return a.patch < b.patch ? -1 : 1

  return 0
}

function comparePrerelease(a: (string | number)[], b: (string | number)[]): -1 | 0 | 1 {
  if (a.length === 0 && b.length === 0)
    return 0

  if (a.length === 0)
    return 1

  if (b.length === 0)
    return -1

  const len = Math.max(a.length, b.length)

  for (let i = 0; i < len; i++) {
    const left = a[i]
    const right = b[i]

    if (left === undefined)
      return -1

    if (right === undefined)
      return 1

    if (left === right)
      continue

    const leftIsNum = typeof left === 'number'
    const rightIsNum = typeof right === 'number'

    if (leftIsNum && rightIsNum)
      return left < right ? -1 : 1

    if (leftIsNum)
      return -1

    if (rightIsNum)
      return 1

    return left < right ? -1 : 1
  }

  return 0
}

export function compareSemver(left: SemVer | string, right: SemVer | string): -1 | 0 | 1 {
  const a = typeof left === 'string' ? parseSemver(left) : left
  const b = typeof right === 'string' ? parseSemver(right) : right
  const core = compareCore(a, b)

  return core !== 0 ? core : comparePrerelease(a.prerelease, b.prerelease)
}

export function bumpSemver(input: string, release: SemverBump, preid?: string): string {
  const parsed = parseSemver(input)

  if (preid !== undefined) {
    if (!PREID_RE.test(preid))
      throw new Error(`invalid prerelease identifier: ${preid}`)

    // Validates numeric segments have no leading zeros.
    parsePrerelease(preid)
  }

  if (release === 'major') {
    const major = parsed.minor === 0 && parsed.patch === 0 && parsed.prerelease.length > 0 ? parsed.major : parsed.major + 1

    return makeSemver(major, 0, 0).version
  }

  if (release === 'minor') {
    const minor = parsed.patch === 0 && parsed.prerelease.length > 0 ? parsed.minor : parsed.minor + 1

    return makeSemver(parsed.major, minor, 0).version
  }

  if (release === 'patch') {
    const patch = parsed.prerelease.length > 0 ? parsed.patch : parsed.patch + 1

    return makeSemver(parsed.major, parsed.minor, patch).version
  }

  const preParts = preid === undefined ? [] : parsePrerelease(preid)

  if (parsed.prerelease.length === 0)
    return makeSemver(parsed.major, parsed.minor, parsed.patch + 1, [...preParts, 0]).version

  if (preParts.length > 0) {
    const matchesPreid = preParts.every((part, idx) => parsed.prerelease[idx] === part)

    if (!matchesPreid)
      return makeSemver(parsed.major, parsed.minor, parsed.patch, [...preParts, 0]).version
  }

  const nextPre = [...parsed.prerelease]
  let incremented = false

  for (let i = nextPre.length - 1; i >= 0; i--) {
    if (typeof nextPre[i] === 'number') {
      nextPre[i] = (nextPre[i] as number) + 1
      incremented = true

      break
    }
  }

  if (!incremented)
    nextPre.push(0)

  return makeSemver(parsed.major, parsed.minor, parsed.patch, nextPre).version
}

function isWildcard(token: string | undefined): boolean {
  return token === undefined || token === 'x' || token === 'X' || token === '*'
}

function parsePartial(raw: string): PartialSemVer {
  const match = PARTIAL_RE.exec(raw.trim())

  if (match === null)
    throw new Error(`invalid semver range comparator: ${raw}`)

  const [, rawMajor, rawMinor, rawPatch, rawPre] = match
  const major = isWildcard(rawMajor) ? null : parseStrictUint(rawMajor!, 'major version')
  const minor = isWildcard(rawMinor) ? null : parseStrictUint(rawMinor!, 'minor version')
  const patch = isWildcard(rawPatch) ? null : parseStrictUint(rawPatch!, 'patch version')

  if ((major === null && (minor !== null || patch !== null)) || (minor === null && patch !== null))
    throw new Error(`invalid wildcard in semver range: ${raw}`)

  if (rawPre !== undefined && (major === null || minor === null || patch === null))
    throw new Error(`prerelease cannot be combined with wildcard in range: ${raw}`)

  return { major, minor, patch, prerelease: rawPre === undefined ? [] : parsePrerelease(rawPre) }
}

function expandCaret(p: PartialSemVer): Comparator[] {
  if (p.major === null)
    return [{ op: '>=', version: makeSemver(0, 0, 0) }]

  if (p.minor === null)
    return [{ op: '>=', version: makeSemver(p.major, 0, 0) }, { op: '<', version: makeSemver(p.major + 1, 0, 0, [0]), synthetic: true }]

  if (p.patch === null) {
    const upper = p.major === 0 ? makeSemver(0, p.minor + 1, 0, [0]) : makeSemver(p.major + 1, 0, 0, [0])

    return [{ op: '>=', version: makeSemver(p.major, p.minor, 0) }, { op: '<', version: upper, synthetic: true }]
  }

  const lower = makeSemver(p.major, p.minor, p.patch, p.prerelease)
  let upper: SemVer

  if (p.major > 0)
    upper = makeSemver(p.major + 1, 0, 0, [0])
  else if (p.minor > 0)
    upper = makeSemver(0, p.minor + 1, 0, [0])
  else
    upper = makeSemver(0, 0, p.patch + 1, [0])

  return [{ op: '>=', version: lower }, { op: '<', version: upper, synthetic: true }]
}

function expandTilde(p: PartialSemVer): Comparator[] {
  if (p.major === null)
    return [{ op: '>=', version: makeSemver(0, 0, 0) }]

  if (p.minor === null)
    return [{ op: '>=', version: makeSemver(p.major, 0, 0) }, { op: '<', version: makeSemver(p.major + 1, 0, 0, [0]), synthetic: true }]

  const lower = makeSemver(p.major, p.minor, p.patch ?? 0, p.prerelease)
  const upper = makeSemver(p.major, p.minor + 1, 0, [0])

  return [{ op: '>=', version: lower }, { op: '<', version: upper, synthetic: true }]
}

function expandComparator(token: string): Comparator[] {
  const match = COMP_TOKEN_RE.exec(token)

  if (match === null)
    throw new Error(`invalid semver range comparator: ${token}`)

  const op = match[1] ?? ''
  const p = parsePartial(match[2]!)

  if (op === '^')
    return expandCaret(p)

  if (op === '~' || op === '~>')
    return expandTilde(p)

  if (op === '' || op === '=') {
    if (p.major === null)
      return [{ op: '>=', version: makeSemver(0, 0, 0) }]

    if (p.minor === null)
      return [{ op: '>=', version: makeSemver(p.major, 0, 0) }, { op: '<', version: makeSemver(p.major + 1, 0, 0, [0]), synthetic: true }]

    if (p.patch === null)
      return [{ op: '>=', version: makeSemver(p.major, p.minor, 0) }, { op: '<', version: makeSemver(p.major, p.minor + 1, 0, [0]), synthetic: true }]

    return [{ op: '=', version: makeSemver(p.major, p.minor, p.patch, p.prerelease) }]
  }

  if (op === '>') {
    if (p.major === null)
      return [{ op: '<', version: makeSemver(0, 0, 0, [0]), synthetic: true }]

    if (p.minor === null)
      return [{ op: '>=', version: makeSemver(p.major + 1, 0, 0, [0]), synthetic: true }]

    if (p.patch === null)
      return [{ op: '>=', version: makeSemver(p.major, p.minor + 1, 0, [0]), synthetic: true }]

    return [{ op: '>', version: makeSemver(p.major, p.minor, p.patch, p.prerelease) }]
  }

  if (op === '>=') {
    if (p.major === null)
      return [{ op: '>=', version: makeSemver(0, 0, 0) }]

    return [{ op: '>=', version: makeSemver(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease) }]
  }

  if (op === '<') {
    if (p.major === null)
      return [{ op: '<', version: makeSemver(0, 0, 0, [0]), synthetic: true }]

    if (p.minor === null)
      return [{ op: '<', version: makeSemver(p.major, 0, 0, [0]), synthetic: true }]

    if (p.patch === null)
      return [{ op: '<', version: makeSemver(p.major, p.minor, 0, [0]), synthetic: true }]

    return [{ op: '<', version: makeSemver(p.major, p.minor, p.patch, p.prerelease) }]
  }

  // op === '<='
  if (p.major === null)
    return [{ op: '>=', version: makeSemver(0, 0, 0) }]

  if (p.minor === null)
    return [{ op: '<', version: makeSemver(p.major + 1, 0, 0, [0]), synthetic: true }]

  if (p.patch === null)
    return [{ op: '<', version: makeSemver(p.major, p.minor + 1, 0, [0]), synthetic: true }]

  return [{ op: '<=', version: makeSemver(p.major, p.minor, p.patch, p.prerelease) }]
}

function parseComparatorSet(branch: string): Comparator[] {
  const trimmed = branch.trim()

  if (trimmed === '')
    throw new Error('empty semver range')

  const hyphenParts = trimmed.split(HYPHEN_SEP_RE)

  if (hyphenParts.length > 2)
    throw new Error(`invalid hyphen range: ${branch}`)

  if (hyphenParts.length === 2) {
    const from = parsePartial(hyphenParts[0]!)
    const to = parsePartial(hyphenParts[1]!)
    const out: Comparator[] = []

    if (from.major === null)
      out.push({ op: '>=', version: makeSemver(0, 0, 0) })
    else
      out.push({ op: '>=', version: makeSemver(from.major, from.minor ?? 0, from.patch ?? 0, from.prerelease) })

    if (to.major !== null) {
      if (to.minor === null)
        out.push({ op: '<', version: makeSemver(to.major + 1, 0, 0, [0]), synthetic: true })
      else if (to.patch === null)
        out.push({ op: '<', version: makeSemver(to.major, to.minor + 1, 0, [0]), synthetic: true })
      else
        out.push({ op: '<=', version: makeSemver(to.major, to.minor, to.patch, to.prerelease) })
    }

    return out
  }

  const normalized = trimmed.replace(OP_SPACE_RE, '$1')
  const tokens = normalized.split(WHITESPACE).filter(Boolean)

  return tokens.flatMap(expandComparator)
}

function testComparator(version: SemVer, comparator: Comparator): boolean {
  const order = compareSemver(version, comparator.version)

  if (comparator.op === '=')
    return order === 0

  if (comparator.op === '<')
    return order < 0

  if (comparator.op === '<=')
    return order <= 0

  return comparator.op === '>' ? order > 0 : order >= 0
}

function satisfiesSet(version: SemVer, set: Comparator[]): boolean {
  if (!set.every(comp => testComparator(version, comp)))
    return false

  if (version.prerelease.length === 0)
    return true

  return set.some(
    comp =>
      comp.synthetic !== true
      && comp.version.prerelease.length > 0
      && comp.version.major === version.major
      && comp.version.minor === version.minor
      && comp.version.patch === version.patch,
  )
}

export function satisfiesSemver(versionInput: string, rangeInput: string): boolean {
  const version = parseSemver(versionInput)
  const branches = rangeInput.split('||')

  if (branches.length === 0)
    throw new Error(`invalid semver range: ${rangeInput}`)

  const sets = branches.map(parseComparatorSet)

  return sets.some(set => satisfiesSet(version, set))
}

export function sortSemver(versions: string[], desc = false): string[] {
  const items = versions.map(raw => ({ raw: raw.trim(), parsed: parseSemver(raw) }))

  items.sort((a, b) => compareSemver(a.parsed, b.parsed) * (desc ? -1 : 1))

  return items.map(item => item.raw)
}
