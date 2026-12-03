import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { licenses } from '../src/commands/licenses'
import { auditLicenses, isCopyleft, isLicenseAllowed, normalizeLicense, scanInstalledLicenses } from '../src/licenses'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function runPkg(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', ...env } })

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

  test('isLicenseAllowed keeps SPDX parentheses: every AND term must be allowed, one OR branch is enough', () => {
    expect(isLicenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0', ['MIT', 'Unicode-3.0'])).toBe(true)
    expect(isLicenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0', ['Apache-2.0', 'Unicode-3.0'])).toBe(true)
    expect(isLicenseAllowed('MIT AND (Apache-2.0 OR ISC)', ['MIT', 'ISC'])).toBe(true)
    expect(isLicenseAllowed('MIT AND (Apache-2.0 OR ISC)', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('mit or apache-2.0', ['MIT'])).toBe(true)
  })

  test('AND binds tighter than OR', () => {
    expect(isLicenseAllowed('MIT OR Apache-2.0 AND GPL-3.0-only', ['MIT'])).toBe(true)
    expect(isLicenseAllowed('MIT OR Apache-2.0 AND GPL-3.0-only', ['Apache-2.0'])).toBe(false)
    expect(isLicenseAllowed('MIT OR Apache-2.0 AND GPL-3.0-only', ['Apache-2.0', 'GPL-3.0-only'])).toBe(true)
    expect(isCopyleft('GPL-3.0-only AND MIT OR Apache-2.0')).toBe(false)
    expect(isCopyleft('Apache-2.0 OR MIT AND GPL-3.0-only')).toBe(false)
    expect(isCopyleft('GPL-3.0-only OR MIT AND GPL-2.0-only')).toBe(true)
  })

  test('isCopyleft sees a copyleft term behind parentheses', () => {
    expect(isCopyleft('(MIT OR Apache-2.0) AND GPL-3.0-only')).toBe(true)
    expect(isCopyleft('MIT AND (GPL-3.0-only OR GPL-2.0-only)')).toBe(true)
    expect(isCopyleft('MIT AND (MIT OR GPL-3.0-only)')).toBe(false)
    expect(isCopyleft('((MIT))')).toBe(false)
  })

  test('WITH exceptions and + suffixes are part of their licence', () => {
    expect(isCopyleft('GPL-2.0-only WITH Classpath-exception-2.0')).toBe(true)
    expect(isCopyleft('GPL-2.0+')).toBe(true)
    expect(isLicenseAllowed('Apache-2.0 WITH LLVM-exception', ['Apache-2.0'])).toBe(true)
    expect(isLicenseAllowed('Apache-2.0 WITH LLVM-exception OR MIT', ['MIT'])).toBe(true)
    expect(isLicenseAllowed('GPL-2.0-or-later WITH Bison-exception-2.2 AND MIT', ['MIT'])).toBe(false)
  })

  test('an unbalanced expression is judged as one raw term, not guessed at', () => {
    expect(isLicenseAllowed('(MIT OR Apache-2.0', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('(MIT OR Apache-2.0', ['(MIT OR Apache-2.0'])).toBe(true)
    expect(isCopyleft('(MIT AND GPL-3.0-only')).toBe(false)
  })

  test('free-text licence names are recognised', () => {
    expect(isCopyleft('GPLv3')).toBe(true)
    expect(isCopyleft('GNU General Public License v3 (GPLv3)')).toBe(true)
    expect(isCopyleft('GNU Lesser General Public License v2 or later (LGPLv2+)')).toBe(true)
    expect(isCopyleft('MIT License')).toBe(false)
    expect(isLicenseAllowed('MIT License', ['MIT'])).toBe(true)
    expect(isLicenseAllowed('GPLv3', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('GPLv3', ['GPL-3.0-only'])).toBe(true)
    expect(isLicenseAllowed('Apache Software License', ['Apache-2.0'])).toBe(true)
    expect(isLicenseAllowed('GNU Lesser General Public License v2 or later (LGPLv2+)', ['LGPL-2.0-or-later'])).toBe(true)
    expect(isLicenseAllowed('GNU Lesser General Public License v2 (LGPLv2)', ['LGPL-2.0-or-later'])).toBe(false)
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

  test('PyPI: prefers License :: classifiers, reads the first line of a multi-line License field, maps free text', () => {
    const dir = temp('lic-uv-text-')
    const site = join(dir, '.venv', 'lib', 'python3.12', 'site-packages')
    const lock = (names: string[]) => names.map(name => `[[package]]\nname = "${name}"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\n`).join('\n')
    const meta = (name: string, headers: string) => {
      mkdirSync(join(site, `${name}-1.0.dist-info`), { recursive: true })
      writeFileSync(join(site, `${name}-1.0.dist-info`, 'METADATA'), `Name: ${name}\nVersion: 1.0\n${headers}\nA description mentioning License: GPL\n`)
    }

    meta('classified', 'License: See LICENSE file\nClassifier: License :: OSI Approved :: GNU General Public License v3 (GPLv3)\nClassifier: Programming Language :: Python')
    meta('multiline', 'License: MIT License\n        \n        Copyright (c) someone\n        Permission is hereby granted\nClassifier: Intended Audience :: Developers')
    meta('indented', 'License:\n        Apache License\n        Version 2.0, January 2004')
    meta('plain', 'License: GPLv3')
    meta('generic', 'License: BSD\nClassifier: License :: OSI Approved')
    writeFileSync(join(dir, 'uv.lock'), lock(['classified', 'multiline', 'indented', 'plain', 'generic']))

    expect(scanInstalledLicenses(dir).map(p => `${p.name}:${p.license}`)).toEqual([
      'classified:GPL-3.0-only',
      'generic:BSD',
      'indented:Apache-2.0',
      'multiline:MIT',
      'plain:GPL-3.0-only',
    ])
  })

  test('Cargo: reads the registry source under CARGO_HOME and labels what is absent as not installed', () => {
    const dir = temp('lic-cargo-reg-')
    const cargoHome = temp('lic-cargo-home-')
    const index = join(cargoHome, 'registry', 'src', 'index.crates.io-1949cf8c6b5b557f')

    mkdirSync(join(index, 'serde-1.0.0'), { recursive: true })
    writeFileSync(join(index, 'serde-1.0.0', 'Cargo.toml'), '[package]\nname = "serde"\nversion = "1.0.0"\nlicense = "MIT OR Apache-2.0"\n')
    writeFileSync(join(dir, 'Cargo.lock'), ['serde', 'ghost'].map(name => `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`).join('\n'))

    const installed = scanInstalledLicenses(dir, { CARGO_HOME: cargoHome })

    expect(installed).toEqual([
      { name: 'ghost', version: '1.0.0', ecosystem: 'crates.io', notInstalled: true },
      { name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0', ecosystem: 'crates.io' },
    ])

    const report = auditLicenses(installed, ['MIT'])

    expect(report.packages.find(p => p.name === 'ghost')).toMatchObject({ notInstalled: true, missing: false, disallowed: false, copyleft: false })
    expect(report.summary.find(row => row.license === '(not installed)')).toMatchObject({ count: 1, missing: false, disallowed: false })
    expect(report.flagged).toEqual([])
  })

  test('uv: packages absent from the venv are not installed, a venv package without a licence is missing', () => {
    const dir = temp('lic-uv-absent-')
    const site = join(dir, '.venv', 'lib', 'python3.12', 'site-packages', 'bare-1.0.dist-info')

    mkdirSync(site, { recursive: true })
    writeFileSync(join(site, 'METADATA'), 'Name: bare\nVersion: 1.0\nLicense: UNKNOWN\n')
    writeFileSync(join(dir, 'uv.lock'), ['bare', 'absent'].map(name => `[[package]]\nname = "${name}"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\n`).join('\n'))

    expect(scanInstalledLicenses(dir)).toEqual([
      { name: 'absent', version: '1.0', ecosystem: 'PyPI', notInstalled: true },
      { name: 'bare', version: '1.0', ecosystem: 'PyPI' },
    ])
  })
})

describe('pkg licenses CLI', () => {
  test('a Cargo project with nothing installed lists "not installed" and still exits 0 under --fail-on-disallowed', () => {
    const dir = temp('lic-cli-cargo-')
    const cargoHome = temp('lic-cli-cargo-home-')

    writeFileSync(join(dir, 'Cargo.lock'), `[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`)

    const res = runPkg(['licenses', dir, '--allow', 'MIT', '--fail-on-disallowed'], { CARGO_HOME: cargoHome })

    expect(res.code).toBe(0)
    expect(res.out).toContain('(not installed)')
    expect(res.out).not.toContain('missing')
  })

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
    const res = runPkg(['licenses', noNm])

    expect(res.code).toBe(2)
    expect(res.err).toContain('node_modules')

    const help = runPkg(['licenses', '--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('Exit codes:')
    expect(help.out).toContain('--fail-on-disallowed')
    expect(help.out).toContain('--allow')

    const unknown = runPkg(['licenses', '--no-such-option'])

    expect(unknown.code).toBe(2)
  })
})
