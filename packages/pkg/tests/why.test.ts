import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { why } from '../src/commands/why'
import { parseBunLockGraph, parseCargoLockGraph, parseComposerLockGraph, parsePackageLockGraph, parsePnpmLockGraph, parseUvLockGraph, parseYarnLockGraph, traceWhy } from '../src/why'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function runPkg(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('why: lockfile graph parsers', () => {
  test('bun.lock traces direct, transitive, nested copies, aliases and cycles safely', () => {
    const dir = temp('why-bun-')
    const lock = JSON.stringify({
      lockfileVersion: 1,
      workspaces: {
        '': {
          name: 'my-app',
          dependencies: { 'pkg-a': '^1.0.0', 'target': '^1.0.0', 'aliased': 'npm:real-pkg@2.0.0' },
          devDependencies: { 'cyc-a': '^1.0.0' },
        },
      },
      packages: {
        'pkg-a': ['pkg-a@1.2.0', '', { dependencies: { target: '^2.0.0' } }],
        'pkg-a/target': ['target@2.0.0', '', {}],
        'target': ['target@1.0.0', '', {}],
        'aliased': ['aliased@npm:real-pkg@2.0.0', '', { dependencies: { leaf: '^1.0.0' } }],
        'leaf': ['leaf@1.5.0', '', {}],
        'cyc-a': ['cyc-a@1.0.0', '', { dependencies: { 'cyc-b': '^1.0.0' } }],
        'cyc-b': ['cyc-b@1.0.0', '', { dependencies: { 'cyc-a': '^1.0.0', 'leaf': '^1.0.0' } }],
      },
    })

    const graph = parseBunLockGraph(lock, dir)

    const targetRes = traceWhy(graph, 'target')

    expect(targetRes.found).toBe(true)
    expect(targetRes.direct).toBe(true)
    expect(targetRes.versions).toEqual(['1.0.0', '2.0.0'])
    expect(targetRes.chains).toEqual([
      { root: 'my-app', direct: true, steps: [{ name: 'target', version: '1.0.0' }] },
      { root: 'my-app', direct: false, steps: [{ name: 'pkg-a', version: '1.2.0' }, { name: 'target', version: '2.0.0' }] },
    ])

    const leafRes = traceWhy(graph, 'leaf')

    expect(leafRes.found).toBe(true)
    expect(leafRes.direct).toBe(false)
    expect(leafRes.chains.map(c => c.steps.map(s => `${s.name}@${s.version}`))).toEqual([
      ['real-pkg@2.0.0', 'leaf@1.5.0'],
      ['cyc-a@1.0.0', 'cyc-b@1.0.0', 'leaf@1.5.0'],
    ])

    const aliasRes = traceWhy(graph, 'real-pkg')

    expect(aliasRes.found).toBe(true)
    expect(aliasRes.versions).toEqual(['2.0.0'])

    const missing = traceWhy(graph, 'does-not-exist')

    expect(missing.found).toBe(false)
    expect(missing.chains).toEqual([])
  })

  test('package-lock.json v3 and v1 trace direct and transitive chains', () => {
    const dir = temp('why-npm-')
    const v3 = JSON.stringify({
      name: 'npm-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'npm-app', dependencies: { 'pkg-a': '^1.0.0' } },
        'node_modules/pkg-a': { version: '1.2.0', dependencies: { target: '^3.0.0' } },
        'node_modules/pkg-a/node_modules/target': { version: '3.4.0' },
      },
    })

    const resV3 = traceWhy(parsePackageLockGraph(v3, dir), 'target')

    expect(resV3.found).toBe(true)
    expect(resV3.versions).toEqual(['3.4.0'])
    expect(resV3.chains).toEqual([
      { root: 'npm-app', direct: false, steps: [{ name: 'pkg-a', version: '1.2.0' }, { name: 'target', version: '3.4.0' }] },
    ])

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'v1-app', dependencies: { 'pkg-a': '^1.0.0' } }))

    const v1 = JSON.stringify({
      name: 'v1-app',
      lockfileVersion: 1,
      dependencies: {
        'pkg-a': { version: '1.0.0', requires: { target: '^2.0.0' } },
        'target': { version: '2.1.0' },
      },
    })

    const resV1 = traceWhy(parsePackageLockGraph(v1, dir), 'target')

    expect(resV1.found).toBe(true)
    expect(resV1.chains[0]?.steps).toEqual([{ name: 'pkg-a', version: '1.0.0' }, { name: 'target', version: '2.1.0' }])
  })

  test('pnpm-lock.yaml v9 traces importers and snapshots with peer suffixes', () => {
    const dir = temp('why-pnpm-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pnpm-app' }))

    const yaml = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      pkg-a:
        specifier: ^1.0.0
        version: 1.2.0(react@18.0.0)
