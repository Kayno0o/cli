import { realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { $ } from 'bun'
import { describe, expect, test } from 'bun:test'
import { release } from '../src/commands/release'
import { parseTargets } from '../src/commands/release-many'

const temp = tempDirs()

describe('parseTargets', () => {
  test('gives each folder the level after its colon, else the default', () => {
    expect(parseTargets('a,b:minor,c', 'patch')).toEqual([{ folder: 'a', level: 'patch' }, { folder: 'b', level: 'minor' }, { folder: 'c', level: 'patch' }])
  })

  test('rejects a level that is none', () => {
    expect(() => parseTargets('a:huge', 'patch')).toThrow('a:huge is no folder[:level]')
  })
})

describe('release of several packages', () => {
  async function workspace(): Promise<string> {
    const root = temp('ft-release-many-')

    await $`git init -q --bare -b main ${root}/origin.git && git clone -q ${root}/origin.git ${root}/work`.cwd(root).quiet()

    const work = join(root, 'work')

    await Bun.write(join(work, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }))
    await Bun.write(join(work, 'packages', 'b', 'package.json'), JSON.stringify({ name: 'b', version: '2.0.0' }))
    await Bun.write(join(work, 'packages', 'kit', 'package.json'), JSON.stringify({ name: 'kit', version: '3.0.0', private: true }))
    await $`git config user.name t && git config user.email t@t && git add . && git commit -q -m init && git push -q origin main`.cwd(work).quiet()

    return work
  }

  async function inside<T>(work: string, body: () => Promise<T>): Promise<T> {
    const home = process.cwd()

    process.chdir(work)

    try {
      return await body()
    }
    finally {
      process.chdir(home)
    }
  }

  test('--package a,b:minor plans each one with its own level, in one push', async () => {
    const { result, out } = await inside(await workspace(), async () => capture(async () => release(['patch', '--dry-run', '--package', 'a,b:minor'])))

    expect(result).toBe(0)
    expect(out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1')
    expect(out).toContain('would release b 2.0.0 -> 2.1.0, tagged b-v2.1.0')
    expect(out).toContain('push main and a-v1.0.1, b-v2.1.0 in one atomic push')
  })

  test('--all takes the published packages only', async () => {
    const { out } = await inside(await workspace(), async () => capture(async () => release(['patch', '--dry-run', '--all'])))

    expect(out).toContain('tagged a-v1.0.1')
    expect(out).toContain('tagged b-v2.0.1')
    expect(out).not.toContain('kit')
  })

  describe('API changes in a dry run', () => {
    const diff = {
      name: 'a',
      from: 'a-v1.0.0',
      to: 'working tree',
      level: 'minor',
      breaking: 1,
      changes: [
        { entry: '.', name: 'gone', kind: 'removed', breaking: true, reasons: ['removed', 'was exported'] },
        { entry: './sub', name: 'deep', kind: 'removed', breaking: true, reasons: [] },
        { entry: '.', name: 'x', kind: 'added', breaking: false, reasons: [] },
        { entry: '.', name: 'y', kind: 'added', breaking: false, reasons: [] },
        { entry: '.', name: 'z', kind: 'changed', breaking: false, reasons: [] },
      ],
    }

    // A fake `api` first on PATH: it logs its argv and cwd, prints the JSON and exits with the code given.
    async function withApi<T>(json: string, code: number, body: (log: string) => Promise<T>): Promise<T> {
      const bin = temp('ft-fake-api-')
      const log = join(bin, 'log')

      await Bun.write(join(bin, 'api'), `#!/bin/sh\necho "$PWD $@" >> ${log}\ncat <<'EOF'\n${json}\nEOF\n[ ${code} = 2 ] && echo '{"error":"no tsconfig","code":2,"command":"api diff"}' >&2\nexit ${code}\n`)
      await $`chmod +x ${join(bin, 'api')}`.quiet()

      const path = process.env.PATH

      process.env.PATH = `${bin}:${path}`

      try {
        return await body(log)
      }
      finally {
        process.env.PATH = path
      }
    }

    async function tagged(): Promise<string> {
      const work = await workspace()

      await $`git tag a-v1.0.0 && git tag b-v2.0.0`.cwd(work).quiet()

      return work
    }

    test('lists breaking changes, counts the others and warns when the level asked is below the suggestion', async () => {
      const work = await tagged()

      await withApi(JSON.stringify(diff), 1, async (log) => {
        const { out } = await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a'])))

        expect(out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1\n  breaking: gone: removed; was exported\n  breaking: ./sub deep: removed\n  2 added, 1 changed\n  warning: a asks patch, its API changes suggest minor\n')
        expect(await Bun.file(log).text()).toBe(`${await realpath(work)} diff ./packages/a --from a-v1.0.0 --json\n`)
      })
    })

    test('does not warn when the level asked reaches the suggestion, by name or by exact version', async () => {
      const work = await tagged()

      await withApi(JSON.stringify(diff), 1, async () => {
        expect((await inside(work, async () => capture(async () => release(['minor', '--dry-run', '-p', 'a'])))).out).not.toContain('warning')
        expect((await inside(work, async () => capture(async () => release(['1.1.0', '--dry-run', '-p', 'a'])))).out).not.toContain('warning')
        expect((await inside(work, async () => capture(async () => release(['1.0.1', '--dry-run', '-p', 'a'])))).out).toContain('warning: a asks patch')
      })

      await withApi(JSON.stringify({ ...diff, level: 'major' }), 1, async () => {
        expect((await inside(work, async () => capture(async () => release(['2.0.0', '--dry-run', '-p', 'a'])))).out).not.toContain('warning')
        expect((await inside(work, async () => capture(async () => release(['minor', '--dry-run', '-p', 'a'])))).out).toContain('warning: a asks minor, its API changes suggest major')
      })
    })

    test('says nothing for an untyped package or for output that is no report', async () => {
      const work = await tagged()

      await withApi(JSON.stringify({ ...diff, untyped: true, level: 'patch', breaking: 0, changes: [] }), 0, async () => {
        expect((await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a'])))).out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1\n')
      })
      await withApi('{"ok":true}', 0, async () => {
        expect((await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a'])))).out).toContain('tagged a-v1.0.1\n  warning: API changes of a not checked: api printed no report\n')
      })
    })

    test('prints nothing for a package with no change, and skips one with no last tag', async () => {
      const work = await workspace()

      await $`git tag a-v1.0.0`.cwd(work).quiet()
      await withApi(JSON.stringify({ ...diff, level: 'patch', breaking: 0, changes: [] }), 0, async (log) => {
        const { out } = await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a,b'])))

        expect(out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1\nwould release b')
        expect(await Bun.file(log).text()).toContain('--from a-v1.0.0')
        expect(await Bun.file(log).text()).not.toContain('packages/b')
      })
    })

    test('names the package and goes on when the api bin could not check', async () => {
      const work = await tagged()

      await withApi('', 2, async () => {
        const { out, result } = await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a'])))

        expect(result).toBe(0)
        expect(out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1\n  warning: API changes of a not checked: no tsconfig\n')
      })
    })

    test('without the api bin the plan is the same', async () => {
      const work = await tagged()
      const path = process.env.PATH

      process.env.PATH = [Bun.which('git'), process.execPath].map(bin => dirname(bin ?? '')).join(':')

      try {
        const { out } = await inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a'])))

        expect(out).toContain('would release a 1.0.0 -> 1.0.1, tagged a-v1.0.1\n  1. ')
      }
      finally {
        process.env.PATH = path
      }
    })
  })

  test('a folder with no package stops the release before anything runs', async () => {
    const work = await workspace()

    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(inside(work, async () => capture(async () => release(['patch', '--dry-run', '-p', 'a,nope,b'])))).rejects.toThrow('no package.json in nope')
  })

  test('refuses --tagged and --all with --package', async () => {
    const work = await workspace()

    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(inside(work, async () => capture(async () => release(['patch', '--all', '-p', 'a,b'])))).rejects.toThrow('give at most one of --all, --changed or --package')
  })
})
