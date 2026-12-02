import type { AuthorInfo, ChangelogOptions } from '../../src/changelog/types'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { deleteRelease, deleteRemoteTag, getRelease, hasRemoteTag, hasTagOnGitea, resolveAuthorInfo, sendRelease, uploadAssets } from '../../src/changelog/gitea'

const tempDir = tempDirs()

const options = { baseUrlApi: 'forge.example/api/v1', repo: 'owner/repo', token: 'secret' } as ChangelogOptions

function answer(routes: Record<string, unknown>) {
  const asked: string[] = []

  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const url = String(input)

    asked.push(url)
    const path = Object.keys(routes).find(route => url.includes(route))

    return path === undefined ? new Response('not found', { status: 404 }) : Response.json(routes[path])
  }) as typeof fetch)

  return asked
}

function author(commits: string[]): AuthorInfo {
  return { name: 'Ada', email: 'Ada@Example.com', commits }
}

afterEach(() => {
  mock.restore()
})

it('takes the login from the author\'s first commit, without searching', async () => {
  const asked = answer({ '/repos/owner/repo/git/commits/abc': { author: { login: 'ada', avatar_url: 'https://forge.example/avatars/ada' } } })

  expect(await resolveAuthorInfo(options, author(['abc']))).toMatchObject({ login: 'ada', avatar: 'https://forge.example/avatars/ada' })
  expect(asked).toHaveLength(1)
})

it('searches a co-author by email on Forgejo\'s users/search, keeping only the exact email', async () => {
  const asked = answer({ '/users/search?q=Ada%40Example.com': { ok: true, data: [{ login: 'adam', email: 'adam@example.com' }, { login: 'ada', email: 'ada@example.com' }] } })

  expect((await resolveAuthorInfo(options, author([]))).login).toBe('ada')
  expect(asked).toEqual(['https://forge.example/api/v1/users/search?q=Ada%40Example.com'])
})

it('leaves the login unset when no account shows that email', async () => {
  answer({ '/users/search': { ok: true, data: [] } })

  expect((await resolveAuthorInfo(options, author([]))).login).toBeUndefined()
})

it('encodes the tag in the release and tag urls and bounds every request in time', async () => {
  const seen: { url: string, signal: AbortSignal | null | undefined }[] = []

  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), signal: init?.signal })

    return Response.json({ id: 1, name: 'x', url: '', html_url: '' })
  }) as typeof fetch)

  const withRelease = { ...options, releaseRepo: 'owner/release' }
  const logSpy = spyOn(console, 'log')

  await getRelease(withRelease, 'v1/a#b')
  await hasRemoteTag(withRelease, 'v1/a#b')
  await hasTagOnGitea('v1/a#b', options)
  await hasTagOnGitea('v1/a#b', withRelease)
  await deleteRelease(withRelease, 1)
  await deleteRemoteTag(withRelease, 'v1/a#b')

  expect(seen.map(s => s.url)).toEqual([
    'https://forge.example/api/v1/repos/owner/release/releases/tags/v1%2Fa%23b',
    'https://forge.example/api/v1/repos/owner/release/tags/v1%2Fa%23b',
    'https://forge.example/api/v1/repos/owner/repo/tags/v1%2Fa%23b',
    'https://forge.example/api/v1/repos/owner/release/tags/v1%2Fa%23b',
    'https://forge.example/api/v1/repos/owner/release/releases/1',
    'https://forge.example/api/v1/repos/owner/release/tags/v1%2Fa%23b',
  ])
  expect(seen.every(s => s.signal instanceof AbortSignal)).toBe(true)
  expect(logSpy).not.toHaveBeenCalled()
})

it('counts the assets it could not upload', async () => {
  const dir = tempDir('changelog-assets-')
  const file = join(dir, 'a.txt')
  const withRelease = { ...options, releaseRepo: 'owner/repo', to: 'v1' }

  await Bun.write(file, 'a')
  answer({ '/releases/tags/v1': { id: 7 }, '/assets': { ok: true } })
  spyOn(console, 'log').mockImplementation(() => undefined)
  spyOn(process.stderr, 'write').mockImplementation(() => true)

  expect(await uploadAssets(withRelease, [file])).toBe(0)
  expect(await uploadAssets(withRelease, [file, join(dir, 'missing.txt')])).toBe(1)
})