packages:
  pkg-a@1.2.0:
    resolution: {integrity: sha512-aaa}
  '@scope/target@3.4.0':
    resolution: {integrity: sha512-bbb}
snapshots:
  pkg-a@1.2.0(react@18.0.0):
    dependencies:
      '@scope/target': 3.4.0
  '@scope/target@3.4.0': {}
`

    const res = traceWhy(parsePnpmLockGraph(yaml, dir), '@scope/target')

    expect(res.found).toBe(true)
    expect(res.versions).toEqual(['3.4.0'])
    expect(res.chains).toEqual([
      { root: 'pnpm-app', direct: false, steps: [{ name: 'pkg-a', version: '1.2.0' }, { name: '@scope/target', version: '3.4.0' }] },
    ])
  })

  test('yarn.lock classic and berry trace chains from package.json', () => {
    const dir = temp('why-yarn-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'yarn-app', dependencies: { 'pkg-a': '^1.0.0' } }))

    const classic = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.

pkg-a@^1.0.0:
  version "1.2.0"
  dependencies:
    target "^3.0.0"

target@^3.0.0:
  version "3.4.0"
`

    const resClassic = traceWhy(parseYarnLockGraph(classic, dir), 'target')

    expect(resClassic.found).toBe(true)
    expect(resClassic.chains[0]?.steps).toEqual([{ name: 'pkg-a', version: '1.2.0' }, { name: 'target', version: '3.4.0' }])

    const berry = `__metadata:
  version: 8

"pkg-a@npm:^1.0.0":
  version: 1.2.0
  dependencies:
    target: "npm:^3.0.0"

"target@npm:^3.0.0":
  version: 3.4.0
`

    const resBerry = traceWhy(parseYarnLockGraph(berry, dir), 'target')

    expect(resBerry.found).toBe(true)
    expect(resBerry.chains[0]?.steps).toEqual([{ name: 'pkg-a', version: '1.2.0' }, { name: 'target', version: '3.4.0' }])
  })

  test('composer.lock traces PHP dependencies', () => {
    const dir = temp('why-composer-')

    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ name: 'acme/app', require: { 'symfony/http-kernel': '^7.0' } }))

    const lock = JSON.stringify({
      packages: [
        { name: 'symfony/http-kernel', version: 'v7.1.0', require: { 'php': '>=8.2', 'psr/log': '^3.0' } },
        { name: 'psr/log', version: '3.0.0', require: {} },
      ],
    })

    const res = traceWhy(parseComposerLockGraph(lock, dir), 'psr/log')

    expect(res.found).toBe(true)
    expect(res.versions).toEqual(['3.0.0'])
    expect(res.chains).toEqual([
      { root: 'acme/app', direct: false, steps: [{ name: 'symfony/http-kernel', version: '7.1.0' }, { name: 'psr/log', version: '3.0.0' }] },
    ])
  })

  test('Cargo.lock traces multi-version Rust crates from workspace crate', () => {
    const dir = temp('why-cargo-')
    const lock = `version = 3

[[package]]
name = "my-crate"
version = "0.1.0"
dependencies = [
 "serde 1.0.200",
]

[[package]]
name = "serde"
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = [
 "serde_derive 1.0.200",
]

[[package]]
name = "serde_derive"
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"
`

    const res = traceWhy(parseCargoLockGraph(lock, dir), 'serde_derive')

    expect(res.found).toBe(true)
    expect(res.versions).toEqual(['1.0.200'])
    expect(res.chains).toEqual([
      { root: 'my-crate', direct: false, steps: [{ name: 'serde', version: '1.0.200' }, { name: 'serde_derive', version: '1.0.200' }] },
    ])
  })

  test('uv.lock traces Python dependencies with PEP 503 normalization', () => {
    const dir = temp('why-uv-')
    const lock = `version = 1

[[package]]
name = "my-service"
version = "0.1.0"
source = { virtual = "." }
dependencies = [
    { name = "httpx" },
]

[[package]]
name = "httpx"
version = "0.27.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "http-core" },
]

[[package]]
name = "http-core"
version = "1.0.5"
source = { registry = "https://pypi.org/simple" }
`

    const res = traceWhy(parseUvLockGraph(lock, dir), 'http_core')

    expect(res.found).toBe(true)
    expect(res.versions).toEqual(['1.0.5'])
    expect(res.chains).toEqual([
      { root: 'my-service', direct: false, steps: [{ name: 'httpx', version: '0.27.0' }, { name: 'http-core', version: '1.0.5' }] },
    ])
  })

  test('bounds excessive diamond graph explosion without hanging', () => {
    const dir = temp('why-diamond-')
    const packages: Record<string, unknown[]> = { target: ['target@1.0.0', '', {}] }
    const levels = 12

    for (let i = 0; i < levels; i++) {
      const nextA = i === levels - 1 ? 'target' : `a${i + 1}`
      const nextB = i === levels - 1 ? 'target' : `b${i + 1}`

      packages[`a${i}`] = [`a${i}@1.0.0`, '', { dependencies: { [nextA]: '1.0.0', [nextB]: '1.0.0' } }]
      packages[`b${i}`] = [`b${i}@1.0.0`, '', { dependencies: { [nextA]: '1.0.0', [nextB]: '1.0.0' } }]
    }

    const lock = JSON.stringify({
      workspaces: { '': { name: 'diamond', dependencies: { a0: '1.0.0', b0: '1.0.0' } } },
      packages,
    })

    const res = traceWhy(parseBunLockGraph(lock, dir), 'target', 20)

    expect(res.found).toBe(true)
    expect(res.chains.length).toBeLessThanOrEqual(20)
    expect(res.truncated).toBe(true)
  })
})

