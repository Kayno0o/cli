import type { Host } from '../src/checks'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { readUserConfig } from '@kaynooo/cli-kit'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { aotDir, aotEnabled, aotShimSource, aotShimTarget, aotStatus, checkAot, disableAot, syncAot } from '../src/aot'
import { binDir, checkDeadBins, deadBins, runChecks } from '../src/checks'
import { aot } from '../src/commands/aot'

const temp = tempDirs()

function fakeHost(
  installed: Record<string, { version: string, bins: Record<string, string> }> = {},
  { bunVersion = '1.5.0', compile }: {
    bunVersion?: string
    compile?: (argv: string[]) => Promise<{ code: number, stdout: string, stderr: string }> | { code: number, stdout: string, stderr: string }
  } = {},
): { host: Host, env: Record<string, string>, calls: string[][] } {
  const root = temp()
  const home = join(root, 'home')
  const bunInstall = join(home, '.bun')
  const globalModules = join(bunInstall, 'install', 'global', 'node_modules')
  const binsFolder = join(bunInstall, 'bin')
  const xdgConfig = join(home, '.config')
  const xdgCache = join(home, '.cache')

  mkdirSync(globalModules, { recursive: true })
  mkdirSync(binsFolder, { recursive: true })
  mkdirSync(xdgConfig, { recursive: true })
  mkdirSync(xdgCache, { recursive: true })

  for (const [pkg, meta] of Object.entries(installed)) {
    const pkgDir = join(globalModules, pkg)

    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkg, version: meta.version, bin: meta.bins }))

    for (const [bin, rel] of Object.entries(meta.bins)) {
      const target = join(pkgDir, rel)

      writeFileSync(target, `#!/bin/sh\n// 2>/dev/null; exec bun "$0" "$@"\nconsole.log(${JSON.stringify(`${bin} ${meta.version}`)})\n`, { mode: 0o755 })
      symlinkSync(relative(binsFolder, target), join(binsFolder, bin))
    }
  }

  const calls: string[][] = []
  const host: Host = {
    home,
    globalModules,
    bunVersion,
    shell: 'fish',
    which: bin => existsSync(join(binsFolder, bin)) ? join(binsFolder, bin) : null,
    run: async (argv) => {
      calls.push(argv)

      if (compile !== undefined)
        return compile(argv)

      if (argv[0] === 'bun' && argv[1] === 'compile') {
        const outIdx = argv.indexOf('--outfile')
        const outPath = argv[outIdx + 1]!

        writeFileSync(outPath, `fake-aot:${argv[outIdx - 1]}`)

        return { code: 0, stdout: '', stderr: '' }
      }

      return { code: 0, stdout: '', stderr: '' }
    },
  }

  return { host, env: { XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache }, calls }
}

