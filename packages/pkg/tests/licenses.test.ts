import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { licenses } from '../src/commands/licenses'
import { auditLicenses, isCopyleft, normalizeLicense, scanInstalledLicenses } from '../src/licenses'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function runPkg(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

function writePkg(base: string, rel: string, manifest: Record<string, unknown>) {
  const dir = join(base, rel)

  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
}

describe('licenses helpers', () => {
  test('isCopyleft respects SPDX OR/AND logic', () => {
    expect(isCopyleft('MIT')).toBe(false)
    expect(isCopyleft('Apache-2.0')).toBe(false)
    expect(isCopyleft('GPL-3.0-only')).toBe(true)
    expect(isCopyleft('AGPL-3.0-or-later')).toBe(true)
    expect(isCopyleft('LGPL-2.1-only')).toBe(true)
    expect(isCopyleft('MPL-2.0')).toBe(true)
    expect(isCopyleft('(MIT OR GPL-3.0-only)')).toBe(false)
    expect(isCopyleft('MIT AND GPL-3.0-only')).toBe(true)
    expect(isCopyleft('GPL-2.0-only OR GPL-3.0-only')).toBe(true)
  })

  test('normalizeLicense handles strings, objects and arrays', () => {
    expect(normalizeLicense('MIT')).toBe('MIT')
    expect(normalizeLicense({ type: 'ISC' })).toBe('ISC')
    expect(normalizeLicense(['MIT', 'Apache-2.0'])).toBe('MIT OR Apache-2.0')
    expect(normalizeLicense([{ type: 'BSD-3-Clause' }])).toBe('BSD-3-Clause')
    expect(normalizeLicense('')).toBeUndefined()
    expect(normalizeLicense(undefined)).toBeUndefined()
  })
})

describe('scanInstalledLicenses', () => {
  test('reads node_modules including scoped and nested packages', () => {
    const dir = temp('lic-nm-')

    writePkg(dir, 'node_modules/mit-lib', { name: 'mit-lib', version: '1.0.0', license: 'MIT' })
    writePkg(dir, 'node_modules/@acme/scoped', { name: '@acme/scoped', version: '2.0.0', license: 'Apache-2.0' })
    writePkg(dir, 'node_modules/mit-lib/node_modules/gpl-dep', { name: 'gpl-dep', version: '0.5.0', license: 'GPL-3.0-only' })
    writePkg(dir, 'node_modules/.bun/bun-only@1.0.0/node_modules/bun-only', { name: 'bun-only', version: '1.0.0', license: 'ISC' })
    writePkg(dir, 'node_modules/unlicensed', { name: 'unlicensed', version: '1.0.0' })

    const installed = scanInstalledLicenses(dir)

    expect(installed.map(p => `${p.name}@${p.version}:${p.license ?? 'NONE'}`)).toEqual([
      '@acme/scoped@2.0.0:Apache-2.0',
      'bun-only@1.0.0:ISC',
      'gpl-dep@0.5.0:GPL-3.0-only',
      'mit-lib@1.0.0:MIT',
      'unlicensed@1.0.0:NONE',
    ])

    const report = auditLicenses(installed, ['MIT', 'Apache-2.0', 'ISC'])

    expect(report.total).toBe(5)
    expect(report.flagged.map(p => p.name)).toEqual(['gpl-dep', 'unlicensed'])
    expect(report.flagged.find(p => p.name === 'gpl-dep')).toMatchObject({ copyleft: true, disallowed: true, missing: false })
    expect(report.flagged.find(p => p.name === 'unlicensed')).toMatchObject({ copyleft: false, disallowed: true, missing: true })
  })

  test('reads package-lock.json when node_modules is absent', () => {
    const dir = temp('lic-pkglock-')

    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        'node_modules/zod': { version: '3.23.0', license: 'MIT' },
        'node_modules/gpl-pkg': { version: '1.0.0', license: 'GPL-3.0-only' },
      },
    }))

    const installed = scanInstalledLicenses(dir)

    expect(installed).toEqual([
      { name: 'gpl-pkg', version: '1.0.0', license: 'GPL-3.0-only', ecosystem: 'npm' },
      { name: 'zod', version: '3.23.0', license: 'MIT', ecosystem: 'npm' },
    ])
  })

  test('reads composer.lock, Cargo.lock (with vendor) and uv.lock (with .venv)', () => {
    const phpDir = temp('lic-composer-')

    writeFileSync(join(phpDir, 'composer.lock'), JSON.stringify({
      'packages': [{ name: 'psr/log', version: 'v3.0.0', license: ['MIT'] }],
      'packages-dev': [{ name: 'phpunit/phpunit', version: '11.0.0', license: ['BSD-3-Clause'] }],
    }))
    expect(scanInstalledLicenses(phpDir).map(p => `${p.name}:${p.license}`)).toEqual(['phpunit/phpunit:BSD-3-Clause', 'psr/log:MIT'])

    const rustDir = temp('lic-cargo-')

    mkdirSync(join(rustDir, 'vendor', 'serde-1.0.0'), { recursive: true })
    writeFileSync(join(rustDir, 'vendor', 'serde-1.0.0', 'Cargo.toml'), '[package]\nname = "serde"\nlicense = "MIT OR Apache-2.0"\n')
    writeFileSync(join(rustDir, 'Cargo.lock'), `[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`)
    expect(scanInstalledLicenses(rustDir)).toEqual([{ name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0', ecosystem: 'crates.io' }])

    const pyDir = temp('lic-uv-')
    const distInfo = join(pyDir, '.venv', 'lib', 'python3.12', 'site-packages', 'httpx-0.27.0.dist-info')

    mkdirSync(distInfo, { recursive: true })
    writeFileSync(join(distInfo, 'METADATA'), 'Name: httpx\nVersion: 0.27.0\nLicense-Expression: BSD-3-Clause\n')
    writeFileSync(join(pyDir, 'uv.lock'), `[[package]]\nname = "httpx"\nversion = "0.27.0"\nsource = { registry = "https://pypi.org/simple" }\n`)
    expect(scanInstalledLicenses(pyDir)).toEqual([{ name: 'httpx', version: '0.27.0', license: 'BSD-3-Clause', ecosystem: 'PyPI' }])
  })
})

describe('pkg licenses CLI', () => {
  test('honors .pkgrc.json allowlist, --allow, --fail-on-disallowed and --json', async () => {
    const dir = temp('lic-cli-')

    writeFileSync(join(dir, '.pkgrc.json'), JSON.stringify({ licenses: ['MIT'] }))
    writePkg(dir, 'node_modules/a', { name: 'a', version: '1.0.0', license: 'MIT' })
    writePkg(dir, 'node_modules/b', { name: 'b', version: '1.0.0', license: 'Apache-2.0' })
    writePkg(dir, 'node_modules/c', { name: 'c', version: '1.0.0', license: 'GPL-3.0-only' })

    // Default exits 0 even with disallowed packages, while flagging them
    const report = await capture(async () => licenses([dir]))

    expect(report.result).toBe(0)
    expect(report.out).toContain('GPL-3.0-only')
    expect(report.out).toContain('disallowed')
    expect(report.out).toContain('copyleft')

    // --fail-on-disallowed exits 1 when disallowed licences exist
    const failRes = await capture(async () => licenses([dir, '--fail-on-disallowed']))

    expect(failRes.result).toBe(1)

    // --allow extends the allowlist (comma-separated and repeatable)
    const allowed = await capture(async () => licenses([dir, '--allow', 'Apache-2.0,GPL-3.0-only', '--fail-on-disallowed', '--json']))

    expect(allowed.result).toBe(0)
    const parsed = JSON.parse(allowed.out) as { total: number, allowlist: string[], flagged: { name: string, disallowed: boolean, copyleft: boolean }[] }

    expect(parsed.total).toBe(3)
    expect(parsed.allowlist).toEqual(['MIT', 'Apache-2.0', 'GPL-3.0-only'])
    // c is still flagged as copyleft even though allowed, and not disallowed
    expect(parsed.flagged).toHaveLength(1)
    expect(parsed.flagged[0]).toMatchObject({ name: 'c', disallowed: false, copyleft: true })
  })

  test('fails with exit 2 when bun.lock exists without node_modules, and handles --help / unknown option', () => {
    const noNm = temp('lic-nonm-')

    writeFileSync(join(noNm, 'bun.lock'), '{}')
    const res = runPkg('licenses', noNm)

    expect(res.code).toBe(2)
    expect(res.err).toContain('node_modules')

    const help = runPkg('licenses', '--help')

    expect(help.code).toBe(0)
    expect(help.out).toContain('Exit codes:')
    expect(help.out).toContain('--fail-on-disallowed')
    expect(help.out).toContain('--allow')

    const unknown = runPkg('licenses', '--no-such-option')

    expect(unknown.code).toBe(2)
  })
})
