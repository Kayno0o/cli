import type { Host, Result } from './check-tools'
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'
import { cacheFolder, CLI_FOLDER, formatSize, readUserConfig, setConfigKey, updateMainConfig } from '@kaynooo/cli-kit'
import { AOT_SHIM_PREFIX, aotShimTarget, binDir, declaredBins, firstLine, INFO_AT_ONCE, isInstalled, ownBin, readJson, TOOLS } from './check-tools'

export { aotShimTarget }

const AOT_EXT = '.aot'
const AOT_BUN_FLOOR = '>=1.5.0'

export interface AotEntry {
  package: string
  source: string
  mtimeMs: number
  size: number
  aotBytes: number
}

export interface AotManifest {
  bunVersion: string
  entries: Record<string, AotEntry>
}

export interface AotBinTarget {
  bin: string
  package: string
  source: string
  mtimeMs: number
  size: number
}

export interface AotBinStatus {
  bin: string
  package: string
  source: string
  state: 'compiled' | 'stale' | 'unshimmed' | 'js'
  aotBytes: number
}

export interface AotStatus {
  enabled: boolean
  bunVersion: string
  cacheDir: string
  manifestBunVersion: string | undefined
  bins: AotBinStatus[]
  orphans: string[]
  totalBytes: number
}

export interface AotSyncResult {
  compiled: { bin: string, aotBytes: number, ms: number }[]
  shimmed: string[]
  upToDate: string[]
  removed: string[]
  failed: { bin: string, error: string }[]
  totalBytes: number
}

export interface AotDisableResult {
  restored: string[]
  removedShims: string[]
  removedCache: boolean
}

function shellQuote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

// Where local `--no-compile-runtime` `.aot` artifacts and their manifest live.
export function aotDir(home: string, env: Record<string, string | undefined> = process.env): string {
  return join(cacheFolder({ home, env }), CLI_FOLDER, 'aot')
}

export function aotEnabled(host: Host, env: Record<string, string | undefined> = process.env): boolean {
  const cfg = readUserConfig('cli', { home: host.home, xdg: env.XDG_CONFIG_HOME })

  return cfg.aot === true
}

export function setAotEnabled(host: Host, enabled: boolean, env: Record<string, string | undefined> = process.env): boolean {
  return updateMainConfig((data) => {
    setConfigKey(data, 'cli.aot', enabled)
  }, { home: host.home, xdg: env.XDG_CONFIG_HOME })
}

export function hasAotShims(host: Host): boolean {
  const dir = binDir(host)
  let names: string[]

  try {
    names = readdirSync(dir)
  }
  catch {
    return false
  }

  return names.some(name => aotShimTarget(join(dir, name)) !== undefined)
}

export function aotShimSource(source: string, aotPath: string): string {
  return [
    '#!/bin/sh',
    `${AOT_SHIM_PREFIX}${source}`,
    `[ -f ${shellQuote(aotPath)} ] && exec bun --aot-program-file ${shellQuote(aotPath)} "$@"`,
    `exec bun --no-env-file --config=/dev/null ${shellQuote(source)} "$@"`,
    '',
  ].join('\n')
}

export function aotCompileArgv(source: string, outfile: string): string[] {
  return [
    'bun',
    'compile',
    '--no-compile-runtime',
    '--compile-in-place',
    '--no-compile-function-source',
    '--disallow-code-generation-from-strings=strict',
    source,
    '--outfile',
    outfile,
  ]
}

function readManifest(dir: string): AotManifest | undefined {
  const data = readJson<Partial<AotManifest>>(join(dir, 'manifest.json'))

  if (data === undefined || typeof data.bunVersion !== 'string' || typeof data.entries !== 'object' || data.entries === null)
    return undefined

  return { bunVersion: data.bunVersion, entries: data.entries }
}

function writeManifest(dir: string, manifest: AotManifest): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const tmp = join(dir, `manifest.json.tmp-${process.pid}-${Date.now()}`)

  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, join(dir, 'manifest.json'))
}