describe('pkg why CLI', () => {
  test('prints human chains, JSON output, exits 1 when not found and 2 when lockfile missing', async () => {
    const dir = temp('why-cli-')
    const sub = join(dir, 'src')

    mkdirSync(sub, { recursive: true })
    writeFileSync(join(dir, 'bun.lock'), JSON.stringify({
      workspaces: { '': { name: 'demo', dependencies: { 'pkg-a': '^1.0.0' } } },
      packages: {
        'pkg-a': ['pkg-a@1.2.0', '', { dependencies: { target: '^3.4.0' } }],
        'target': ['target@3.4.0', '', {}],
      },
    }))

    const human = await capture(() => why(['target', sub]))

    expect(human.result).toBe(0)
    expect(human.err).toContain(`using the lockfile in ${dir}`)
    expect(human.out).toContain('demo -> pkg-a@1.2.0 -> target@3.4.0')

    const json = await capture(() => why(['target', dir, '--json']))

    expect(json.result).toBe(0)
    const data = JSON.parse(json.out) as { found: boolean, versions: string[], chains: { path: string }[] }

    expect(data.found).toBe(true)
    expect(data.versions).toEqual(['3.4.0'])
    expect(data.chains[0]?.path).toBe('demo -> pkg-a@1.2.0 -> target@3.4.0')

    const missing = await capture(() => why(['absent-pkg', dir]))

    expect(missing.result).toBe(1)
    expect(Bun.stripANSI(missing.out)).toContain('absent-pkg is not in bun.lock')

    const emptyDir = temp('why-empty-')
    const noLock = runPkg('why', 'zod', emptyDir)

    expect(noLock.code).toBe(2)
  })

  test('answers --help with 0 (valid exits) and unknown option with 2', () => {
    const help = runPkg('why', '--help')

    expect(help.code).toBe(0)
    expect(help.out).toContain('Exit codes:')
    expect(help.out).toContain('--json')

    const unknown = runPkg('why', '--no-such-option')

    expect(unknown.code).toBe(2)

    const missingArg = runPkg('why')

    expect(missingArg.code).toBe(2)
  })
})