describe('on GitHub', () => {
  const github = { baseUrlApi: 'api.github.com', provider: 'github', repo: 'owner/repo', releaseRepo: 'owner/repo', token: 'secret', to: 'v1/a' } as ChangelogOptions

  it('reads tags through git refs, and sends GitHub\'s bearer token and media type', async () => {
    const seen: { url: string, method: string, headers: Record<string, string> }[] = []

    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? 'GET', headers: init?.headers as Record<string, string> })

      return Response.json({ id: 1, name: 'x', url: '', html_url: '' })
    }) as typeof fetch)

    await getRelease(github, 'v1/a')
    await hasRemoteTag(github, 'v1/a')
    await hasTagOnGitea('v1/a', github)
    await deleteRemoteTag(github, 'v1/a')

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      'GET https://api.github.com/repos/owner/repo/releases/tags/v1%2Fa',
      'GET https://api.github.com/repos/owner/repo/git/ref/tags/v1%2Fa',
      'GET https://api.github.com/repos/owner/repo/git/ref/tags/v1%2Fa',
      'DELETE https://api.github.com/repos/owner/repo/git/refs/tags/v1%2Fa',
    ])
    expect(seen[0]!.headers).toMatchObject({ accept: 'application/vnd.github+json', authorization: 'Bearer secret' })
  })

  it('takes the login from the commit, and never searches users by email', async () => {
    const asked = answer({ '/repos/owner/repo/commits/abc': { author: { login: 'ada', avatar_url: 'https://avatars.example/ada' } } })

    expect(await resolveAuthorInfo(github, author(['abc']))).toMatchObject({ login: 'ada', avatar: 'https://avatars.example/ada' })
    expect((await resolveAuthorInfo(github, author([]))).login).toBeUndefined()
    expect(asked).toEqual(['https://api.github.com/repos/owner/repo/commits/abc'])
  })

  it('uploads an asset as its raw bytes to uploads.github.com', async () => {
    const dir = tempDir('changelog-gh-assets-')
    const file = join(dir, 'a.txt')
    const uploads: { url: string, type: string | undefined, body: string }[] = []

    await Bun.write(file, 'a')
    spyOn(console, 'log').mockImplementation(() => undefined)
    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)

      if (url.includes('/releases/tags/'))
        return Response.json({ id: 7 })

      uploads.push({ url, type: (init?.headers as Record<string, string>)['content-type'], body: await new Response(init?.body).text() })

      return Response.json({})
    }) as typeof fetch)

    expect(await uploadAssets(github, [file])).toBe(0)
    expect(uploads).toEqual([{ url: 'https://uploads.github.com/repos/owner/repo/releases/7/assets?name=a.txt', type: 'application/octet-stream', body: 'a' }])
  })
})

describe('sendRelease and GitLab asset refusal', () => {
  it('never writes to console.log directly and routes status to the optional logger', async () => {
    const logSpy = spyOn(console, 'log')
    const logged: string[] = []

    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      if (String(input).includes('/releases/tags/'))
        return new Response('not found', { status: 404 })

      return Response.json({ id: 1, name: 'v1.0.0', url: 'https://forge.example/api/v1/repos/owner/repo/releases/1', html_url: 'https://forge.example/owner/repo/releases/tag/v1.0.0' })
    }) as typeof fetch)

    const url = await sendRelease({ ...options, releaseRepo: 'owner/repo', to: 'v1.0.0' }, 'notes', line => logged.push(line))

    expect(url).toBe('https://forge.example/owner/repo/releases/tag/v1.0.0')
    expect(logSpy).not.toHaveBeenCalled()
    expect(logged).toEqual(['Creating release notes...', 'Released on https://forge.example/owner/repo/releases/tag/v1.0.0'])
  })

  it('refuses uploadAssets on GitLab with a clear error instead of hitting a Forgejo endpoint', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch')
    const gitlab = { baseUrlApi: 'gitlab.com/api/v4', provider: 'gitlab', repo: 'group/sub/repo', releaseRepo: 'group/sub/repo', token: 'secret', to: 'v1.0.0' } as ChangelogOptions

    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(uploadAssets(gitlab, ['dist/app.tar.gz'])).rejects.toThrow('not supported on GitLab')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
