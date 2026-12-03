import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fail } from '@kaynooo/cli-kit'

const OR_SPLIT = /\s+OR\s+/i
const AND_SPLIT = /\s+AND\s+/i
const WITH_EXCEPTION = /\s+WITH\s+\S+$/i
const PARENS = /[()]/g
const LEADING_V = /^v/
const COPYLEFT_TERM = /^(?:A?L?GPL|MPL|EPL|EUPL|CDDL|CPL|SSPL|OSL|CPAL|CC-BY-SA)(?:[-.\d]|$)/i
const PYTHON_SEP = /[-_.]+/g
const CARGO_LICENSE = /^license\s*=\s*"([^"]+)"/m
const DIST_NAME = /^Name:[ \t]*(\S[^\r\n]*)$/m
const DIST_VERSION = /^Version:[ \t]*(\S[^\r\n]*)$/m
const DIST_LICENSE_EXPR = /^License-Expression:[ \t]*(\S[^\r\n]*)$/m
const DIST_LICENSE = /^License:[ \t]*(\S[^\r\n]*)$/m

export interface InstalledLicense {
  name: string
  version: string
  license?: string | undefined
  ecosystem: 'npm' | 'Packagist' | 'crates.io' | 'PyPI'
}

export interface AuditedLicense extends InstalledLicense {
  copyleft: boolean
  missing: boolean
  disallowed: boolean
}

export interface LicenseCount {
  license: string
  count: number
  copyleft: boolean
  missing: boolean
  disallowed: boolean
}

export interface LicenseReport {
  total: number
  allowlist?: string[] | undefined
  summary: LicenseCount[]
  flagged: AuditedLicense[]
  packages: AuditedLicense[]
}

// Whether an SPDX expression is covered by the allowlist: one alternative of an OR must be, and every term of an AND.
export function isLicenseAllowed(expression: string, allowed: string[]): boolean {
  const known = new Set(allowed.map(each => each.toLowerCase()))

  return expression.replace(PARENS, ' ').trim().split(OR_SPLIT).some(alternative => alternative.split(AND_SPLIT).every(term => known.has(term.replace(WITH_EXCEPTION, '').trim().toLowerCase())))
}

// Whether every OR-alternative of an SPDX expression includes a copyleft licence (so a dual `MIT OR GPL-3.0-only` is not forced copyleft).
export function isCopyleft(expression: string): boolean {
  const cleaned = expression.replace(PARENS, ' ').trim()

  if (cleaned === '')
    return false

  const alternatives = cleaned.split(OR_SPLIT).map(part => part.trim()).filter(part => part !== '')

  return alternatives.length > 0 && alternatives.every(alternative => alternative.split(AND_SPLIT).some(term => COPYLEFT_TERM.test(term.replace(WITH_EXCEPTION, '').trim())))
}

export function normalizeLicense(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()

    return trimmed === '' ? undefined : trimmed
  }

  if (Array.isArray(raw)) {
    const parts = raw.map(each => normalizeLicense(each)).filter((each): each is string => each !== undefined)

    return parts.length === 0 ? undefined : [...new Set(parts)].join(' OR ')
  }

  if (typeof raw === 'object' && raw !== null && 'type' in raw)
    return normalizeLicense((raw as { type?: unknown }).type)

  return undefined
}

function readJsonOptional(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  }
  catch {
    return undefined
  }
}

function scanNodeModulesDir(nmDir: string, found: InstalledLicense[], visitedDirs: Set<string>): void {
  let real: string

  try {
    real = realpathSync(nmDir)
  }
  catch {
    return
  }

  if (visitedDirs.has(real))
    return

  visitedDirs.add(real)

  let entries

  try {
    entries = readdirSync(nmDir, { withFileTypes: true })
  }
  catch {
    return
  }

  const visitPackage = (pkgDir: string) => {
    const manifestPath = join(pkgDir, 'package.json')

    if (existsSync(manifestPath)) {
      const manifest = readJsonOptional(manifestPath)

      if (manifest !== undefined && typeof manifest.name === 'string' && typeof manifest.version === 'string') {
        const license = normalizeLicense(manifest.license) ?? normalizeLicense(manifest.licenses)

        found.push({ name: manifest.name, version: manifest.version, ...license === undefined ? {} : { license }, ecosystem: 'npm' })
      }
    }

    const nested = join(pkgDir, 'node_modules')

    if (existsSync(nested))
      scanNodeModulesDir(nested, found, visitedDirs)
  }

  for (const entry of entries) {
    if ((entry.name === '.bun' || entry.name === '.pnpm') && entry.isDirectory()) {
      const storeDir = join(nmDir, entry.name)
      let storeEntries

      try {
        storeEntries = readdirSync(storeDir, { withFileTypes: true })
      }
      catch {
        continue
      }

      for (const storeChild of storeEntries) {
        if (!storeChild.isDirectory())
          continue

        const innerNm = join(storeDir, storeChild.name, 'node_modules')

        if (existsSync(innerNm))
          scanNodeModulesDir(innerNm, found, visitedDirs)
      }

      continue
    }

    if (entry.name.startsWith('.'))
      continue

    if (!entry.isDirectory() && !entry.isSymbolicLink())
      continue

    const fullPath = join(nmDir, entry.name)

    if (entry.name.startsWith('@')) {
      let scoped

      try {
        scoped = readdirSync(fullPath, { withFileTypes: true })
      }
      catch {
        continue
      }

      for (const child of scoped) {
        if (child.name.startsWith('.') || (!child.isDirectory() && !child.isSymbolicLink()))
          continue

        visitPackage(join(fullPath, child.name))
      }
    }
    else {
      visitPackage(fullPath)
    }
  }
}

