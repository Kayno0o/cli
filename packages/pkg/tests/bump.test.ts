import type { Ran } from '@kaynooo/cli-kit'
import type { BumpSettings } from '../src/commands/bump'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Exit, stripAnsi } from '@kaynooo/cli-kit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { bump, bumpConsumers, checkAndCommit, choosePlan, lockfileOf, servedVersion, vet } from '../src/commands/bump'
import { parseNpmrc } from '../src/config'
import { addCommand, findConsumers, isLocal } from '../src/consumers'
import { loadExcluded } from '../src/excluded'
import { fakeApi, noApi, restorePath } from './fake-api'

const temp = tempDirs()

const NAME = '@kaynooo/cli-kit'
const CLI = new URL('../src/cli.ts', import.meta.url).pathname

let root = ''

function manifest(dir: string, fields: Record<string, unknown>, lockfile = 'bun.lock') {
  mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, dir, 'package.json'), JSON.stringify(fields))

  if (lockfile !== '')
    writeFileSync(join(root, dir, lockfile), '')
}

function settings(more: Partial<BumpSettings> = {}): BumpSettings {
  return { root, configs: [], timeout: 1000, poll: 10, ...more }
}

// A registry serving the versions given, the next call's list taken from each.
function registry(...answers: string[][]): { fetcher: BumpSettings['fetcher'], calls: () => number } {
  let calls = 0
  const fetcher = async () => {
    const versions = answers[Math.min(calls++, answers.length - 1)] ?? []

    return Promise.resolve(Response.json({ 'name': NAME, 'dist-tags': { latest: versions.at(-1) }, 'versions': Object.fromEntries(versions.map(each => [each, { version: each }])) }))
  }

  return { fetcher, calls: () => calls }
}

beforeEach(() => {
  root = temp('pkg-bump-')
  manifest('kay', { name: 'kay', devDependencies: { [NAME]: '0.7.3' } })
  manifest('tools', { name: 'tools', workspaces: ['packages/*'] })
  manifest('tools/packages/a', { name: 'a', devDependencies: { [NAME]: 'workspace:*' } }, '')
  manifest('app', { name: 'app', dependencies: { [NAME]: '^0.8.0' } }, 'pnpm-lock.yaml')
  manifest('done', { name: 'done', dependencies: { [NAME]: '0.8.0' } })
  manifest('kay/node_modules/x', { name: 'x', dependencies: { [NAME]: '0.1.0' } }, '')
  manifest('other', { name: 'other', dependencies: { react: '19.0.0' } })
})

describe('findConsumers', () => {
  test('lists every package.json depending on the package, node_modules left out', () => {
    expect(findConsumers(NAME, root).map(each => [each.dir, each.kind, each.spec, each.manager])).toEqual([
      ['app', 'dependencies', '^0.8.0', 'pnpm'],
      ['done', 'dependencies', '0.8.0', 'bun'],
      ['kay', 'devDependencies', '0.7.3', 'bun'],
      ['tools/packages/a', 'devDependencies', 'workspace:*', 'bun'],
    ])
  })

  test('adds under the same kind of dependency', () => {
    const [kay] = findConsumers(NAME, root).filter(each => each.dir === 'kay')

    expect(kay === undefined ? [] : addCommand(kay, NAME, '0.8.0')).toEqual(['bun', 'add', '--dev', '--exact', '--no-cache', `${NAME}@0.8.0`])
  })
})

describe('servedVersion', () => {
  test('waits until the registry serves the version', async () => {
    const { fetcher, calls } = registry(['0.7.3'], ['0.7.3'], ['0.7.3', '0.8.0'])

    expect(await servedVersion(NAME, '0.8.0', settings({ fetcher }))).toBe('0.8.0')
    expect(calls()).toBe(3)
  })

  test('takes the latest when no version is asked for', async () => {
    expect(await servedVersion(NAME, undefined, settings({ fetcher: registry(['0.7.3', '0.8.0']).fetcher }))).toBe('0.8.0')
  })

  test('gives up after the timeout', async () => {
    const { result } = await capture(async () => {
      try {
        return await servedVersion(NAME, '0.9.0', settings({ fetcher: registry(['0.8.0']).fetcher, timeout: 50 }))
      }
      catch (error) {
        return error instanceof Exit ? `${error.code}: ${error.message}` : String(error)
      }
    })

    expect(result).toContain(`2: `)
    expect(result).toContain(`does not serve ${NAME}@0.9.0 after`)
  })
})