describe('local AOT compilation in cli', () => {
  test('syncAot compiles installed bins, writes fallback shims, and skips unchanged bins on re-run', async () => {
    const { host, env, calls } = fakeHost({
      '@kaynooo/cli-edit': { version: '0.15.0', bins: { sub: './dist/cli.js' } },
      '@kaynooo/cli-view': { version: '0.11.0', bins: { view: './dist/view.js' } },
    })

    const first = await syncAot(host, { env })

    expect(first.failed).toEqual([])
    expect(first.compiled.map(each => each.bin).sort()).toEqual(['sub', 'view'])
    expect(first.upToDate).toEqual([])
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('--no-compile-runtime')
    expect(calls[0]).toContain('--compile-in-place')
    expect(calls[0]).toContain('--disallow-code-generation-from-strings=strict')

    const subShim = join(binDir(host), 'sub')
    const subSource = join(host.globalModules, '@kaynooo/cli-edit/dist/cli.js')

    expect(lstatSync(subShim).isSymbolicLink()).toBe(false)
    expect(aotShimTarget(subShim)).toBe(subSource)
    expect(existsSync(join(aotDir(host.home, env), 'sub.aot'))).toBe(true)

    const second = await syncAot(host, { env })

    expect(second.compiled).toEqual([])
    expect(second.shimmed).toEqual([])
    expect(second.upToDate.sort()).toEqual(['sub', 'view'])
    expect(calls).toHaveLength(2)
  })

  test('re-shims without recompiling when bun install -g restores a symlink, and recompiles when source or bunVersion changes', async () => {
    const { host, env, calls } = fakeHost({
      '@kaynooo/cli-edit': { version: '0.15.0', bins: { sub: './dist/cli.js' } },
    })

    await syncAot(host, { env })
    expect(calls).toHaveLength(1)

    // Overwriting the shim back to a symlink (without changing dist/cli.js) only re-shims.
    const subBin = join(binDir(host), 'sub')
    const subSource = join(host.globalModules, '@kaynooo/cli-edit/dist/cli.js')

    rmSync(subBin)
    symlinkSync(relative(binDir(host), subSource), subBin)
    expect(aotStatus(host, env).bins[0]?.state).toBe('unshimmed')

    const reshimmed = await syncAot(host, { env })

    expect(reshimmed.compiled).toEqual([])
    expect(reshimmed.shimmed).toEqual(['sub'])
    expect(calls).toHaveLength(1)

    // Updating the JS bundle forces a recompile.
    writeFileSync(subSource, `${readFileSync(subSource, 'utf8')}\n// updated\n`)
    expect(aotStatus(host, env).bins[0]?.state).toBe('stale')

    const updated = await syncAot(host, { env })

    expect(updated.compiled.map(each => each.bin)).toEqual(['sub'])
    expect(calls).toHaveLength(2)

    // Upgrading Bun forces a recompile even when dist/cli.js is unchanged.
    const upgradedHost: Host = { ...host, bunVersion: '1.5.1' }
    const check = checkAot(upgradedHost, env)

    expect(aotStatus(upgradedHost, env).bins[0]?.state).toBe('stale')
    expect(check.ok).toBe(false)
    expect(check.detail).toContain('disabled in config')
  })

  test('checkAot validates Bun floor, staleness, orphans, and disables cleanly via disableAot', async () => {
    const { host, env } = fakeHost({
      '@kaynooo/cli-edit': { version: '0.15.0', bins: { sub: './dist/cli.js' } },
    })
    const prevConfig = process.env.XDG_CONFIG_HOME
    const prevCache = process.env.XDG_CACHE_HOME

    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME
    process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME

    try {
      expect(aotEnabled(host, env)).toBe(false)
      expect(await aot([], host)).toBe(0)
      expect(aotEnabled(host, env)).toBe(true)
      expect(readUserConfig('cli', { home: host.home, xdg: env.XDG_CONFIG_HOME }).aot).toBe(true)

      expect(checkAot(host, env).ok).toBe(true)

      // Orphaned .aot cache file triggers checkAot failure and gets pruned by its apply hook.
      const orphan = join(aotDir(host.home, env), 'removed.aot')

      writeFileSync(orphan, 'stale')

      const withOrphan = checkAot(host, env)

      expect(withOrphan.ok).toBe(false)
      expect(withOrphan.detail).toContain('orphaned')
      expect(await withOrphan.apply!(host)).toBeUndefined()
      expect(existsSync(orphan)).toBe(false)
      expect(checkAot(host, env).ok).toBe(true)

      // Old Bun reports failure with bun upgrade fix.
      const oldBunCheck = checkAot({ ...host, bunVersion: '1.4.4' }, env)

      expect(oldBunCheck.ok).toBe(false)
      expect(oldBunCheck.fix).toBe('bun upgrade')

      // `cli aot off` disables config, restores symlink, and removes cache folder.
      expect(await aot(['off'], host)).toBe(0)
      expect(aotEnabled(host, env)).toBe(false)
      expect(existsSync(aotDir(host.home, env))).toBe(false)

      const subBin = join(binDir(host), 'sub')

      expect(lstatSync(subBin).isSymbolicLink()).toBe(true)
      expect(readlinkSync(subBin)).toBe('../install/global/node_modules/@kaynooo/cli-edit/dist/cli.js')
    }
    finally {
      if (prevConfig === undefined)
        delete process.env.XDG_CONFIG_HOME
      else
        process.env.XDG_CONFIG_HOME = prevConfig

      if (prevCache === undefined)
        delete process.env.XDG_CACHE_HOME
      else
        process.env.XDG_CACHE_HOME = prevCache
    }
  })

  test('deadBins detects and removes AOT shims whose package binary disappeared', async () => {
    const { host, env } = fakeHost({
      '@kaynooo/cli-edit': { version: '0.15.0', bins: { sub: './dist/cli.js' } },
    })

    await syncAot(host, { env })
    rmSync(join(host.globalModules, '@kaynooo/cli-edit/dist/cli.js'))

    expect(deadBins(host)).toEqual(['sub'])

    const check = checkDeadBins(host)

    expect(check.ok).toBe(false)
    expect(await check.apply!(host)).toBeUndefined()
    expect(existsSync(join(binDir(host), 'sub'))).toBe(false)
  })

  test('generated shim executes the real .aot binary and falls back to JS when the .aot file is removed', async () => {
    const root = temp()
    const source = join(root, 'hello.js')
    const aotPath = join(root, 'hello.aot')
    const shimPath = join(root, 'hello')

    writeFileSync(source, 'console.log("ok:" + process.argv.slice(2).join(","))\n')

    const compiled = Bun.spawnSync([
      process.execPath,
      'compile',
      '--no-compile-runtime',
      '--compile-in-place',
      '--no-compile-function-source',
      '--disallow-code-generation-from-strings=strict',
      source,
      '--outfile',
      aotPath,
    ], { stdout: 'pipe', stderr: 'pipe' })

    expect(compiled.exitCode).toBe(0)

    writeFileSync(shimPath, aotShimSource(source, aotPath), { mode: 0o755 })

    const viaAot = Bun.spawnSync([shimPath, 'a', 'b'], { stdout: 'pipe', stderr: 'pipe' })

    expect(viaAot.exitCode).toBe(0)
    expect(viaAot.stdout.toString().trim()).toBe('ok:a,b')

    // Clearing the cache must still execute transparently via JS fallback.
    rmSync(aotPath)

    const viaFallback = Bun.spawnSync([shimPath, 'c', 'd'], { stdout: 'pipe', stderr: 'pipe' })

    expect(viaFallback.exitCode).toBe(0)
    expect(viaFallback.stdout.toString().trim()).toBe('ok:c,d')
  })

  test('runChecks omits aot when disabled and clean, and includes it when shims exist', async () => {
    const { host, env } = fakeHost({
      '@kaynooo/cli-edit': { version: '0.15.0', bins: { sub: './dist/cli.js' } },
    })
    const prevConfig = process.env.XDG_CONFIG_HOME
    const prevCache = process.env.XDG_CACHE_HOME

    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME
    process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME

    try {
      const clean = await runChecks(host, [], { offline: true })

      expect(clean.some(result => result.check === 'aot')).toBe(false)

      await syncAot(host, { env })

      const withShims = await runChecks(host, [], { offline: true })

      expect(withShims.some(result => result.check === 'aot')).toBe(true)

      disableAot(host, { env })
    }
    finally {
      if (prevConfig === undefined)
        delete process.env.XDG_CONFIG_HOME
      else
        process.env.XDG_CONFIG_HOME = prevConfig

      if (prevCache === undefined)
        delete process.env.XDG_CACHE_HOME
      else
        process.env.XDG_CACHE_HOME = prevCache
    }
  })
})
