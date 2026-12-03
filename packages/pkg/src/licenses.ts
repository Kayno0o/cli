import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fail } from '@kaynooo/cli-kit'
import { isCopyleft, isLicenseAllowed, spdxFromName } from './spdx'

export { isCopyleft, isLicenseAllowed }

const LEADING_V = /^v/
const PYTHON_SEP = /[-_.]+/g
const CARGO_LICENSE = /^license\s*=\s*"([^"]+)"/m
const LINE_BREAK = /\r?\n/
const FOLDED_LINE = /^[ \t]+/
const CLASSIFIER_PREFIX = 'License :: '
const MAX_LICENSE_FIELD = 100

type Env = Record<string, string | undefined>

export interface InstalledLicense {
  name: string
  version: string
  license?: string | undefined
  ecosystem: 'npm' | 'Packagist' | 'crates.io' | 'PyPI'
  // The package's sources are not on this machine (no registry copy, vendor/ or .venv), so there is no licence to read.
  notInstalled?: true
}

export interface AuditedLicense extends Omit<InstalledLicense, 'notInstalled'> {
  copyleft: boolean
  missing: boolean
  disallowed: boolean
  notInstalled: boolean
}

export interface LicenseCount {
  license: string
  count: number
  copyleft: boolean
  missing: boolean
  disallowed: boolean
  notInstalled: boolean
}

export interface LicenseReport {
  total: number
  allowlist?: string[] | undefined
  summary: LicenseCount[]
  flagged: AuditedLicense[]
  packages: AuditedLicense[]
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

// The cargo registry's unpacked crates: one folder per registry index under $CARGO_HOME/registry/src.
function cargoRegistryDirs(env: Env): string[] {
  const home = env.CARGO_HOME === undefined || env.CARGO_HOME === '' ? join(homedir(), '.cargo') : env.CARGO_HOME
  const src = join(home, 'registry', 'src')

  try {
    return readdirSync(src, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(src, entry.name))
  }
  catch {
    return []
  }
}

// The crate's manifest in vendor/ or the cargo registry, undefined when its sources are not on this machine.
function cargoManifest(dir: string, registryDirs: string[], name: string, version: string): string | undefined {
  const candidates = [join(dir, 'vendor', `${name}-${version}`, 'Cargo.toml'), join(dir, 'vendor', name, 'Cargo.toml'), ...registryDirs.map(registry => join(registry, `${name}-${version}`, 'Cargo.toml'))]

  return candidates.find(candidate => existsSync(candidate))
}

function scanCargoLicenses(dir: string, path: string, env: Env): InstalledLicense[] {
  let lock: { package?: { name?: string, version?: string, source?: string }[] }

  try {
    lock = Bun.TOML.parse(readFileSync(path, 'utf8'))
  }
  catch (error) {
    fail(`Cargo.lock cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const registryDirs = cargoRegistryDirs(env)
  const found: InstalledLicense[] = []

  for (const pkg of lock.package ?? []) {
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || pkg.source === undefined)
      continue

    const manifest = cargoManifest(dir, registryDirs, pkg.name, pkg.version)

    if (manifest === undefined) {
      found.push({ name: pkg.name, version: pkg.version, ecosystem: 'crates.io', notInstalled: true })

      continue
    }

    const license = normalizeLicense(CARGO_LICENSE.exec(readFileSync(manifest, 'utf8'))?.[1])

    found.push({ name: pkg.name, version: pkg.version, ...license === undefined ? {} : { license }, ecosystem: 'crates.io' })
  }

  return found
}

// The headers of a METADATA file as [name, value] pairs: folded lines are joined with a newline, the body after the first blank line is ignored.
function metadataHeaders(text: string): [string, string][] {
  const headers: [string, string][] = []

  for (const line of text.split(LINE_BREAK)) {
    if (line === '')
      break

    if (FOLDED_LINE.test(line) && headers.length > 0) {
      headers[headers.length - 1]![1] += `\n${line.replace(FOLDED_LINE, '')}`

      continue
    }

    const colon = line.indexOf(':')

    if (colon > 0)
      headers.push([line.slice(0, colon), line.slice(colon + 1).trim()])
  }

  return headers
}

// The licence of a dist: the SPDX expression, else the `License ::` classifiers that name a known licence, else the first line of the free-text field.
function distLicense(headers: [string, string][]): string | undefined {
  const first = (name: string) => headers.find(([key]) => key === name)?.[1]
  const expression = normalizeLicense(first('License-Expression'))

  if (expression !== undefined)
    return expression

  const labels = headers.filter(([key, value]) => key === 'Classifier' && value.startsWith(CLASSIFIER_PREFIX)).map(([, value]) => value.slice(value.lastIndexOf(' :: ') + 4)).filter(label => label !== 'OSI Approved')
  const mapped = labels.map(label => spdxFromName(label))

  if (labels.length > 0 && mapped.every(id => id !== undefined))
    return [...new Set(mapped)].join(' OR ')

  const line = first('License')?.split(LINE_BREAK).find(each => each.trim() !== '')?.trim()

  if (line !== undefined && line.toUpperCase() !== 'UNKNOWN' && line.length <= MAX_LICENSE_FIELD)
    return spdxFromName(line) ?? line

  return labels.length > 0 ? normalizeLicense(labels) : undefined
}

// Keyed by name@version; the value is undefined for an installed dist that declares no licence.
function readVenvLicenses(dir: string): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>()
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

      const headers = metadataHeaders(readFileSync(metaPath, 'utf8'))
      const name = headers.find(([key]) => key === 'Name')?.[1]
      const version = headers.find(([key]) => key === 'Version')?.[1]

      if (name !== undefined && version !== undefined)
        map.set(`${name.toLowerCase().replace(PYTHON_SEP, '-')}@${version}`, distLicense(headers))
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

    found.push({ name: pkg.name, version: pkg.version, ...license === undefined ? {} : { license }, ecosystem: 'PyPI', ...venvLicenses.has(key) ? {} : { notInstalled: true as const } })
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

export function scanInstalledLicenses(dir: string, env: Env = process.env): InstalledLicense[] {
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
    collected.push(...scanCargoLicenses(dir, cargoLock, env))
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

function licenseLabel(pkg: AuditedLicense): string {
  if (pkg.notInstalled)
    return '(not installed)'

  return pkg.missing ? '(missing)' : pkg.license!
}

export function auditLicenses(installed: InstalledLicense[], allowlist?: string[] | undefined): LicenseReport {
  const packages: AuditedLicense[] = installed.map((pkg) => {
    const notInstalled = pkg.notInstalled === true
    const missing = !notInstalled && (pkg.license === undefined || pkg.license === '')
    const copyleft = !notInstalled && !missing && isCopyleft(pkg.license ?? '')
    const disallowed = !notInstalled && allowlist !== undefined && (missing || !isLicenseAllowed(pkg.license ?? '', allowlist))

    return { ...pkg, copyleft, missing, disallowed, notInstalled }
  })

  const counts = new Map<string, LicenseCount>()

  for (const pkg of packages) {
    const label = licenseLabel(pkg)
    const prev = counts.get(label)

    if (prev === undefined)
      counts.set(label, { license: label, count: 1, copyleft: pkg.copyleft, missing: pkg.missing, disallowed: pkg.disallowed, notInstalled: pkg.notInstalled })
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