describe('bumpConsumers', () => {
  test('runs bun add where it applies, saying why the others are left', async () => {
    const ran: [string[], string][] = []
    const run = async (argv: string[], cwd: string): Promise<Ran> => {
      ran.push([argv, cwd])

      return Promise.resolve({ code: 0, text: '', output: '', chunks: [] } as unknown as Ran)
    }
    const { result, out } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run })))

    expect(result).toBe(true)
    expect(ran).toEqual([
      [['pnpm', 'add', '--save-exact', `${NAME}@0.8.0`], join(root, 'app')],
      [['bun', 'add', '--dev', '--exact', '--no-cache', `${NAME}@0.8.0`], join(root, 'kay')],
    ])
    expect(stripAnsi(out)).toContain('done already on 0.8.0')
    expect(stripAnsi(out)).toContain('app ^0.8.0 -> 0.8.0')
    expect(stripAnsi(out)).toContain('kay 0.7.3 -> 0.8.0')
    expect(stripAnsi(out)).toContain('1 non-registry dependency (workspace:, file:, git, URL, alias, catalog:) left as they are')
  })

  test('reports a failed install and returns false', async () => {
    const run = async (): Promise<Ran> => Promise.resolve({ code: 1, text: 'resolving\nerror: no version 0.8.0\n', output: '', chunks: [] } as unknown as Ran)
    const { result, err } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run })))

    expect(result).toBe(false)
    expect(err).toContain('exited 1: error: no version 0.8.0')
  })
})

describe('bumpConsumers --all-consumers', () => {
  // Stubs bun add, check and gc, failing the programs named.
  function stub(failing: string[] = []) {
    const ran: [string[], string][] = []
    const run = async (argv: string[], cwd: string): Promise<Ran> => {
      ran.push([argv, cwd])

      return Promise.resolve({ code: failing.includes(argv[0] ?? '') ? 1 : 0, text: failing.includes(argv[0] ?? '') ? `${argv[0]} broke\n` : '', output: '', chunks: [] } as unknown as Ran)
    }

    return { ran, run }
  }

  test('checks then commits through g c, adding the lockfile the folder has', async () => {
    const { ran, run } = stub()
    const { result, out } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run, isAll: true })))

    expect(result).toBe(true)
    expect(ran.map(([argv]) => argv[0])).toEqual(['git', 'pnpm', 'check', 'g', 'git', 'bun', 'check', 'g'])
    expect(ran[3]).toEqual([['g', 'c', `chore(deps): bump ${NAME} to 0.8.0`, '--', 'package.json', 'pnpm-lock.yaml'], join(root, 'app')])
    expect(ran[7]).toEqual([['g', 'c', `chore(deps): bump ${NAME} to 0.8.0`, '--', 'package.json', 'bun.lock'], join(root, 'kay')])
    expect(stripAnsi(out)).toContain('kay 0.7.3 -> 0.8.0, checked and committed')
    expect(stripAnsi(out)).toContain('summary 2 bumped and committed, 0 bumped and failing, 2 skipped')
  })

  test('leaves a folder whose check fails uncommitted and returns false', async () => {
    const { ran, run } = stub(['check'])
    const { result, err, out } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run, isAll: true })))

    expect(result).toBe(false)
    expect(ran.map(([argv]) => argv[0])).toEqual(['git', 'pnpm', 'check', 'git', 'bun', 'check'])
    expect(stripAnsi(err)).toContain('kay 0.7.3 -> 0.8.0, left uncommitted: check exited 1: check broke')
    expect(stripAnsi(out)).toContain('summary 0 bumped and committed, 2 bumped and failing (app, kay), 2 skipped')
  })

  test('a monorepo package commits the lockfile at its root', async () => {
    manifest('mono', { name: 'mono' })
    manifest('mono/packages/b', { name: 'b', dependencies: { [NAME]: '0.7.0' } }, '')

    const { ran, run } = stub()

    await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run, isAll: true })))

    expect(ran.find(([argv, cwd]) => argv[0] === 'g' && cwd === join(root, 'mono/packages/b'))?.[0].slice(4)).toEqual(['package.json', '../../bun.lock'])
  })

  test('a dry run lists what would run and touches nothing', async () => {
    const { ran, run } = stub()
    const { out } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run, isAll: true, isDryRun: true })))

    expect(ran).toEqual([])
    expect(stripAnsi(out)).toContain(`kay would run bun add --dev --exact --no-cache ${NAME}@0.8.0, then check, then gc 'chore(deps): bump ${NAME} to 0.8.0'`)
  })
})

describe('pkg consumers', () => {
  test('prints the consumers as a table and as JSON', () => {
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, 'consumers', NAME, '--root', root, ...args], { stdout: 'pipe', stderr: 'pipe' }).stdout.toString()

    expect(run()).toMatch(/^FOLDER\s+KIND\s+VERSION\s+MANAGER\napp\s+dependencies\s+\^0\.8\.0\s+pnpm\n/)
    expect((JSON.parse(run('--json')) as { dir: string }[]).map(each => each.dir)).toEqual(['app', 'done', 'kay', 'tools/packages/a'])
    expect(run('--limit', '3')).toEndWith('\n1 more, rerun with --full\n')
    expect(run('--full')).not.toContain('more')
  })
})

