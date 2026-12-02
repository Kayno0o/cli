import { join } from 'node:path'
import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { $ } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import { releaseCommand } from '../src/commands/release'

const temp = tempDirs()

async function runRelease(args: string[]): Promise<number> {
  return runCli({ name: 'ft', version: '0', about: '', usage: false, commands: { release: releaseCommand } }, ['release', ...args])
}

async function setupRepo() {
  const root = temp('ft-release-notes-undo-')
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')

  await $`git init -q --bare -b main ${origin} && git clone -q ${origin} ${work}`.cwd(root).quiet()
  await $`git config user.name Ada && git config user.email ada@example.com && git config commit.gpgsign false`.cwd(work).quiet()
  await Bun.write(join(work, 'a.txt'), 'v1\n')
  await $`git add a.txt && git commit -q -m "feat: initial" && git tag v1.0.0 && git push -q origin main v1.0.0`.cwd(work).quiet()
  await Bun.write(join(work, 'a.txt'), 'v2\n')
  await $`git add a.txt && git commit -q -m "fix: tighten json output" && git tag v1.0.1`.cwd(work).quiet()

  return { root, origin, work }
}

describe('ft release notes --json and ft release undo', () => {
  const startCwd = process.cwd()
  const savedEnv = {
    FORGE_API_URL: process.env.FORGE_API_URL,
    FORGE_TOKEN: process.env.FORGE_TOKEN,
    FORGE_REPO: process.env.FORGE_REPO,
    FORGE_PROVIDER: process.env.FORGE_PROVIDER,
  }

  afterEach(() => {
    process.chdir(startCwd)

    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined)
        Reflect.deleteProperty(process.env, key)
      else
        process.env[key] = value
    }
  })

  test('ft release notes --json emits pure valid JSON on stdout with no leaked console logs', async () => {
    const { work } = await setupRepo()

    using server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)

        if (req.method === 'GET' && url.pathname.includes('/releases/tags/'))
          return new Response('not found', { status: 404 })

        if (req.method === 'POST' && url.pathname.endsWith('/releases')) {
          const body = await req.json() as { tag_name: string }

          return Response.json({
            id: 42,
            name: body.tag_name,
            url: `${url.origin}${url.pathname}/42`,
            html_url: `https://forge.example/owner/repo/releases/tag/${body.tag_name}`,
          })
        }

        return new Response('not found', { status: 404 })
      },
    })

    process.chdir(work)
    process.env.FORGE_API_URL = `${server.url.origin}/api/v1`
    process.env.FORGE_TOKEN = 'test-token'
    process.env.FORGE_REPO = 'owner/repo'

    const { result, out, err } = await capture(async () => runRelease(['notes', '--to', 'v1.0.1', '--json']))

    expect(result).toBe(0)
    expect(out).not.toContain('Creating release notes')
    expect(out).not.toContain('Released on')

    const parsed = JSON.parse(out) as { status: string, from: string, to: string, commits: number, notes: string, url: string }

    expect(parsed).toMatchObject({
      status: 'released',
      from: 'v1.0.0',
      to: 'v1.0.1',
      commits: 1,
      url: 'https://forge.example/owner/repo/releases/tag/v1.0.1',
    })
    expect(parsed.notes).toContain('Tighten json output')
    expect(err).toContain('Creating release notes...')
    expect(err).toContain('Released on https://forge.example/owner/repo/releases/tag/v1.0.1')
  })

  test('ft release undo previews with --dry-run, undoes local tag and unpushed commit with --yes --json, and protects pushed commits', async () => {
    const { work } = await setupRepo()

    process.chdir(work)
    process.env.FORGE_API_URL = 'http://127.0.0.1:9/api/v1'
    process.env.FORGE_REPO = 'owner/repo'

    const preview = await capture(async () => runRelease(['undo', 'v1.0.1', '--dry-run', '--json']))

    expect(preview.result).toBe(0)
    expect(JSON.parse(preview.out)).toMatchObject({
      status: 'dry-run',
      tag: 'v1.0.1',
      localTag: true,
      remoteTag: false,
      commitReset: { subject: 'fix: tighten json output' },
    })

    // --json without --yes is refused
    const refused = await capture(async () => runRelease(['undo', 'v1.0.1', '--json']))

    expect(refused.result).toBe(2)

    const undone = await capture(async () => runRelease(['undo', 'v1.0.1', '--yes', '--json']))

    expect(undone.result).toBe(0)
    expect(JSON.parse(undone.out)).toMatchObject({
      status: 'undone',
      tag: 'v1.0.1',
      localTag: true,
      remoteTag: false,
      commitReset: { subject: 'fix: tighten json output' },
    })
    expect((await $`git tag`.cwd(work).text()).trim()).toBe('v1.0.0')
    expect((await $`git log -1 --format=%s`.cwd(work).text()).trim()).toBe('feat: initial')

    // v1.0.0 is pushed to origin/main, so commit reset is skipped without --force
    const pushedDry = await capture(async () => runRelease(['undo', 'v1.0.0', '--dry-run', '--json']))

    expect(pushedDry.result).toBe(0)
    expect(JSON.parse(pushedDry.out)).toMatchObject({
      status: 'dry-run',
      tag: 'v1.0.0',
      localTag: true,
      commitReset: null,
    })
  })
})