function writeShimAtomic(binPath: string, content: string): void {
  mkdirSync(join(binPath, '..'), { recursive: true })

  const tmp = `${binPath}.aot-tmp-${process.pid}-${Date.now()}`

  writeFileSync(tmp, content, { mode: 0o755 })
  chmodSync(tmp, 0o755)
  renameSync(tmp, binPath)
}

function restoreSymlinkAtomic(binPath: string, source: string): void {
  const dir = join(binPath, '..')
  const tmp = `${binPath}.aot-tmp-${process.pid}-${Date.now()}`

  rmSync(tmp, { force: true })
  symlinkSync(relative(dir, source), tmp)
  renameSync(tmp, binPath)
}

function installedTargets(host: Host): AotBinTarget[] {
  const targets: AotBinTarget[] = []

  for (const [pkg, fallback] of Object.entries(TOOLS)) {
    if (!isInstalled(host, pkg))
      continue

    for (const bin of declaredBins(host, pkg, fallback)) {
      const raw = ownBin(host, pkg, bin)

      if (raw === undefined || !existsSync(raw))
        continue

      let source = raw

      try {
        source = realpathSync(raw)
      }
      catch {}

      const stat = statSync(source, { throwIfNoEntry: false })

      if (stat === undefined || !stat.isFile())
        continue

      targets.push({ bin, package: pkg, source, mtimeMs: stat.mtimeMs, size: stat.size })
    }
  }

  return targets
}

function orphanAotFiles(dir: string, validBins: ReadonlySet<string>): string[] {
  let names: string[]

  try {
    names = readdirSync(dir)
  }
  catch {
    return []
  }

  return names
    .filter(name => name.endsWith(AOT_EXT) && !validBins.has(name.slice(0, -AOT_EXT.length)))
    .map(name => name.slice(0, -AOT_EXT.length))
    .sort()
}

export function aotStatus(host: Host, env: Record<string, string | undefined> = process.env): AotStatus {
  const enabled = aotEnabled(host, env)
  const dir = aotDir(host.home, env)
  const binsFolder = binDir(host)
  const manifest = readManifest(dir)
  const targets = installedTargets(host)
  const validBins = new Set(targets.map(each => each.bin))
  const orphans = orphanAotFiles(dir, validBins)
  const bunMatches = manifest?.bunVersion === host.bunVersion
  const bins: AotBinStatus[] = []
  let totalBytes = 0

  for (const target of targets) {
    const aotPath = join(dir, `${target.bin}${AOT_EXT}`)
    const entry = manifest?.entries[target.bin]
    const aotStat = statSync(aotPath, { throwIfNoEntry: false })
    const aotBytes = aotStat?.size ?? 0

    totalBytes += aotBytes

    const freshArtifact = bunMatches
      && entry !== undefined
      && aotStat !== undefined
      && entry.source === target.source
      && entry.mtimeMs === target.mtimeMs
      && entry.size === target.size
    const shimmed = aotShimTarget(join(binsFolder, target.bin)) === target.source

    let state: AotBinStatus['state']

    if (freshArtifact && shimmed)
      state = 'compiled'
    else if (freshArtifact)
      state = 'unshimmed'
    else if (aotStat !== undefined || shimmed)
      state = 'stale'
    else
      state = 'js'

    bins.push({ bin: target.bin, package: target.package, source: target.source, state, aotBytes })
  }

  for (const orphan of orphans) {
    const stat = statSync(join(dir, `${orphan}${AOT_EXT}`), { throwIfNoEntry: false })

    totalBytes += stat?.size ?? 0
  }

  return { enabled, bunVersion: host.bunVersion, cacheDir: dir, manifestBunVersion: manifest?.bunVersion, bins, orphans, totalBytes }
}

