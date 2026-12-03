import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import { describe, expect, test } from 'bun:test'

const ROOT = new URL('..', import.meta.url).pathname
const ISOLATE = resolve(ROOT, 'tests/isolate.ts')
const PACKAGES = readdirSync(`${ROOT}packages`).filter(dir => existsSync(join(ROOT, 'packages', dir, 'package.json'))).sort()
const XDG_LINE = /^XDG=(.*)$/m

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'cli-isolate-test-'))

  try {
    fn(dir)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('the test preload', () => {
  test('makes this checkout\'s remotes unpushable from the git a test starts', async () => {
    const dry = await $`git push --dry-run origin HEAD:refs/heads/never`.cwd(ROOT).nothrow().quiet()

    expect(dry.exitCode).not.toBe(0)
    expect(dry.stderr.toString()).toContain('push-refused-in-tests')
  })

  test('rewrites every push URL, explicit pushurl entries included', async () => {
    const urls = (await $`git remote get-url --push --all origin`.cwd(ROOT).text()).trim().split('\n')

    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every(url => url.startsWith('/nonexistent/push-refused-in-tests/'))).toBe(true)
  })

  test('every package has a bunfig.toml preloading tests/isolate.ts and excludes it from package files', () => {
    const missing: string[] = []
    const badFiles: string[] = []

    for (const dir of PACKAGES) {
      const pkgDir = join(ROOT, 'packages', dir)
      const bunfigPath = join(pkgDir, 'bunfig.toml')

      if (!existsSync(bunfigPath)) {
        missing.push(dir)
      }
      else {
        const parsed = Bun.TOML.parse(readFileSync(bunfigPath, 'utf8')) as { test?: { preload?: string[] } }
        const preloads = (parsed.test?.preload ?? []).map(entry => resolve(pkgDir, entry))

        if (!preloads.includes(ISOLATE))
          missing.push(dir)
      }

      const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { files?: string[] }

      if (!Array.isArray(manifest.files) || manifest.files.includes('bunfig.toml'))
        badFiles.push(dir)
    }

    expect(missing).toEqual([])
    expect(badFiles).toEqual([])
  })

  test('bun pm pack does not include bunfig.toml in a package tarball', () => {
    const packed = Bun.spawnSync([process.execPath, 'pm', 'pack', '--dry-run', '--ignore-scripts'], {
      cwd: join(ROOT, 'packages', 'ft'),
      stdout: 'pipe',
      stderr: 'pipe',
    })

    expect(packed.exitCode).toBe(0)
    expect(packed.stdout.toString() + packed.stderr.toString()).not.toContain('bunfig.toml')
  })

  test('bun test run from a package directory isolates XDG_CONFIG_HOME away from the caller', () => {
    withTemp((dir) => {
      const canary = join(dir, 'canary-config')
      const probe = join(dir, 'probe.test.ts')

      mkdirSync(canary, { recursive: true })
      writeFileSync(probe, 'import { test } from \'bun:test\'\ntest(\'prints xdg\', () => console.log(\'XDG=\' + (process.env.XDG_CONFIG_HOME ?? \'\')))\n')

      const run = Bun.spawnSync([process.execPath, 'test', probe], {
        cwd: join(ROOT, 'packages', 'ft'),
        env: { ...process.env, XDG_CONFIG_HOME: canary },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      expect(run.exitCode).toBe(0)

      const reported = XDG_LINE.exec(run.stdout.toString())?.[1] ?? ''

      expect(reported).not.toBe('')
      expect(reported).not.toBe(canary)
      expect(reported).not.toBe(join(homedir(), '.config'))
      expect(reported.startsWith(tmpdir())).toBe(true)
    })
  })

  test('ft config tests never write to or delete from an inherited XDG_CONFIG_HOME even without preload', () => {
    withTemp((dir) => {
      const canary = join(dir, 'canary-config')
      const sentinels: [string, string][] = [
        [join(canary, 'kaynooo-cli', 'config.json'), '{"sentinel":true}\n'],
        [join(canary, 'tea', 'config.yml'), 'logins:\n  - name: sentinel\n'],
        [join(canary, 'glab-cli', 'config.yml'), 'hosts:\n  sentinel.example:\n    token: keep\n'],
      ]

      for (const [file, content] of sentinels) {
        mkdirSync(join(file, '..'), { recursive: true })
        writeFileSync(file, content)
      }

      const env = { ...process.env, XDG_CONFIG_HOME: canary, GLAB_CONFIG_DIR: join(canary, 'glab-cli') }
      const forge = Bun.spawnSync([process.execPath, 'test', 'forge.test.ts'], {
        cwd: join(ROOT, 'packages', 'ft', 'tests'),
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const changelog = Bun.spawnSync([process.execPath, 'test', 'git.test.ts'], {
        cwd: join(ROOT, 'packages', 'ft', 'tests', 'changelog'),
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })

      expect(forge.exitCode).toBe(0)
      expect(changelog.exitCode).toBe(0)

      for (const [file, content] of sentinels) {
        expect(existsSync(file)).toBe(true)
        expect(readFileSync(file, 'utf8')).toBe(content)
      }
    })
  })
})
