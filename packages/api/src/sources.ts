import type { Side } from './compare'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import process from 'node:process'
import { cacheFolder, CLI_FOLDER, fail, runCommand } from '@kaynooo/cli-kit'

// One version of a package, ready to compare: its entry points, the version its package.json gives and what to call it.
export interface Version {
  side: Side
  version: string | undefined
  label: string
  // The package.json names an entry (`exports`, `types`, `typings` or `main`); a bin-only package does not, and has no API.
  declared: boolean
}

interface Manifest {
  name?: string
  version?: string
  types?: string
  typings?: string
  main?: string
  exports?: unknown
}

const SOURCE = /\.[cm]?tsx?$/
const DECLARATION = /\.d\.[cm]?ts$/
const SCRIPT = /\.([cm]?)jsx?$/
const CONDITIONS = ['types', 'bun', 'import', 'default', 'node', 'require']

function declares(pkg: Manifest): boolean {
  return pkg.exports !== undefined || pkg.types !== undefined || pkg.typings !== undefined || pkg.main !== undefined
}

function manifest(root: string): Manifest {
  const path = join(root, 'package.json')

  if (!existsSync(path))
    fail(`${root} has no package.json`, 2)

  return JSON.parse(readFileSync(path, 'utf8')) as Manifest
}

// The types file a condition map points an entry at, types first, a condition whose file is missing passed over.
function pick(root: string, target: unknown): string | undefined {
  if (typeof target === 'string')
    return typesFile(root, target)

  if (Array.isArray(target))
    return target.map(item => pick(root, item)).find(found => found !== undefined)

  if (target === null || typeof target !== 'object')
    return undefined

  const conditions = target as Record<string, unknown>

  for (const condition of CONDITIONS) {
    const found = condition in conditions ? pick(root, conditions[condition]) : undefined

    if (found !== undefined)
      return found
  }

  return undefined
}

// The types file behind an entry: a `.ts` source or a `.d.ts` as is, a `.js` through the declaration beside it.
function typesFile(root: string, file: string | undefined): string | undefined {
  if (file === undefined)
    return undefined

  const path = join(root, file)

  if ((SOURCE.test(path) || DECLARATION.test(path)) && existsSync(path))
    return path

  const flavour = SCRIPT.exec(path)

  if (flavour === null)
    return undefined

  const declaration = path.replace(SCRIPT, `.d.${flavour[1] ?? ''}ts`)

  return existsSync(declaration) ? declaration : undefined
}

// Every entry point with types: `.` and each subpath of `exports` (patterns and assets left out), else the `types`, `typings` or `main` of the package.
export function entriesOf(root: string): Map<string, string> {
  const pkg = manifest(root)
  const entries = new Map<string, string>()
  const exported = pkg.exports
  const keyed = exported !== null && typeof exported === 'object' && !Array.isArray(exported) && Object.keys(exported).some(key => key.startsWith('.'))
  const map: Record<string, unknown> = keyed ? exported as Record<string, unknown> : { '.': exported }

  for (const [key, target] of Object.entries(map)) {
    if (key.includes('*') || key === './package.json')
      continue

    const file = pick(root, target)

    if (file !== undefined)
      entries.set(key, file)
  }

  if (!entries.has('.')) {
    const fallback = [pkg.types, pkg.typings, pkg.main, 'index.d.ts', 'index.ts', 'src/index.ts'].map(file => typesFile(root, file)).find(file => file !== undefined)

    if (fallback !== undefined && !keyed)
      entries.set('.', fallback)
  }

  return entries
}

async function git(args: string[], cwd: string): Promise<string> {
  const ran = await runCommand(['git', ...args], { cwd })

  if (ran.code !== 0)
    fail(`git ${args.join(' ')} failed: ${ran.text.trim()}`, 2)

  return ran.stdout.trim()
}

// The last tag of a package folder: `<folder>-v*` as this monorepo's releases name them, else the repository's last tag.
export async function lastTag(dir: string): Promise<string | undefined> {
  for (const match of [`${basename(dir)}-v*`, undefined]) {
    const ran = await runCommand(['git', 'describe', '--tags', '--abbrev=0', ...match === undefined ? [] : ['--match', match]], { cwd: dir })

    if (ran.code === 0 && ran.stdout.trim() !== '')
      return ran.stdout.trim()
  }

  return undefined
}

function linkIfThere(target: string, path: string): void {
  if (existsSync(target) && !existsSync(path))
    symlinkSync(target, path)
}