export async function syncAot(
  host: Host,
  { rebuild = false, dryRun = false, env = process.env, onProgress }: {
    rebuild?: boolean
    dryRun?: boolean
    env?: Record<string, string | undefined>
    onProgress?: (done: number, total: number, bin: string) => void
  } = {},
): Promise<AotSyncResult> {
  const dir = aotDir(host.home, env)
  const binsFolder = binDir(host)
  const existing = readManifest(dir)
  const bunMatches = !rebuild && existing?.bunVersion === host.bunVersion
  const targets = installedTargets(host)
  const validBins = new Set(targets.map(each => each.bin))
  const orphans = orphanAotFiles(dir, validBins)
  const toCompile: AotBinTarget[] = []
  const toShimOnly: AotBinTarget[] = []
  const upToDate: string[] = []
  const nextEntries: Record<string, AotEntry> = {}

  for (const target of targets) {
    const aotPath = join(dir, `${target.bin}${AOT_EXT}`)
    const entry = existing?.entries[target.bin]
    const aotStat = statSync(aotPath, { throwIfNoEntry: false })
    const freshArtifact = bunMatches
      && entry !== undefined
      && aotStat !== undefined
      && entry.source === target.source
      && entry.mtimeMs === target.mtimeMs
      && entry.size === target.size
    const shimmed = aotShimTarget(join(binsFolder, target.bin)) === target.source

    if (freshArtifact) {
      nextEntries[target.bin] = { ...entry, aotBytes: aotStat.size }

      if (shimmed)
        upToDate.push(target.bin)
      else
        toShimOnly.push(target)
    }
    else {
      toCompile.push(target)
    }
  }

  if (dryRun) {
    return {
      compiled: toCompile.map(each => ({ bin: each.bin, aotBytes: 0, ms: 0 })),
      shimmed: toShimOnly.map(each => each.bin),
      upToDate,
      removed: orphans,
      failed: [],
      totalBytes: Object.values(nextEntries).reduce((sum, entry) => sum + entry.aotBytes, 0),
    }
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const compiled: { bin: string, aotBytes: number, ms: number }[] = []
  const failed: { bin: string, error: string }[] = []
  const shimmed: string[] = []

  for (const target of toShimOnly) {
    const aotPath = join(dir, `${target.bin}${AOT_EXT}`)

    writeShimAtomic(join(binsFolder, target.bin), aotShimSource(target.source, aotPath))
    shimmed.push(target.bin)
  }

  let finished = 0
  let cursor = 0
  const concurrency = Math.max(1, Math.min(INFO_AT_ONCE, toCompile.length))

  const worker = async () => {
    for (;;) {
      const index = cursor++

      if (index >= toCompile.length)
        return

      const target = toCompile[index]!
      const aotPath = join(dir, `${target.bin}${AOT_EXT}`)
      const tmpOut = `${aotPath}.tmp-${process.pid}-${Date.now()}-${index}`
      const started = performance.now()
      const ran = await host.run(aotCompileArgv(target.source, tmpOut))
      const ms = performance.now() - started

      if (ran.code !== 0 || !existsSync(tmpOut)) {
        rmSync(tmpOut, { force: true })
        failed.push({ bin: target.bin, error: firstLine(ran.stderr || ran.stdout) || `exit ${ran.code}` })
      }
      else {
        renameSync(tmpOut, aotPath)
        writeShimAtomic(join(binsFolder, target.bin), aotShimSource(target.source, aotPath))

        const aotBytes = statSync(aotPath).size

        nextEntries[target.bin] = { package: target.package, source: target.source, mtimeMs: target.mtimeMs, size: target.size, aotBytes }
        compiled.push({ bin: target.bin, aotBytes, ms })
      }

      finished++
      onProgress?.(finished, toCompile.length, target.bin)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, async () => worker()))

  for (const orphan of orphans)
    rmSync(join(dir, `${orphan}${AOT_EXT}`), { force: true })

  writeManifest(dir, { bunVersion: host.bunVersion, entries: nextEntries })

  const totalBytes = Object.values(nextEntries).reduce((sum, entry) => sum + entry.aotBytes, 0)

  return { compiled, shimmed, upToDate, removed: orphans, failed, totalBytes }
}

// Restores symlinks for every AOT-shimmed bin in `$BUN_INSTALL/bin` and removes the local `.aot` cache.
export function disableAot(host: Host, { dryRun = false, env = process.env }: { dryRun?: boolean, env?: Record<string, string | undefined> } = {}): AotDisableResult {
  const dir = binDir(host)
  const cache = aotDir(host.home, env)
  const restored: string[] = []
  const removedShims: string[] = []
  let names: string[] = []

  try {
    names = readdirSync(dir)
  }
  catch {}

  for (const name of names.sort()) {
    const binPath = join(dir, name)
    const target = aotShimTarget(binPath)

    if (target === undefined)
      continue

    if (existsSync(target)) {
      if (!dryRun)
        restoreSymlinkAtomic(binPath, target)

      restored.push(name)
    }
    else {
      if (!dryRun)
        rmSync(binPath, { force: true })

      removedShims.push(name)
    }
  }

  const removedCache = existsSync(cache)

  if (!dryRun && removedCache)
    rmSync(cache, { recursive: true, force: true })

  return { restored, removedShims, removedCache }
}

// Removes cached `.aot` files and manifest entries for removed bins.
export function pruneAotBins(host: Host, bins: readonly string[], env: Record<string, string | undefined> = process.env): void {
  if (bins.length === 0)
    return

  const dir = aotDir(host.home, env)

  for (const bin of bins)
    rmSync(join(dir, `${bin}${AOT_EXT}`), { force: true })

  const manifest = readManifest(dir)

  if (manifest === undefined)
    return

  let changed = false

  for (const bin of bins) {
    if (bin in manifest.entries) {
      delete manifest.entries[bin]
      changed = true
    }
  }

  if (changed)
    writeManifest(dir, manifest)
}

export function checkAot(host: Host, env: Record<string, string | undefined> = process.env): Result {
  const status = aotStatus(host, env)

  if (!status.enabled) {
    const active = status.bins.filter(each => each.state === 'compiled' || each.state === 'stale').length

    if (active === 0 && status.orphans.length === 0)
      return { check: 'aot', ok: true, detail: 'disabled (run `cli aot` to compile installed bins locally)' }

    return {
      check: 'aot',
      ok: false,
      detail: `disabled in config, but ${active} AOT shim(s) or ${status.orphans.length} cached .aot file(s) remain`,
      fix: 'cli aot off',
      apply: async (on) => {
        disableAot(on, { env })

        return Promise.resolve(undefined)
      },
    }
  }

  if (!Bun.semver.satisfies(host.bunVersion, AOT_BUN_FLOOR))
    return { check: 'aot', ok: false, detail: `Bun ${host.bunVersion} is too old for --no-compile-runtime AOT (needs ${AOT_BUN_FLOOR})`, fix: 'bun upgrade' }

  const pending = status.bins.filter(each => each.state !== 'compiled')

  if (pending.length === 0 && status.orphans.length === 0)
    return { check: 'aot', ok: true, detail: `${status.bins.length} ${status.bins.length === 1 ? 'bin' : 'bins'} compiled (${formatSize(status.totalBytes)}) for bun ${host.bunVersion}` }

  const parts: string[] = []

  if (status.manifestBunVersion !== undefined && status.manifestBunVersion !== host.bunVersion)
    parts.push(`compiled for bun ${status.manifestBunVersion}, host is ${host.bunVersion}`)

  if (pending.length > 0) {
    const shown = pending.slice(0, 5).map(each => each.bin).join(', ')
    const more = pending.length > 5 ? ` +${pending.length - 5} more` : ''

    parts.push(`${pending.length} ${pending.length === 1 ? 'bin' : 'bins'} need AOT compile (${shown}${more})`)
  }

  if (status.orphans.length > 0)
    parts.push(`${status.orphans.length} orphaned .aot cache file(s)`)

  return {
    check: 'aot',
    ok: false,
    detail: parts.join('; '),
    fix: 'cli aot',
    apply: async (on) => {
      const synced = await syncAot(on, { env })

      return synced.failed.length > 0 ? synced.failed.map(each => `${each.bin}: ${each.error}`).join('; ') : undefined
    },
  }
}
