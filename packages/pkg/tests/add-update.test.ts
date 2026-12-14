import type { Fetcher } from '../src/registry'
import { Buffer } from 'node:buffer'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Exit, stripAnsi } from '@kaynooo/cli-kit'
import { parsePackageLock, parsePnpmLock, parseYarnLock } from '@kaynooo/cli-kit/audit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { afterEach, describe, expect, test } from 'bun:test'
import { add } from '../src/commands/add'
import { addCommand } from '../src/consumers'
import { fakeApi, noApi, restorePath } from './fake-api'

const temp = tempDirs()
const DAY = 86_400_000
const ESBUILD_LATEST = Date.parse('2026-08-08T20:00:55.454Z')
const ESBUILD = await Bun.file(new URL('fixtures/esbuild.json', import.meta.url)).json() as unknown

const fetcher: Fetcher = async (url) => {
  if (url === 'https://registry.npmjs.org/esbuild')
    return Response.json(ESBUILD)

  if (url.includes('advisories/bulk'))
    return Response.json({})

  return url.includes('api.npmjs.org') ? Response.json({ downloads: 5_000_000 }) : new Response('{}', { status: 404 })
}

describe('multi-ecosystem JS lockfile parsers', () => {
  test('parses package-lock.json, pnpm-lock.yaml, and yarn.lock', () => {
    const npmLock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        'node_modules/zod': { version: '3.23.8' },
        'node_modules/@types/node': { version: '22.0.0', dev: true },
      },
    })

    expect(parsePackageLock(npmLock)).toEqual([
      { name: '@types/node', version: '22.0.0', prod: false },
      { name: 'zod', version: '3.23.8', prod: true },
    ])

    const pnpmLock = `lockfileVersion: '9.0'
packages:
  '@scope/pkg@1.2.3':
    resolution: {integrity: sha512-x}
  zod@3.23.8:
    resolution: {integrity: sha512-y}
`

    expect(parsePnpmLock(pnpmLock)).toEqual([
      { name: '@scope/pkg', version: '1.2.3', prod: true },
      { name: 'zod', version: '3.23.8', prod: true },
    ])

    const yarnLock = `"@scope/pkg@^1.0.0":
  version "1.2.3"

zod@^3.20.0:
  version "3.23.8"
`

    expect(parseYarnLock(yarnLock)).toEqual([
      { name: '@scope/pkg', version: '1.2.3', prod: true },
      { name: 'zod', version: '3.23.8', prod: true },
    ])
  })
})

describe('addCommand across bun, pnpm, yarn, and npm', () => {
  test('generates exact install commands for every JS manager', () => {
    const base = { dir: 'app', path: 'app/package.json', kind: 'dependencies' as const, spec: '1.0.0' }

    expect(addCommand({ ...base, manager: 'bun' }, 'zod', '3.23.8')).toEqual(['bun', 'add', '--exact', '--no-cache', 'zod@3.23.8'])
    expect(addCommand({ ...base, manager: 'pnpm', kind: 'devDependencies' }, 'zod', '3.23.8')).toEqual(['pnpm', 'add', '-D', '--save-exact', 'zod@3.23.8'])
    expect(addCommand({ ...base, manager: 'yarn' }, 'zod', '3.23.8')).toEqual(['yarn', 'add', '--exact', 'zod@3.23.8'])
    expect(addCommand({ ...base, manager: 'npm', kind: 'devDependencies' }, 'zod', '3.23.8')).toEqual(['npm', 'install', '--save-dev', '--save-exact', 'zod@3.23.8'])
  })
})