// A package folder at a git ref, or as it stands when `ref` is undefined. An older ref is unpacked into `temp` with the checkout's node_modules linked beside it, so its imports resolve.
export async function folderVersion(dir: string, ref: string | undefined, temp: string): Promise<Version> {
  if (ref === undefined)
    return { side: { entries: entriesOf(dir) }, version: manifest(dir).version, label: 'working tree', declared: declares(manifest(dir)) }

  const top = await git(['rev-parse', '--show-toplevel'], dir)
  const prefix = relative(top, realpathSync(dir)) || '.'

  await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir)

  const unpacked = mkdtempSync(join(temp, 'ref-'))
  const archive = Bun.spawn(['git', 'archive', '--format=tar', ref, '--', prefix], { cwd: top, stdout: 'pipe', stderr: 'pipe' })
  const tar = Bun.spawn(['tar', '-x', '-C', unpacked], { stdin: archive.stdout, stderr: 'pipe' })
  const [archived, extracted] = await Promise.all([archive.exited, tar.exited])

  if (archived !== 0 || extracted !== 0)
    fail(`could not unpack ${prefix} at ${ref}: ${await new Response(archive.stderr).text()}${await new Response(tar.stderr).text()}`.trim(), 2)

  const root = join(unpacked, prefix)

  if (!existsSync(root))
    fail(`${prefix} does not exist at ${ref}`, 2)

  linkIfThere(join(top, 'node_modules'), join(unpacked, 'node_modules'))

  if (prefix !== '.')
    linkIfThere(join(dir, 'node_modules'), join(root, 'node_modules'))

  return { side: { entries: entriesOf(root) }, version: manifest(root).version, label: ref, declared: declares(manifest(root)) }
}

// The folder of a package installed for `cwd`, found the way a resolver walks up node_modules.
export function installedRoot(name: string, cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const path = join(dir, 'node_modules', name)

    if (existsSync(join(path, 'package.json')))
      return realpathSync(path)

    if (dirname(dir) === dir)
      return undefined
  }
}

function nearest(file: string, cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, file)))
      return join(dir, file)

    if (dirname(dir) === dir)
      return undefined
  }
}

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
const CACHE_DAYS = 30
const staging = new Set<string>()

function installedVersion(root: string, label: string): Version {
  const pkg = manifest(root)

  return { side: { entries: entriesOf(root) }, version: pkg.version, label: pkg.version ?? label, declared: declares(pkg) }
}

// Where an exact published version stays installed between runs, so `pkg bump` over many consumers installs each version once.
function cacheOf(name: string, version: string): string {
  return join(cacheFolder(), CLI_FOLDER, 'api', `${name.replace('/', '+')}@${version}`)
}

// Removes the cached versions not used for a month and any install a stopped run left half done.
function pruneCache(folder: string): void {
  const now = Date.now()

  for (const entry of readdirSync(folder)) {
    const path = join(folder, entry)
    const days = (now - statSync(path).mtimeMs) / 86_400_000

    if (days > CACHE_DAYS || (entry.startsWith('.staging-') && days > 1))
      rmSync(path, { recursive: true, force: true })
  }
}

// Removes the installs of this run still being written into the cache, for a run stopped midway.
export function dropStaging(): void {
  for (const dir of staging)
    rmSync(dir, { recursive: true, force: true })

  staging.clear()
}

// A published version: the installed copy when it is that version, else the cached install of an exact version, else installed alone with the project's registry config, scripts off, and kept in the cache when exact.
export async function npmVersion(name: string, version: string, cwd: string, temp: string): Promise<Version> {
  const installed = installedRoot(name, cwd)

  if (installed !== undefined && manifest(installed).version === version)
    return installedVersion(installed, version)

  const cached = EXACT.test(version) ? cacheOf(name, version) : undefined

  if (cached !== undefined && existsSync(join(cached, 'node_modules', name, 'package.json'))) {
    utimesSync(cached, new Date(), new Date())

    return installedVersion(realpathSync(join(cached, 'node_modules', name)), version)
  }

  if (cached !== undefined) {
    mkdirSync(dirname(cached), { recursive: true })
    pruneCache(dirname(cached))
  }

  const dir = cached === undefined ? mkdtempSync(join(temp, 'npm-')) : mkdtempSync(join(dirname(cached), '.staging-'))

  if (cached !== undefined)
    staging.add(dir)

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies: { [name]: version } }))

  for (const config of ['.npmrc', 'bunfig.toml']) {
    const found = nearest(config, cwd)

    if (found !== undefined)
      copyFileSync(found, join(dir, config))
  }

  const ran = await runCommand([process.execPath, 'install', '--ignore-scripts', '--no-summary'], { cwd: dir })

  // The registry config may hold a token: it leaves with the install.
  for (const config of ['.npmrc', 'bunfig.toml'])
    rmSync(join(dir, config), { force: true })

  if (ran.code !== 0) {
    dropStaging()
    fail(`could not install ${name}@${version}: ${ran.text.trim().split('\n').at(-1) ?? ''}`, 2)
  }

  if (cached === undefined)
    return installedVersion(realpathSync(join(dir, 'node_modules', name)), version)

  rmSync(cached, { recursive: true, force: true })
  renameSync(dir, cached)
  staging.delete(dir)

  return installedVersion(realpathSync(join(cached, 'node_modules', name)), version)
}

export function makeTemp(): string {
  return mkdtempSync(join(tmpdir(), 'api-'))
}