describe('servedVersion failures', () => {
  const failure = async (version: string | undefined, fetcher: BumpSettings['fetcher'], more: Partial<BumpSettings> = {}) => {
    const { result } = await capture(async () => {
      try {
        return await servedVersion(NAME, version, settings({ fetcher, ...more }))
      }
      catch (error) {
        return error instanceof Exit ? `${error.code}: ${error.message}` : String(error)
      }
    })

    return result
  }

  test('a package the registry lacks ends at once with exit 1', async () => {
    const started = Date.now()
    const result = await failure('1.0.0', async () => new Response('{}', { status: 404 }), { timeout: 60_000 })

    expect(result).toContain(`1: `)
    expect(result).toContain(`has no ${NAME}`)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  describe('a GitLab group registry', () => {
    const GROUP = '@kaynooo:registry=https://gitlab.test/api/v4/groups/1/-/packages/npm/'
    // Serves the package only to the token a real GitLab would accept, as a fake registry on that path.
    const gitlab = (calls: { count: number }): NonNullable<BumpSettings['fetcher']> => async (url, init) => {
      calls.count++

      const authorization = (init?.headers as Record<string, string> | undefined)?.authorization

      if (!url.startsWith('https://gitlab.test/api/v4/groups/1/-/packages/npm/') || authorization !== 'Bearer glpat')
        return new Response('{}', { status: 401 })

      return Response.json({ 'name': NAME, 'dist-tags': { latest: '0.8.0' }, 'versions': { '0.8.0': { version: '0.8.0' } } })
    }

    test('reads the token of a key that spells the default https port', async () => {
      const calls = { count: 0 }
      const configs = [parseNpmrc(`${GROUP}\n//gitlab.test:443/api/v4/groups/1/-/packages/npm/:_authToken=glpat`, {})]

      expect(await servedVersion(NAME, '0.8.0', settings({ configs, fetcher: gitlab(calls) }))).toBe('0.8.0')
    })

    test('a 401 with no token ends at once naming the registry and the .npmrc key tried', async () => {
      const calls = { count: 0 }
      const result = await failure('0.8.0', gitlab(calls), { configs: [parseNpmrc(GROUP, {})], timeout: 60_000 })

      expect(result).toBe(`2: could not check: gitlab.test answered 401 for ${NAME}, no token was sent, none found under the .npmrc key //gitlab.test/api/v4/groups/1/-/packages/npm/:_authToken`)
      expect(calls.count).toBe(1)
    })

    test('a 403 on a refused token ends at once naming the key it was read from', async () => {
      const calls = { count: 0 }
      const configs = [parseNpmrc(`${GROUP}\n//gitlab.test/api/v4/:_authToken=stale`, {})]
      const result = await failure('0.8.0', async () => {
        calls.count++

        return new Response('{}', { status: 403 })
      }, { configs, timeout: 60_000 })

      expect(result).toBe(`2: could not check: gitlab.test answered 403 for ${NAME}, it refused the token read from the .npmrc key //gitlab.test/api/v4/:_authToken`)
      expect(calls.count).toBe(1)
    })

    test('a 401 whose token reads an unset variable names the variable', async () => {
      const configs = [parseNpmrc(`${GROUP}\n//gitlab.test/api/v4/groups/1/-/packages/npm/:_authToken=\${GITLAB_TOKEN}`, {})]
      const result = await failure('0.8.0', async () => new Response('{}', { status: 401 }), { configs, timeout: 60_000 })

      expect(result).toBe(`2: could not check: gitlab.test answered 401 for ${NAME}, no token was sent: the .npmrc key //gitlab.test/api/v4/groups/1/-/packages/npm/:_authToken reads $GITLAB_TOKEN, which is not set`)
    })

    test('a 401 on plain http says the token found was withheld, not missing', async () => {
      const configs = [parseNpmrc('@kaynooo:registry=http://gitlab.test/npm/\n//gitlab.test/npm/:_authToken=glpat', {})]
      const result = await failure('0.8.0', async () => new Response('{}', { status: 401 }), { configs, timeout: 60_000 })

      expect(result).toBe(`2: could not check: gitlab.test answered 401 for ${NAME}, the token from the .npmrc key //gitlab.test/npm/:_authToken was not sent over plain http`)
    })
  })

  test('a transient registry error is retried until the version shows', async () => {
    let calls = 0
    const fetcher: NonNullable<BumpSettings['fetcher']> = async () => {
      calls++

      if (calls === 1)
        throw new Error('connection reset')

      if (calls === 2)
        return new Response('bad gateway', { status: 502 })

      return Response.json({ 'name': NAME, 'dist-tags': { latest: '0.8.0' }, 'versions': { '0.8.0': { version: '0.8.0' } } })
    }

    expect(await servedVersion(NAME, '0.8.0', settings({ fetcher }))).toBe('0.8.0')
    expect(calls).toBe(3)
  })

  test('says latest, not undefined, when no version was asked for', async () => {
    const result = await failure(undefined, async () => new Response('bad gateway', { status: 502 }), { timeout: 50 })

    expect(result).toContain(`does not serve ${NAME}@latest after`)
  })

  test('a registry that never answers ends on exit 2 with the last error', async () => {
    const result = await failure('0.8.0', async () => new Response('bad gateway', { status: 502 }), { timeout: 50 })

    expect(result).toContain('2: ')
    expect(result).toContain('last error: could not check')
  })

  test('a range or a tag is refused at once, as is an invalid name', async () => {
    const started = Date.now()

    for (const version of ['^0.8.0', 'latest', '0.8'])
      expect(await failure(version, registry(['0.8.0']).fetcher, { timeout: 60_000 })).toContain('bump takes an exact version')

    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('vet', () => {
  const OLD = '2020-01-01T00:00:00.000Z'
  const served = (version: string, more: Record<string, unknown> = {}, published = OLD): NonNullable<BumpSettings['fetcher']> => async (url) => {
    if (url.endsWith('/bulk'))
      return Response.json({})

    return Response.json({ 'name': NAME, 'dist-tags': { latest: version }, 'time': { [version]: published }, 'versions': { [version]: { version, license: 'MIT', ...more } } })
  }

  test('lets a version through that passes, warning of its install script', async () => {
    const { result, err } = await capture(async () => vet(NAME, '0.8.0', settings({ fetcher: served('0.8.0', { scripts: { postinstall: 'node x.js' } }) })))

    expect(result).toBe(true)
    expect(err).toContain('postinstall')
  })

  test('refuses a version under the minimum age, a licence outside the allowlist or an advisory', async () => {
    const fresh = await capture(async () => vet(NAME, '0.8.0', settings({ fetcher: served('0.8.0', {}, new Date().toISOString()), minAgeDays: 14, pkgSettings: { trusted: [] } })))
    const trusted = await capture(async () => vet(NAME, '0.8.0', settings({ fetcher: served('0.8.0', {}, new Date().toISOString()), minAgeDays: 14 })))
    const licence = await capture(async () => vet(NAME, '0.8.0', settings({ fetcher: served('0.8.0'), pkgSettings: { licenses: ['Apache-2.0'] } })))
    const advisory = await capture(async () => vet(NAME, '0.8.0', settings({
      fetcher: async (url, init) => {
        if (url.endsWith('/bulk'))
          return Response.json({ [NAME]: [{ id: 1, url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', title: 'bad', severity: 'critical', vulnerable_versions: '<1.0.0' }] })

        return served('0.8.0')(url, init)
      },
    })))

    expect(fresh.result).toBe(false)
    expect(fresh.err).toContain('is refused')
    expect(trusted.result).toBe(true)
    expect(licence.result).toBe(false)
    expect(licence.err).toContain('not in the allowlist')
    expect(advisory.result).toBe(false)
    expect(advisory.err).toContain('GHSA-aaaa-bbbb-cccc')
  })

  test('--force or no --min-age lets a fresh version through', async () => {
    const fetcher = served('0.8.0', {}, new Date().toISOString())

    expect((await capture(async () => vet(NAME, '0.8.0', settings({ fetcher, isForced: true })))).result).toBe(true)
    expect((await capture(async () => vet(NAME, '0.8.0', settings({ fetcher })))).result).toBe(true)
  })
})

describe('bumpConsumers guards', () => {
  const quiet = (code = 0, text = ''): NonNullable<BumpSettings['run']> => async () => Promise.resolve({ code, text, output: '', chunks: [] } as unknown as Ran)

  test('leaves a folder alone when its package.json or lockfile has uncommitted changes', async () => {
    const ran: string[][] = []
    const run: NonNullable<BumpSettings['run']> = async (argv) => {
      ran.push(argv)

      return Promise.resolve({ code: 0, text: argv[0] === 'git' ? ' M package.json\n' : '', output: '', chunks: [] } as unknown as Ran)
    }
    const { result, err } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run, isAll: true })))

    expect(result).toBe(false)
    expect(ran.map(argv => argv[0])).toEqual(['git', 'git'])
    expect(ran[0]).toEqual(['git', 'status', '--porcelain', '--', 'package.json', 'pnpm-lock.yaml'])
    expect(ran[1]).toEqual(['git', 'status', '--porcelain', '--', 'package.json', 'bun.lock'])
    expect(stripAnsi(err)).toContain('kay package.json or its lockfile has uncommitted changes')
  })

  test('leaves a peer range and every non-registry spec as it is', async () => {
    manifest('peer', { name: 'peer', peerDependencies: { [NAME]: '^0.7.0' } })
    manifest('gitdep', { name: 'gitdep', dependencies: { [NAME]: 'github:kaynooo/kay#main' } })
    manifest('aliased', { name: 'aliased', dependencies: { [NAME]: 'npm:other@1.0.0' } })
    manifest('catalog', { name: 'catalog', dependencies: { [NAME]: 'catalog:' } })

    const ran: string[][] = []
    const run: NonNullable<BumpSettings['run']> = async (argv, cwd) => {
      ran.push(argv)

      return quiet()(argv, cwd)
    }
    const { out } = await capture(async () => bumpConsumers(NAME, '0.8.0', settings({ run })))

    expect(ran.map(argv => argv.at(-1))).toEqual([`${NAME}@0.8.0`, `${NAME}@0.8.0`])
    expect(out).toContain('4 non-registry dependencies')
    expect(out).toContain('peer range ^0.7.0, left as it is')
  })
})

describe('helpers', () => {
  test('isLocal covers every non-registry spec', () => {
    const consumer = (spec: string) => ({ dir: '.', path: '', kind: 'dependencies' as const, spec, manager: 'bun' as const })

    for (const spec of ['workspace:*', 'link:../x', 'file:../x', 'portal:../x', 'github:o/r', 'git+https://h/r.git', 'https://h/x.tgz', 'npm:other@1', 'catalog:', 'o/r#main'])
      expect(isLocal(consumer(spec))).toBe(true)

    for (const spec of ['1.2.3', '^1.2.3', '~1.2', '>=1 <2', 'latest', '*'])
      expect(isLocal(consumer(spec))).toBe(false)
  })

  test('lockfileOf finds the lockfile in the folder or up to the root', () => {
    manifest('mono', { name: 'mono' })
    manifest('mono/packages/b', { name: 'b' }, '')
    manifest('bare', { name: 'bare' }, '')

    expect(lockfileOf(join(root, 'kay'), root)).toBe('bun.lock')
    expect(lockfileOf(join(root, 'mono/packages/b'), root)).toBe('../../bun.lock')
    expect(lockfileOf(join(root, 'bare'), root)).toBeUndefined()
  })

  test('checkAndCommit stops at a failing check and commits otherwise', async () => {
    const calls: string[] = []
    const run = (failing: string): NonNullable<BumpSettings['run']> => async (argv) => {
      calls.push(argv[0] ?? '')

      return Promise.resolve({ code: argv[0] === failing ? 1 : 0, text: argv[0] === failing ? 'broke\n' : '', output: '', chunks: [] } as unknown as Ran)
    }

    expect(await checkAndCommit(NAME, '0.8.0', join(root, 'kay'), root, run('check'))).toBe('check exited 1: broke')
    expect(await checkAndCommit(NAME, '0.8.0', join(root, 'kay'), root, run('g'))).toBe('g c exited 1: broke')
    expect(await checkAndCommit(NAME, '0.8.0', join(root, 'kay'), root, run('none'))).toBeUndefined()
    expect(calls).toEqual(['check', 'check', 'g', 'check', 'g'])
  })
})

describe('an npm alias of the package', () => {
  const KAY = '@kaynooo/kayjs'
  const quiet = async (): Promise<Ran> => Promise.resolve({ code: 0, text: '', output: '', chunks: [] } as unknown as Ran)

  beforeEach(() => {
    manifest('site', { name: 'site', dependencies: { kay: `npm:${KAY}@~1.77.0` } })
    manifest('shop', { name: 'shop', devDependencies: { kay: `npm:${KAY}@1.77.0` } })
    manifest('blog', { name: 'blog', dependencies: { kay: `npm:${KAY}@~1.88.0` } })
    manifest('odd', { name: 'odd', dependencies: { kay: 'npm:other-thing@^1.0.0' } })
  })

  test('a key under dev and peer dependencies is one consumer, the first kind', () => {
    manifest('lib', { name: 'lib', devDependencies: { [KAY]: '1.0.0' }, peerDependencies: { [KAY]: '^1.0.0' } })

    expect(findConsumers(KAY, root).filter(each => each.dir === 'lib').map(each => each.kind)).toEqual(['devDependencies'])
  })

  test('is found under its key, with the dependencies naming the package itself', () => {
    expect(findConsumers(KAY, root).map(each => [each.dir, each.alias, each.spec])).toEqual([
      ['blog', 'kay', `npm:${KAY}@~1.88.0`],
      ['shop', 'kay', `npm:${KAY}@1.77.0`],
      ['site', 'kay', `npm:${KAY}@~1.77.0`],
    ])
    expect(isLocal(findConsumers(KAY, root)[0]!)).toBe(false)
  })

  test('is added back under its key, keeping the ~ or ^ of its range', () => {
    const [blog, shop, site] = findConsumers(KAY, root) as [ReturnType<typeof findConsumers>[number], ReturnType<typeof findConsumers>[number], ReturnType<typeof findConsumers>[number]]

    expect(addCommand(site, KAY, '1.88.0')).toEqual(['bun', 'add', '--no-cache', `kay@npm:${KAY}@~1.88.0`])
    expect(addCommand(shop, KAY, '1.88.0')).toEqual(['bun', 'add', '--dev', '--exact', '--no-cache', `kay@npm:${KAY}@1.88.0`])
    expect(blog.alias).toBe('kay')
  })

  test('is bumped by bumpConsumers, a folder already on the version left, and --only and --except narrowing the folders', async () => {
    const ran: string[] = []
    const run = async (argv: string[], cwd: string): Promise<Ran> => {
      ran.push(`${cwd.slice(root.length + 1)}: ${argv.slice(2).join(' ')}`)

      return quiet()
    }
    const { result, out } = await capture(async () => bumpConsumers(KAY, '1.88.0', settings({ run })))

    expect(result).toBe(true)
    expect(ran).toEqual([`shop: --dev --exact --no-cache kay@npm:${KAY}@1.88.0`, `site: --no-cache kay@npm:${KAY}@~1.88.0`])
    expect(stripAnsi(out)).toContain('blog already on 1.88.0')

    ran.length = 0
    await capture(async () => bumpConsumers(KAY, '1.88.0', settings({ run, only: ['s*'], except: ['shop'] })))

    expect(ran).toEqual([`site: --no-cache kay@npm:${KAY}@~1.88.0`])
  })

  test('choosePlan offers the folders a bump would touch, remembers the unchecked ones and asks to confirm', async () => {
    const home = temp('pkg-home-')
    const offered: string[][] = []
    const chooser = (picked: string[], yes: boolean) => ({
      pick: async (_name: string, plans: { dir: string }[], excluded: ReadonlySet<string>) => {
        offered.push([...plans.map(plan => plan.dir), ...[...excluded].map(dir => `-${dir}`)])

        return new Set(picked)
      },
      confirm: async () => yes,
    })
    const first = await capture(async () => choosePlan(KAY, '1.88.0', settings(), chooser(['site'], true), home))

    expect(first.result?.chosen).toEqual(['site'])
    expect(first.result?.declined).toEqual(['shop'])
    expect(offered[0]).toEqual(['shop', 'site'])
    expect(loadExcluded(home)).toEqual({ [KAY]: ['shop'] })

    const second = await capture(async () => choosePlan(KAY, '1.88.0', settings(), chooser(['shop', 'site'], false), home))

    expect(second.result?.chosen).toEqual([])
    expect(offered[1]).toEqual(['shop', 'site', '-shop'])
    expect(loadExcluded(home)).toEqual({ [KAY]: ['shop'] })
  })

  test('declined folders are left out and counted apart from --only and --except', async () => {
    const ran: string[] = []
    const run = async (_argv: string[], cwd: string): Promise<Ran> => {
      ran.push(cwd.slice(root.length + 1))

      return quiet()
    }

    const { out } = await capture(async () => bumpConsumers(KAY, '1.88.0', settings({ run, declined: ['shop'] })))

    expect(ran).toEqual(['site'])
    expect(out).toContain('1 folder left out by your choice')
    expect(out).not.toContain('--only or --except')
  })

  test('hints at what is named alike when nothing depends on the package', async () => {
    const { out } = await capture(async () => bumpConsumers('@kaynooo/kayjs-ui', '1.0.0', settings({ run: quiet })))

    expect(out).toContain('did you mean')
    expect(out).toContain('@kaynooo/kayjs')
  })
})

describe('pkg bump --json and help', () => {
  const OLD = '2020-01-01T00:00:00.000Z'
  const served = (version: string, more: Record<string, unknown> = {}, published = OLD): NonNullable<BumpSettings['fetcher']> => async (url) => {
    if (url.endsWith('/bulk'))
      return Response.json({})

    return Response.json({ 'name': NAME, 'dist-tags': { latest: version }, 'time': { [version]: published }, 'versions': { [version]: { version, license: 'MIT', ...more } } })
  }

  test('prints structured JSON for dry-run, success, failed install and blocked vetting without human noise', async () => {
    const ran: string[][] = []
    const okRun: NonNullable<BumpSettings['run']> = async (argv) => {
      ran.push(argv)

      return Promise.resolve({ code: 0, text: '', output: '', chunks: [] } as unknown as Ran)
    }

    const dry = await capture(async () => bump([NAME, '0.8.0', '--root', root, '--dry-run', '--json'], { fetcher: served('0.8.0'), run: okRun, configs: [], pkgSettings: {} }))

    expect(dry.result).toBe(0)
    expect(dry.err).toBe('')
    expect(ran).toEqual([])
    expect(JSON.parse(dry.out)).toMatchObject({
      name: NAME,
      version: '0.8.0',
      ok: true,
      dryRun: true,
    })

    const applied = await capture(async () => bump([NAME, '0.8.0', '--root', root, '--json'], { fetcher: served('0.8.0'), run: okRun, configs: [], pkgSettings: {} }))

    expect(applied.result).toBe(0)
    expect(applied.err).toBe('')

    const appliedJson = JSON.parse(applied.out) as { ok: boolean, consumers: { dir: string, manager: string, status: string }[] }

    expect(appliedJson.ok).toBe(true)
    expect(appliedJson.consumers.map(each => [each.dir, each.manager, each.status])).toEqual([
      ['app', 'pnpm', 'bumped'],
      ['done', 'bun', 'skipped'],
      ['kay', 'bun', 'bumped'],
      ['tools/packages/a', 'bun', 'skipped'],
    ])

    const failed = await capture(async () => bump([NAME, '0.8.0', '--root', root, '--json'], {
      fetcher: served('0.8.0'),
      configs: [],
      pkgSettings: {},
      run: async () => Promise.resolve({ code: 1, text: 'install exploded\n', output: '', chunks: [] } as unknown as Ran),
    }))

    expect(failed.result).toBe(1)
    expect(failed.err).toBe('')

    const failedJson = JSON.parse(failed.out) as { ok: boolean, consumers: { dir: string, status: string, error?: string }[] }

    expect(failedJson.ok).toBe(false)
    expect(failedJson.consumers.find(each => each.dir === 'kay')).toMatchObject({ status: 'failed' })
    expect(failedJson.consumers.find(each => each.dir === 'kay')?.error).toContain('install exploded')

    const blocked = await capture(async () => bump([NAME, '0.8.0', '--root', root, '--json'], {
      fetcher: served('0.8.0'),
      configs: [],
      pkgSettings: { licenses: ['Apache-2.0'] },
      run: okRun,
    }))

    expect(blocked.result).toBe(1)
    expect(blocked.err).toBe('')
    expect(JSON.parse(blocked.out)).toMatchObject({ name: NAME, version: '0.8.0', ok: false, blocked: true, consumers: [] })
  })

  test('help text describes multi-manager installs rather than hardcoding bun add', () => {
    const out = Bun.spawnSync([process.execPath, CLI, 'bump', '--help'], { stdout: 'pipe', stderr: 'pipe' }).stdout.toString()

    expect(out).not.toContain('bun add --exact --no-cache')
    expect(out).toContain('--json')
  })
})

describe('pkg bump API changes', () => {
  const OLD = '2020-01-01T00:00:00.000Z'
  const fetcher: NonNullable<BumpSettings['fetcher']> = async (url) => {
    if (url.endsWith('/bulk'))
      return Response.json({})

    return Response.json({ 'name': NAME, 'dist-tags': { latest: '0.9.0' }, 'time': { '0.9.0': OLD }, 'versions': { '0.9.0': { version: '0.9.0', license: 'MIT' } } })
  }
  const diff = (from: string, changes: { entry?: string, name: string, breaking: boolean, reasons: string[] }[]) => JSON.stringify({ name: NAME, from, to: '0.9.0', level: 'minor', breaking: changes.filter(each => each.breaking).length, changes: changes.map(each => ({ entry: '.', kind: 'changed', ...each })) })
  const BREAKING = diff('0.7.3', [{ name: 'createApp', breaking: true, reasons: ['required b added'] }, { entry: './sub', name: 'helper', breaking: true, reasons: ['export removed'] }, { name: 'extra', breaking: false, reasons: ['added'] }])
  const okRun: NonNullable<BumpSettings['run']> = async () => Promise.resolve({ code: 0, text: '', output: '', chunks: [] } as unknown as Ran)

  afterEach(restorePath)

  test('prints each consumer folder with a line per breaking change, none for a consumer without', async () => {
    const api = fakeApi(temp('fake-api-'), { '0.7.3': { code: 1, stdout: BREAKING }, '0.8.0': { code: 0, stdout: diff('0.8.0', [{ name: 'extra', breaking: false, reasons: ['added'] }]) } })
    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--dry-run'], { fetcher, configs: [], pkgSettings: {} }))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.out)).toContain('kay\n  breaking: createApp: required b added\n  breaking: ./sub helper: export removed\n')
    expect(res.out).not.toContain('extra')
    expect(res.out).not.toMatch(/^app$/m)
    expect(res.err).toBe('')
    expect(api.calls()).toEqual([
      `${join(root, 'app')} diff ${NAME} --from 0.8.0 --to 0.9.0 --used --json`,
      `${join(root, 'done')} diff ${NAME} --from 0.8.0 --to 0.9.0 --used --json`,
      `${join(root, 'kay')} diff ${NAME} --from 0.7.3 --to 0.9.0 --used --json`,
    ])
  })

  test('leaves out a consumer already on the version', async () => {
    const api = fakeApi(temp('fake-api-'), { '0.7.3': { code: 0, stdout: diff('0.7.3', []) }, '0.8.0': { code: 0, stdout: diff('0.8.0', []) } })
    const at080: NonNullable<BumpSettings['fetcher']> = async url => url.endsWith('/bulk') ? Response.json({}) : Response.json({ 'name': NAME, 'dist-tags': { latest: '0.8.0' }, 'time': { '0.8.0': OLD }, 'versions': { '0.8.0': { version: '0.8.0', license: 'MIT' } } })

    await capture(async () => bump([NAME, '0.8.0', '--root', root, '--dry-run'], { fetcher: at080, configs: [], pkgSettings: {} }))

    expect(api.calls().map(each => each.slice(0, each.indexOf(' ')))).toEqual([join(root, 'kay')])
  })

  test('warns when the bin cannot check and still bumps', async () => {
    fakeApi(temp('fake-api-'), { '0.7.3': { code: 2, stderr: '{"error":"no types found","code":2,"command":"api diff"}\n' }, '0.8.0': { code: 0, stdout: diff('0.8.0', []) } })

    const ran: string[][] = []
    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--yes'], { fetcher, configs: [], pkgSettings: {}, run: async (argv, cwd) => {
      ran.push([...argv, cwd])

      return okRun(argv, cwd)
    } }))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.err)).toContain('API changes not checked: no types found')
    expect(ran.map(each => each.at(-1))).toEqual([join(root, 'app'), join(root, 'done'), join(root, 'kay')])
  })

  test('prints nothing for an untyped package, and warns for output that is no report', async () => {
    fakeApi(temp('fake-api-'), { '0.7.3': { code: 0, stdout: JSON.stringify({ ...JSON.parse(BREAKING), untyped: true, changes: [] }) }, '0.8.0': { code: 0, stdout: '{"ok":true}' } })

    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--dry-run'], { fetcher, configs: [], pkgSettings: {} }))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.out)).not.toContain('breaking')
    expect(stripAnsi(res.err)).toContain('API changes not checked: api printed no report')
  })

  test('says once that the bin is missing and goes on', async () => {
    noApi(temp('no-api-'))

    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--dry-run'], { fetcher, configs: [], pkgSettings: {} }))

    expect(res.result).toBe(0)
    expect(stripAnsi(res.err).match(/api bin not found, API changes not checked: bun install -g @kaynooo\/cli-api/g)).toHaveLength(1)
  })

  test('carries the report in the JSON consumers and prints nothing else', async () => {
    fakeApi(temp('fake-api-'), { '0.7.3': { code: 1, stdout: BREAKING }, '0.8.0': { code: 2, stderr: 'boom' } })

    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--dry-run', '--json'], { fetcher, configs: [], pkgSettings: {} }))
    const consumers = (JSON.parse(res.out) as { consumers: { dir: string, api?: { breaking?: number, changes?: { name: string }[], error?: string } }[] }).consumers

    expect(res.err).toBe('')
    expect(consumers.find(each => each.dir === 'kay')?.api?.breaking).toBe(2)
    expect(consumers.find(each => each.dir === 'kay')?.api?.changes?.map(each => each.name)).toEqual(['createApp', 'helper', 'extra'])
    expect(consumers.find(each => each.dir === 'app')?.api).toEqual({ error: 'boom' })
    expect(consumers.find(each => each.dir === 'tools/packages/a')).not.toHaveProperty('api')
  })

  test('stays silent in JSON when the bin is missing', async () => {
    noApi(temp('no-api-'))

    const res = await capture(async () => bump([NAME, '0.9.0', '--root', root, '--dry-run', '--json'], { fetcher, configs: [], pkgSettings: {} }))

    expect(res.err).toBe('')
    expect(JSON.parse(res.out)).toMatchObject({ ok: true })
  })
})