describe('pkg add', () => {
  test('vets and pins the exact safe version using the detected manager', async () => {
    const dir = temp('pkg-add-')

    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

    const commands: string[][] = []
    const res = await capture(async () => add(['esbuild', '-D'], {
      cwd: dir,
      fetcher,
      now: ESBUILD_LATEST + 3 * DAY,
      run: async (argv) => {
        await Promise.resolve()
        commands.push(argv)

        return { code: 0, stdout: '', text: '', chunks: [], output: Buffer.alloc(0), truncated: false, timedOut: false, signal: null }
      },
    }))

    expect(res.result).toBe(0)
    expect(commands).toEqual([['pnpm', 'add', '-D', '--save-exact', 'esbuild@0.28.1']])
  })

  test('refuses to install a blocked package without --force', async () => {
    const dir = temp('pkg-add-blocked-')
    const commands: string[][] = []
    const res = await capture(async () => add(['missing-pkg'], {
      cwd: dir,
      fetcher,
      now: ESBUILD_LATEST + 3 * DAY,
      run: async (argv) => {
        await Promise.resolve()
        commands.push(argv)

        return { code: 0, stdout: '', text: '', chunks: [], output: Buffer.alloc(0), truncated: false, timedOut: false, signal: null }
      },
    }))

    expect(res.result).toBe(1)
    expect(commands).toEqual([])
  })

  test('fails cleanly instead of coercing composer, uv, or cargo repos to bun', async () => {
    for (const [marker, expectedManager, expectedHint] of [
      ['composer.json', 'composer', 'composer require'],
      ['uv.lock', 'uv', 'uv add'],
      ['Cargo.toml', 'cargo', 'cargo add'],
    ] as const) {
      const dir = temp(`pkg-add-${expectedManager}-`)

      writeFileSync(join(dir, marker), '')

      const commands: string[][] = []
      let caught: unknown

      try {
        await add(['esbuild'], {
          cwd: dir,
          fetcher,
          now: ESBUILD_LATEST + 3 * DAY,
          run: async (argv) => {
            await Promise.resolve()
            commands.push(argv)

            return { code: 0, stdout: '', text: '', chunks: [], output: Buffer.alloc(0), truncated: false, timedOut: false }
          },
        })
      }
      catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(Exit)
      expect((caught as Exit).code).toBe(2)
      expect((caught as Exit).message).toContain(expectedManager)
      expect((caught as Exit).hint).toContain(expectedHint)
      expect(commands).toEqual([])
    }
  })

  test('rejects conflicting dependency kind flags (-D, -O, --peer)', async () => {
    const dir = temp('pkg-add-conflicts-')

    for (const flags of [['-D', '-O'], ['-D', '--peer'], ['-O', '--peer']]) {
      let caught: unknown

      try {
        await add(['esbuild', ...flags], { cwd: dir, fetcher, now: ESBUILD_LATEST + 3 * DAY })
      }
      catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(Exit)
      expect((caught as Exit).code).toBe(2)
      expect((caught as Exit).message).toContain('cannot be used with')
    }
  })

  test('supports --no-exact for range installs and documents it in --help', async () => {
    const dir = temp('pkg-add-no-exact-')

    writeFileSync(join(dir, 'bun.lock'), '')

    const commands: string[][] = []
    const res = await capture(async () => add(['esbuild', '--no-exact'], {
      cwd: dir,
      fetcher,
      now: ESBUILD_LATEST + 3 * DAY,
      run: async (argv) => {
        await Promise.resolve()
        commands.push(argv)

        return { code: 0, stdout: '', text: '', chunks: [], output: Buffer.alloc(0), truncated: false, timedOut: false, signal: null }
      },
    }))

    expect(res.result).toBe(0)
    expect(commands).toEqual([['bun', 'add', '--no-cache', 'esbuild@^0.28.1']])

    const help = await capture(async () => {
      try {
        return await add(['--help'], { cwd: dir })
      }
      catch {
        return 0
      }
    })

    expect(help.out).toContain('--no-exact')
    expect(help.out).not.toContain('--exact')
  })
})

describe('pkg add API changes', () => {
  const REPORT = JSON.stringify({ name: 'esbuild', from: '0.27.0', to: '0.28.1', level: 'minor', breaking: 1, changes: [{ entry: '.', name: 'build', kind: 'changed', breaking: true, reasons: ['option outdir is now required'] }, { entry: '.', name: 'version', kind: 'added', breaking: false, reasons: ['added'] }] })
  const context = (cwd: string) => ({ cwd, fetcher, now: ESBUILD_LATEST + 3 * DAY, run: async () => Promise.resolve({ code: 0, stdout: '', text: '', chunks: [], output: Buffer.alloc(0), truncated: false, timedOut: false, signal: null }) })

  afterEach(restorePath)

  test('prints the breaking changes of a package already declared at another version, before the dry run', async () => {
    const dir = temp('pkg-add-api-')
    const api = fakeApi(temp('fake-api-'), { '0.27.0': { code: 1, stdout: REPORT } })

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { esbuild: '^0.27.0' } }))

    const res = await capture(async () => add(['esbuild', '--dry-run'], context(dir)))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.out)).toContain('esbuild\n  breaking: build option outdir is now required\nwould run: ')
    expect(res.out).not.toContain('version')
    expect(api.calls()).toEqual([`${dir} diff esbuild --from 0.27.0 --to 0.28.1 --used --json`])
  })

  test('checks nothing for a package the folder does not declare or already has at that version', async () => {
    const dir = temp('pkg-add-api-')
    const api = fakeApi(temp('fake-api-'), { '0.27.0': { code: 1, stdout: REPORT }, '0.28.1': { code: 1, stdout: REPORT } })

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { zod: '3.0.0' } }))
    await capture(async () => add(['esbuild', '--dry-run'], context(dir)))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { esbuild: '0.28.1' } }))
    await capture(async () => add(['esbuild', '--dry-run'], context(dir)))

    expect(api.calls()).toEqual([])
  })

  test('carries the report in the JSON api field and prints nothing else', async () => {
    const dir = temp('pkg-add-api-')

    fakeApi(temp('fake-api-'), { '0.27.0': { code: 1, stdout: REPORT } })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { esbuild: '0.27.0' } }))

    const res = await capture(async () => add(['esbuild', '--dry-run', '--json'], context(dir)))

    expect(res.err).toBe('')
    expect((JSON.parse(res.out) as { api: Record<string, { breaking: number }> }).api.esbuild.breaking).toBe(1)
  })

  test('warns once when the bin is missing and installs anyway', async () => {
    const dir = temp('pkg-add-api-')

    noApi(temp('no-api-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { esbuild: '0.27.0' } }))

    const res = await capture(async () => add(['esbuild'], context(dir)))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.err)).toContain('api bin not found, API changes not checked: bun install -g @kaynooo/cli-api')
  })
})
