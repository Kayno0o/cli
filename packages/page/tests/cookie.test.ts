import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import process from 'node:process'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()
const HEAD = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>fixture</title><style>body{margin:0}.box{height:100px;background:#c33}</style>'
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const HTML = { 'content-type': 'text/html' }

let server: ReturnType<typeof Bun.serve>
let base = ''

async function run(args: string[]): Promise<{ code: number, out: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])

  return { code, out }
}

// The session is the cookie `sid=ok`; the pages it is shot at, their subresources and the sign-in page all sit away from each other's paths.
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const signedIn = request.headers.get('cookie')?.includes('sid=ok') === true
      const denied = new Response('no', { status: 401 })

      if (pathname === '/deep/page')
        return new Response(`${HEAD}<img src="/img" alt="" width="1" height="1">`, { headers: HTML })

      if (pathname === '/deep/box')
        return new Response(`${HEAD}<body><script src="/box.js"></script></body>`, { headers: HTML })

      if (pathname === '/img')
        return signedIn ? new Response(PIXEL, { headers: { 'content-type': 'image/png' } }) : denied

      if (pathname === '/box.js')
        return signedIn ? new Response('document.body.insertAdjacentHTML("beforeend", \'<div class="box"></div>\')', { headers: { 'content-type': 'text/javascript' } }) : denied

      if (pathname === '/auth/sign-in')
        return signedIn ? Response.redirect(`${base}/`, 302) : new Response(`${HEAD}<p>Sign in</p>`, { headers: HTML })

      return signedIn ? new Response(`${HEAD}<p>Home</p>`, { headers: HTML }) : Response.redirect(`${base}/auth/sign-in`, 302)
    },
  })
  base = server.url.origin
})

afterAll(async () => {
  await server.stop(true)
})

describe('--cookie', () => {
  test('page check sends it to every path of the target\'s origin, a subresource and a redirect target included', async () => {
    const out = temp('page-cookie-')

    expect(await run(['check', `${base}/deep/page`, '--cookie', 'sid=ok', '-o', out, '--json', '-w', '800'])).toMatchObject({ code: 0 })

    const signedIn = JSON.parse((await run(['check', `${base}/auth/sign-in`, '--cookie', 'sid=ok', '-o', out, '--json', '-w', '800', '--skip', 'font'])).out) as { findings: { kind: string, message: string }[], failed: unknown[] }

    expect(signedIn.failed).toEqual([])
    expect(signedIn.findings.map(({ kind, message }) => `${kind}: ${message}`)).toEqual([`redirect: landed on ${base}/`])
  }, 60_000)

  test('page shift and page diff take it the same way', async () => {
    const dir = temp('page-cookie-')
    const file = join(dir, 'box.html')

    await Bun.write(file, `${HEAD}<div class="box"></div>`)

    expect(await run(['shift', file, `${base}/deep/box`, '--cookie', 'sid=ok', '-w', '800', '--json'])).toMatchObject({ code: 0 })
    expect(await run(['diff', file, `${base}/deep/box`, '--cookie', 'sid=ok', '-w', '800', '-o', dir, '--json'])).toMatchObject({ code: 0 })
  }, 60_000)
})
