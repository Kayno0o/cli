import type { AuditContext } from '../src/commands/audit'
import type { Fetcher } from '../src/registry'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseBunLock } from '@kaynooo/cli-kit/audit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { advisoriesFor, filterAdvisories, fixedVersion } from '../src/advisories'
import { audit, auditPackages, renderAudit } from '../src/commands/audit'
import { checkPackage } from '../src/commands/check'
import { loadSettings, parseSettings } from '../src/config'
import { isLicenseAllowed } from '../src/licenses'
import { productionPackages } from '../src/lockfile'

const temp = tempDirs()

const NOW = Date.parse('2026-09-01T00:00:00Z')
const OLD = '2026-01-01T00:00:00.000Z'

function packument(name: string, versions: Record<string, { license?: string }>) {
  return { 'name': name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, 'time': Object.fromEntries(Object.keys(versions).map(each => [each, OLD])), 'versions': Object.fromEntries(Object.entries(versions).map(([version, more]) => [version, { version, ...more }])) }
}

const PACKUMENTS: Record<string, unknown> = {
  'https://registry.npmjs.org/mit-lib': packument('mit-lib', { '1.0.0': { license: 'MIT' } }),
  'https://registry.npmjs.org/gpl-lib': packument('gpl-lib', { '2.0.0': { license: 'GPL-3.0-only' } }),
  'https://registry.npmjs.org/evil-lib': packument('evil-lib', { '1.0.0': { license: 'MIT' } }),
  'https://registry.npmjs.org/@evil%2fscoped': packument('@evil/scoped', { '2.0.0': { license: 'MIT' } }),
  'https://registry.npmjs.org/none-lib': packument('none-lib', { '1.0.0': {} }),
  'https://registry.npmjs.org/dual-lib': packument('dual-lib', { '1.0.0': { license: '(GPL-3.0-only OR Apache-2.0)' } }),
  'https://registry.npmjs.org/vuln-lib': packument('vuln-lib', { '1.0.0': { license: 'MIT' }, '1.2.0': { license: 'MIT' }, '2.0.0': { license: 'MIT' } }),
  'https://registry.npmjs.org/fresh-lib': { ...packument('fresh-lib', { '1.0.0': { license: 'MIT' }, '1.1.0': { license: 'MIT' } }), time: { '1.0.0': OLD, '1.1.0': '2026-08-29T00:00:00.000Z' } },
}