function scanPackageLockLicenses(path: string): InstalledLicense[] {
  let lock: { packages?: Record<string, { name?: string, version?: string, license?: unknown, link?: boolean }> }

  try {
    lock = JSON.parse(readFileSync(path, 'utf8')) as typeof lock
  }
  catch (error) {
    fail(`package-lock.json cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const found: InstalledLicense[] = []

  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === '' || entry.link === true || typeof entry.version !== 'string')
      continue

    const marker = key.lastIndexOf('node_modules/')

    if (marker === -1)
      continue

    const keyName = key.slice(marker + 'node_modules/'.length)
    const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : keyName

    if (name === '')
      continue

    const license = normalizeLicense(entry.license)

    found.push({ name, version: entry.version, ...license === undefined ? {} : { license }, ecosystem: 'npm' })
  }

  return found
}

function scanComposerLicenses(path: string): InstalledLicense[] {
  let lock: { 'packages'?: { name: string, version: string, license?: unknown }[], 'packages-dev'?: { name: string, version: string, license?: unknown }[] }

  try {
    lock = JSON.parse(readFileSync(path, 'utf8')) as typeof lock
  }
  catch (error) {
    fail(`composer.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const found: InstalledLicense[] = []

  for (const pkg of [...lock.packages ?? [], ...lock['packages-dev'] ?? []]) {
    const license = normalizeLicense(pkg.license)

    found.push({ name: pkg.name, version: pkg.version.replace(LEADING_V, ''), ...license === undefined ? {} : { license }, ecosystem: 'Packagist' })
  }

  return found
}

function cargoVendorLicense(dir: string, name: string, version: string): string | undefined {
  for (const candidate of [join(dir, 'vendor', `${name}-${version}`, 'Cargo.toml'), join(dir, 'vendor', name, 'Cargo.toml')]) {
    if (!existsSync(candidate))
      continue

    const match = CARGO_LICENSE.exec(readFileSync(candidate, 'utf8'))

    if (match?.[1] !== undefined)
      return normalizeLicense(match[1])
  }

  return undefined
}

function scanCargoLicenses(dir: string, path: string): InstalledLicense[] {
  let lock: { package?: { name?: string, version?: string, source?: string }[] }

  try {
    lock = Bun.TOML.parse(readFileSync(path, 'utf8'))
  }
  catch (error) {
    fail(`Cargo.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const found: InstalledLicense[] = []

  for (const pkg of lock.package ?? []) {
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || pkg.source === undefined)
      continue

    const license = cargoVendorLicense(dir, pkg.name, pkg.version)

    found.push({ name: pkg.name, version: pkg.version, ...license === undefined ? {} : { license }, ecosystem: 'crates.io' })
  }

  return found
}

function readVenvLicenses(dir: string): Map<string, string> {
  const map = new Map<string, string>()
  const libDir = join(dir, '.venv', 'lib')

  if (!existsSync(libDir))
    return map

  let pyDirs

  try {
    pyDirs = readdirSync(libDir, { withFileTypes: true })
  }
  catch {
    return map
  }

  for (const pyDir of pyDirs) {
    if (!pyDir.isDirectory() || !pyDir.name.startsWith('python'))
      continue

    const sitePackages = join(libDir, pyDir.name, 'site-packages')

    if (!existsSync(sitePackages))
      continue

    let entries

    try {
      entries = readdirSync(sitePackages, { withFileTypes: true })
    }
    catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith('.dist-info'))
        continue

      const metaPath = join(sitePackages, entry.name, 'METADATA')

      if (!existsSync(metaPath))
        continue

      const text = readFileSync(metaPath, 'utf8')
      const name = DIST_NAME.exec(text)?.[1]?.trim()
      const version = DIST_VERSION.exec(text)?.[1]?.trim()
      const license = normalizeLicense(DIST_LICENSE_EXPR.exec(text)?.[1] ?? DIST_LICENSE.exec(text)?.[1])

      if (name !== undefined && version !== undefined && license !== undefined && license.toUpperCase() !== 'UNKNOWN')
        map.set(`${name.toLowerCase().replace(PYTHON_SEP, '-')}@${version}`, license)
    }
  }

  return map
}

function scanUvLicenses(dir: string, path: string): InstalledLicense[] {
  let lock: { package?: { name?: string, version?: string, source?: { registry?: string } }[] }

  try {
    lock = Bun.TOML.parse(readFileSync(path, 'utf8'))
  }
  catch (error) {
    fail(`uv.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const venvLicenses = readVenvLicenses(dir)
  const found: InstalledLicense[] = []

  for (const pkg of lock.package ?? []) {
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || pkg.source?.registry === undefined)
      continue

    const key = `${pkg.name.toLowerCase().replace(PYTHON_SEP, '-')}@${pkg.version}`
    const license = venvLicenses.get(key)

    found.push({ name: pkg.name, version: pkg.version, ...license === undefined ? {} : { license }, ecosystem: 'PyPI' })
  }

  return found
}

export function hasLicenseSource(dir: string): boolean {
  return existsSync(join(dir, 'node_modules'))
    || existsSync(join(dir, 'package-lock.json'))
    || existsSync(join(dir, 'composer.lock'))
    || existsSync(join(dir, 'Cargo.lock'))
    || existsSync(join(dir, 'uv.lock'))
    || existsSync(join(dir, 'bun.lock'))
    || existsSync(join(dir, 'pnpm-lock.yaml'))
    || existsSync(join(dir, 'yarn.lock'))
}

export function scanInstalledLicenses(dir: string): InstalledLicense[] {
  const collected: InstalledLicense[] = []
  const nmDir = join(dir, 'node_modules')
  const pkgLock = join(dir, 'package-lock.json')
  const composerLock = join(dir, 'composer.lock')
  const cargoLock = join(dir, 'Cargo.lock')
  const uvLock = join(dir, 'uv.lock')

  let hasSource = false

  if (existsSync(nmDir)) {
    hasSource = true
    scanNodeModulesDir(nmDir, collected, new Set())
  }
  else if (existsSync(pkgLock)) {
    hasSource = true
    collected.push(...scanPackageLockLicenses(pkgLock))
  }

  if (existsSync(composerLock)) {
    hasSource = true
    collected.push(...scanComposerLicenses(composerLock))
  }

  if (existsSync(cargoLock)) {
    hasSource = true
    collected.push(...scanCargoLicenses(dir, cargoLock))
  }

  if (existsSync(uvLock)) {
    hasSource = true
    collected.push(...scanUvLicenses(dir, uvLock))
  }

  if (!hasSource) {
    if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'yarn.lock')))
      fail(`node_modules not found in ${dir}; install dependencies first so package licences can be read`)

    fail(`no node_modules or supported lockfile found in ${dir}`)
  }

  const deduped = new Map<string, InstalledLicense>()

  for (const item of collected) {
    const key = `${item.ecosystem}|${item.name}@${item.version}`
    const prev = deduped.get(key)

    if (prev === undefined || (prev.license === undefined && item.license !== undefined))
      deduped.set(key, item)
  }

  return [...deduped.values()].toSorted((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

export function auditLicenses(installed: InstalledLicense[], allowlist?: string[] | undefined): LicenseReport {
  const packages: AuditedLicense[] = installed.map((pkg) => {
    const missing = pkg.license === undefined || pkg.license === ''
    const copyleft = !missing && isCopyleft(pkg.license ?? '')
    const disallowed = allowlist !== undefined && (missing || !isLicenseAllowed(pkg.license ?? '', allowlist))

    return { ...pkg, copyleft, missing, disallowed }
  })

  const counts = new Map<string, LicenseCount>()

  for (const pkg of packages) {
    const label = pkg.missing ? '(missing)' : pkg.license!
    const prev = counts.get(label)

    if (prev === undefined)
      counts.set(label, { license: label, count: 1, copyleft: pkg.copyleft, missing: pkg.missing, disallowed: pkg.disallowed })
    else
      prev.count++
  }

  const summary = [...counts.values()].toSorted((a, b) => b.count - a.count || a.license.localeCompare(b.license))
  const flagged = packages.filter(pkg => pkg.disallowed || pkg.missing || pkg.copyleft)

  return {
    total: packages.length,
    ...allowlist === undefined ? {} : { allowlist },
    summary,
    flagged,
    packages,
  }
}