const ADVISORIES = {
  'vuln-lib': [
    { id: 11, url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', title: 'Prototype pollution', severity: 'high', vulnerable_versions: '<1.2.0', cwe: [], cvss: { score: 0, vectorString: null } },
    { id: 12, url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff', title: 'Minor leak', severity: 'low', vulnerable_versions: '<=1.2.0', cwe: [], cvss: { score: 0, vectorString: null } },
  ],
  'fresh-lib': [
    { id: 21, url: 'https://github.com/advisories/GHSA-1111-2222-3333', title: 'Remote code execution', severity: 'critical', vulnerable_versions: '<1.1.0', cwe: [], cvss: { score: 0, vectorString: null } },
  ],
}

// A registry serving the packuments above and the bulk advisory endpoint, recording each request.
function registry(): { fetcher: Fetcher, seen: { url: string, method: string, body: string }[] } {
  const seen: { url: string, method: string, body: string }[] = []
  const fetcher: Fetcher = async (url, init) => {
    seen.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') })

    if (url.endsWith('/-/npm/v1/security/advisories/bulk')) {
      const asked = JSON.parse(String(init?.body)) as Record<string, string[]>

      return Response.json(Object.fromEntries(Object.entries(ADVISORIES).filter(([name]) => name in asked)))
    }

    const found = PACKUMENTS[url]

    return found === undefined ? new Response('{}', { status: 404 }) : Response.json(found)
  }

  return { fetcher, seen }
}

describe('isLicenseAllowed', () => {
  test('follows SPDX OR, AND and WITH, ignoring case and parentheses', () => {
    const allowed = ['MIT', 'Apache-2.0']

    expect(isLicenseAllowed('mit', allowed)).toBe(true)
    expect(isLicenseAllowed('(GPL-3.0-only OR Apache-2.0)', allowed)).toBe(true)
    expect(isLicenseAllowed('MIT AND GPL-3.0-only', allowed)).toBe(false)
    expect(isLicenseAllowed('Apache-2.0 WITH LLVM-exception', allowed)).toBe(true)
    expect(isLicenseAllowed('SEE LICENSE IN LICENSE.md', allowed)).toBe(false)
  })
})

describe('settings', () => {
  test('keeps the keys of the right shape', () => {
    expect(parseSettings('{ "licenses": ["MIT"], "blockSeverity": "high" }')).toEqual({ licenses: ['MIT'], blockSeverity: 'high' })
    expect(parseSettings('{ "licenses": "MIT", "blockSeverity": "severe" }')).toEqual({})
    expect(parseSettings('{ "minAge": 30 }')).toEqual({ minAge: 30 })
    expect(parseSettings('{ "minAge": -1 }')).toEqual({})
    expect(parseSettings('{ "minAge": "30" }')).toEqual({})
    expect(parseSettings('{ "concurrency": 3 }')).toEqual({ concurrency: 3 })
    expect(parseSettings('{ "concurrency": 0 }')).toEqual({})
    expect(parseSettings('{ "concurrency": 2.5 }')).toEqual({})
    expect(parseSettings('{ "trusted": ["@me/*", "left-pad"] }')).toEqual({ trusted: ['@me/*', 'left-pad'] })
    expect(parseSettings('{ "trusted": [] }')).toEqual({ trusted: [] })
    expect(parseSettings('{ "trusted": "@me/*" }')).toEqual({})
  })

  test('each key comes from the nearest file that sets it', async () => {
    const home = temp('pkg-home-')
    const project = temp('pkg-project-')

    mkdirSync(join(home, '.config', 'pkg'), { recursive: true })
    writeFileSync(join(home, '.config', 'pkg', 'config.json'), '{ "licenses": ["ISC"], "blockSeverity": "critical" }')
    writeFileSync(join(project, '.pkgrc.json'), '{ "licenses": ["MIT"] }')

    expect(await loadSettings(project, home)).toEqual({ licenses: ['MIT'], blockSeverity: 'critical' })
    expect(await loadSettings(home, home)).toEqual({ licenses: ['ISC'], blockSeverity: 'critical' })
  })
})

describe('checkPackage with a licence allowlist', () => {
  const context = (licenses: string[]) => ({ configs: [], settings: { licenses }, minAgeDays: 14, now: NOW, fetcher: registry().fetcher })

  test('passes an allowed licence and refuses one outside the list', async () => {
    expect((await checkPackage('mit-lib', context(['MIT']))).blocked).toBe(false)

    const gpl = await checkPackage('gpl-lib', context(['MIT']))

    expect(gpl.blocked).toBe(true)
    expect(gpl.warnings.join()).toContain('GPL-3.0-only is not in the allowlist')
    expect((await checkPackage('dual-lib', context(['Apache-2.0']))).blocked).toBe(false)
  })

  test('refuses a missing licence', async () => {
    const report = await checkPackage('none-lib', context(['MIT']))

    expect(report.blocked).toBe(true)
    expect(report.warnings.join()).toContain('declares no licence')
  })

  test('flags nothing without an allowlist', async () => {
    const report = await checkPackage('gpl-lib', { configs: [], minAgeDays: 14, now: NOW, fetcher: registry().fetcher })

    expect(report.blocked).toBe(false)
  })
})

describe('advisories', () => {
  test('covers a version by range and reads the fixed version off an exclusive bound', () => {
    const raw = ADVISORIES['vuln-lib'].map(each => ({ id: each.id, ghsa: each.url.split('/').at(-1), url: each.url, title: each.title, severity: each.severity as 'high' | 'low', vulnerable: each.vulnerable_versions }))

    expect(advisoriesFor(raw, '1.0.0').map(each => [each.id, each.fixed])).toEqual([[11, '1.2.0'], [12, undefined]])
    expect(advisoriesFor(raw, '1.2.0').map(each => each.id)).toEqual([12])
    expect(advisoriesFor(raw, '2.0.0')).toEqual([])
  })

  test('filters by level and ignores a GHSA or numeric id', () => {
    const raw = ADVISORIES['vuln-lib'].map(each => ({ id: each.id, ghsa: each.url.split('/').at(-1), url: each.url, title: each.title, severity: each.severity as 'high' | 'low', vulnerable: each.vulnerable_versions }))

    expect(filterAdvisories(raw, 'high').map(each => each.id)).toEqual([11])
    expect(filterAdvisories(raw, 'low', ['GHSA-aaaa-bbbb-cccc']).map(each => each.id)).toEqual([12])
    expect(filterAdvisories(raw, 'low', ['12']).map(each => each.id)).toEqual([11])
  })

  test('check refuses a version at or above the configured severity, posting name to versions, the safe one included', async () => {
    const { fetcher, seen } = registry()
    const context = { configs: [], settings: { blockSeverity: 'high' as const }, minAgeDays: 14, now: NOW, fetcher }
    const bad = await checkPackage('vuln-lib@1.0.0', context)
    const fixed = await checkPackage('vuln-lib@1.2.0', context)

    expect(bad.blocked).toBe(true)
    expect(bad.warnings.join()).toContain('GHSA-aaaa-bbbb-cccc')
    expect(fixed.blocked).toBe(false)
    expect(seen.find(each => each.method === 'POST')).toEqual({ url: 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', method: 'POST', body: '{"vuln-lib":["1.0.0","2.0.0"]}' })
  })

  test('check blocks at high with no threshold configured', async () => {
    const { fetcher, seen } = registry()
    const report = await checkPackage('vuln-lib@1.0.0', { configs: [], minAgeDays: 14, now: NOW, fetcher })

    expect(seen.some(each => each.method === 'POST')).toBe(true)
    expect(report.blocked).toBe(true)
  })

  test('a vulnerable prerelease is reported', () => {
    const raw = ADVISORIES['vuln-lib'].map(each => ({ id: each.id, ghsa: each.url.split('/').at(-1), url: each.url, title: each.title, severity: each.severity as 'high' | 'low', vulnerable: each.vulnerable_versions }))

    expect(advisoriesFor(raw, '1.0.0-beta.1').map(each => each.id)).toEqual([11, 12])
  })

  test('fixedVersion reads the exclusive upper bound of the range the version is in', () => {
    expect(fixedVersion('>=1.0.0 <1.2.0 || >=2.0.0 <2.1.0', '2.0.5')).toBe('2.1.0')
    expect(fixedVersion('<=1.2.0', '1.0.0')).toBeUndefined()
    expect(fixedVersion('<1.2.0', '1.5.0')).toBeUndefined()
  })
})

const LOCK = `{
  "lockfileVersion": 2,
  "workspaces": { "": { "name": "root" } },
  "packages": {
    "mit-lib": ["mit-lib@1.0.0", "", {}, "sha512-a"],
    "gpl-lib": ["gpl-lib@2.0.0", "", {}, "sha512-b"],
    "vuln-lib": ["vuln-lib@1.0.0", "", {}, "sha512-c"],
    "a/vuln-lib": ["vuln-lib@1.2.0", "", {}, "sha512-d"],
    "root-tool": ["root-tool@workspace:packages/tool"],
    "git-lib": ["git-lib@github:owner/repo#abc"],
    "lodash": ["lodash@npm:evil-lib@1.0.0", "", {}, "sha512-e"],
    "@s/alias": ["@s/alias@npm:@evil/scoped@2.0.0", "", {}, "sha512-f"],
  },
}`

describe('parseBunLock', () => {
  test('lists registry packages once per version, leaving workspace and git sources out and reading an npm alias as the package it names', () => {
    expect(parseBunLock(LOCK)).toEqual([
      { name: '@evil/scoped', version: '2.0.0', prod: true },
      { name: 'evil-lib', version: '1.0.0', prod: true },
      { name: 'gpl-lib', version: '2.0.0', prod: true },
      { name: 'mit-lib', version: '1.0.0', prod: true },
      { name: 'vuln-lib', version: '1.0.0', prod: true },
      { name: 'vuln-lib', version: '1.2.0', prod: true },
    ])
  })
})

describe('productionPackages', () => {
  const lock = JSON.stringify({
    workspaces: { '': { dependencies: { a: '1' }, devDependencies: { dev: '1' } }, 'packages/x': { dependencies: { '@s/b': '1' }, optionalDependencies: { opt: '1' } } },
    packages: {
      'a': ['a@1.0.0', '', { dependencies: { c: '^1', shared: '^1' } }, 'x'],
      'a/shared': ['shared@2.0.0', '', {}, 'x'],
      'shared': ['shared@1.0.0', '', {}, 'x'],
      'c': ['c@1.0.0', '', { dependencies: { shared: '^1' } }, 'x'],
      '@s/b': ['@s/b@1.0.0', '', {}, 'x'],
      'opt': ['opt@1.0.0', '', {}, 'x'],
      'dev': ['dev@1.0.0', '', { dependencies: { devonly: '1' } }, 'x'],
      'devonly': ['devonly@1.0.0', '', {}, 'x'],
    },
  })

  test('follows dependencies and optional ones from every workspace, taking the nested copy first and leaving development ones out', () => {
    expect([...productionPackages(lock)].sort()).toEqual(['@s/b@1.0.0', 'a@1.0.0', 'c@1.0.0', 'opt@1.0.0', 'shared@1.0.0', 'shared@2.0.0'])
  })
})

describe('auditPackages', () => {
  const base = (fetcher: Fetcher): AuditContext => ({ configs: [], settings: { licenses: ['MIT'] }, minAgeDays: 14, level: 'low', ignore: [], fetcher, now: NOW })

  test('groups licence and advisory findings per package, looking each name up once', async () => {
    const { fetcher, seen } = registry()
    const { audited } = await auditPackages(parseBunLock(LOCK), base(fetcher))
    const findings = audited.filter(each => each.blocked || each.warnings.length > 0 || each.advisories.length > 0)

    expect(findings.map(each => `${each.name}@${each.version}`)).toEqual(['gpl-lib@2.0.0', 'vuln-lib@1.0.0', 'vuln-lib@1.2.0'])
    expect(findings[0]?.warnings.join()).toContain('not in the allowlist')
    expect(findings[1]?.advisories.map(each => each.ghsa)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'])
    expect(findings[2]?.advisories.map(each => each.id)).toEqual([12])
    expect(seen.filter(each => each.url.endsWith('/vuln-lib'))).toHaveLength(1)
    expect(seen.filter(each => each.method === 'POST')).toHaveLength(1)
    expect(renderAudit(findings, audited.length, { isTTY: false })).toContain('GHSA-aaaa-bbbb-cccc high: Prototype pollution (fixed in 1.2.0)')
  })

  test('renderAudit colours the package, the warnings and the severity on a terminal only', () => {
    const findings = [{ name: 'lib', version: '1.0.0', blocked: true, warnings: ['too fresh'], advisories: [{ id: 1, ghsa: 'GHSA-a', severity: 'high', title: 'Bad', url: '' }] }] as Parameters<typeof renderAudit>[0]
    const styled = renderAudit(findings, 3, { isTTY: true }, { KIT_MODE: 'terminal' })
    const plain = renderAudit(findings, 3, { isTTY: false }, {})

    expect(styled).toContain('\x1B[')
    expect(Bun.stripANSI(styled)).toBe(plain)
    expect(plain).toContain('GHSA-a high: Bad')
  })

  test('--level and --ignore narrow the advisories, an unblocked package stays clean', async () => {
    const { fetcher } = registry()
    const { audited } = await auditPackages(parseBunLock(LOCK), { ...base(fetcher), settings: {}, level: 'high', ignore: ['GHSA-aaaa-bbbb-cccc'] })

    expect(audited.every(each => !each.blocked && each.advisories.length === 0)).toBe(true)
  })

  test('a fresh pin fixing a critical advisory of the safe version is not held back for its age, unless that advisory is ignored', async () => {
    const { fetcher, seen } = registry()
    const pins = [{ name: 'fresh-lib', version: '1.1.0' }]
    const { audited: [fixed] } = await auditPackages(pins, base(fetcher))
    const { audited: [ignored] } = await auditPackages(pins, { ...base(fetcher), ignore: ['GHSA-1111-2222-3333'] })

    expect(seen.find(each => each.method === 'POST')?.body).toBe('{"fresh-lib":["1.1.0","1.0.0"]}')
    expect(fixed?.blocked).toBe(false)
    expect(fixed?.warnings.join()).toContain('but it fixes GHSA-1111-2222-3333 (critical) that 1.0.0 has')
    expect(ignored?.blocked).toBe(true)
    expect(ignored?.warnings.join()).toContain('use fresh-lib@1.0.0')
  })

  test('an advisory lookup that fails is reported as unavailable, not as no advisory', async () => {
    const { fetcher } = registry()
    const failing: Fetcher = async (url, init) => url.endsWith('/bulk') ? new Response('down', { status: 503 }) : fetcher(url, init)
    const { audited, unavailable } = await auditPackages(parseBunLock(LOCK), { ...base(failing), settings: {} })

    expect(unavailable).toHaveLength(1)
    expect(unavailable[0]).toContain('503')
    expect(audited.every(each => each.advisories.length === 0)).toBe(true)
  })
})

describe('audit folder lookup', () => {
  test('walks up from a subfolder to the nearest lockfile and says which it used', async () => {
    const root = temp('pkg-audit-up-')

    await Bun.write(join(root, 'bun.lock'), '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}')
    await Bun.write(join(root, 'packages/app/keep'), '')

    const { result, err } = await capture(async () => audit([join(root, 'packages/app'), '--json']))

    expect(result).toBe(0)
    expect(err).toContain(`using the lockfile in ${root}`)
  })

  test('reports the installed version on OSV findings rather than the fixed version', async () => {
    const root = temp('pkg-audit-osv-')

    await Bun.write(join(root, 'composer.json'), JSON.stringify({ require: { 'symfony/http-kernel': '^6.0' } }))
    await Bun.write(join(root, 'composer.lock'), JSON.stringify({
      'packages': [{ name: 'symfony/http-kernel', version: 'v6.4.1' }],
      'packages-dev': [],
    }))

    const fetcher: Fetcher = async (url) => {
      if (url.endsWith('/querybatch'))
        return Response.json({ results: [{ vulns: [{ id: 'GHSA-osv-1234-5678' }] }] })

      if (url.includes('/vulns/GHSA-osv-1234-5678')) {
        return Response.json({
          id: 'GHSA-osv-1234-5678',
          summary: 'Header spoofing',
          database_specific: { severity: 'HIGH' },
          affected: [{ package: { name: 'symfony/http-kernel' }, ranges: [{ events: [{ introduced: '6.0.0' }, { fixed: '6.4.10' }] }] }],
        })
      }

      return new Response('{}', { status: 404 })
    }

    const { result, out } = await capture(async () => audit([root, '--json'], { fetcher }))
    const findings = JSON.parse(out) as { name: string, version: string, advisories: { ghsa?: string, fixed?: string }[] }[]

    expect(result).toBe(1)
    expect(findings).toHaveLength(1)
    expect(findings[0]?.name).toBe('symfony/http-kernel')
    expect(findings[0]?.version).toBe('6.4.1')
    expect(findings[0]?.advisories[0]?.fixed).toBe('6.4.10')
  })
})
