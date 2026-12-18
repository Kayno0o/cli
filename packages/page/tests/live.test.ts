import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const FIXTURES = new URL('fixtures/', import.meta.url).pathname
const temp = tempDirs()
// Sessions live under the cache folder, one per test file so no other run shares them.
const cache = temp('page-live-cache-')

async function page(args: string[], cwd = FIXTURES): Promise<{ code: number, out: string, err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', XDG_CACHE_HOME: cache } })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

describe('a page session', () => {
  let opened: { code: number, out: string, err: string }

  beforeAll(async () => {
    opened = await page(['open', 'session.html'])
  }, 60_000)

  afterAll(async () => {
    await page(['close'])
  })

  test('open prints where the page is and the defects it has', () => {
    expect(opened.out.split('\n')).toEqual([`at file://${FIXTURES}session.html`, '+ covered button#under: covered by div#banner, which takes the click', ''])
    expect(opened.code).toBe(1)
  })

  test('snapshot shows the page with refs', async () => {
    const { code, out } = await page(['snapshot'])

    expect(code).toBe(0)
    expect(out).toContain('- button "Open panel" [ref=e6]')
    expect(out).toContain('- textbox "Name" [ref=e4]')
  })

  test('a click on a covered element is refused at once, naming what covers it', async () => {
    const { code, err } = await page(['click', '#under'])

    expect(err).toContain('#under is covered by div#banner, which would take the click')
    expect(code).toBe(1)
  })

  test('hover reaches an uncovered element and refuses a covered one naming what covers it', async () => {
    expect(await page(['hover', '#tip'])).toEqual({ code: 1, out: '+ console warning: hovered\n', err: '' })

    const covered = await page(['hover', '#under'])

    expect(covered.err).toContain('#under is covered by div#banner, which would take the pointer')
    expect(covered.code).toBe(1)
  })

  test('fill through a ref changes nothing to report', async () => {
    expect(await page(['fill', 'e4', 'Ada'])).toEqual({ code: 0, out: 'ok: nothing new\n', err: '' })
  })

  test('select picks an option by its label', async () => {
    expect(await page(['select', 'e5', 'Large'])).toEqual({ code: 1, out: '+ console warning: size l\n', err: '' })
  })

  test('a click reports the defect it caused', async () => {
    expect(await page(['click', 'e6'])).toEqual({ code: 1, out: '+ overflow div#wide: right edge at 2024px, 584px past the 1440px viewport\n', err: '' })
  })

  test('a console error logged by an action is reported with it', async () => {
    const { code, out } = await page(['click', 'e7', '--json'])

    expect(JSON.parse(out)).toEqual({ url: `file://${FIXTURES}session.html`, moved: false, heard: [{ kind: 'console', message: 'boom' }], appeared: [], gone: [] })
    expect(code).toBe(1)
  })

  test('check --session works bare for the default session and measures the page as the actions left it', async () => {
    const { code, out } = await page(['check', '--session', '--only', 'overflow', '--json', '--no-shots'])

    expect(JSON.parse(out)).toEqual({ shots: [], findings: [{ target: `file://${FIXTURES}session.html`, width: 1440, kind: 'overflow', selector: 'div#wide', message: 'right edge at 2024px, 584px past the 1440px viewport' }], failed: [] })
    expect(code).toBe(1)
  })

  test('check --session shoots the page under the session\'s name', async () => {
    const out = temp('page-live-shots-')
    const { shots } = JSON.parse((await page(['check', '-s', 'default', '--only', 'overflow', '--json', '-o', out])).out) as { shots: { path: string }[] }

    expect(shots.map(shot => shot.path)).toEqual([join(out, 'session-default.png')])
    expect(existsSync(join(out, 'session-default.png'))).toBe(true)
  })

  test('check --session keeps unheard errors of excluded kinds until a later check asks for them', async () => {
    expect((await page(['click', '#later'])).out).toBe('ok: nothing new\n')

    // The page logs a second after the click, long after the click has answered.
    await Bun.sleep(1_200)

    expect((await page(['check', '--session', '--only', 'overflow', '--no-shots'])).code).toBe(1)
    expect((await page(['check', '--session', '--only', 'console', '--no-shots'])).out).toContain('  late')
  })

  test('check --session refuses a target, a page option, or a bad --ignore selector with exit 2', async () => {
    expect((await page(['check', '--session', 'clean.html'])).err).toContain('give no target')
    expect((await page(['check', '-s', 'default', '--dark'])).err).toContain('its options go to page open')

    const badIgnore = await page(['check', '--session', '--no-shots', '--ignore', '[[['])

    expect(badIgnore.err).toContain('--ignore takes a valid CSS selector')
    expect(badIgnore.code).toBe(2)
  })

  test('a ref missing from the page is refused instead of waited for', async () => {
    const { code, err } = await page(['click', 'e99'])

    expect(err).toContain('e99 is not on the page any more: run page snapshot again')
    expect(code).toBe(1)
  })

  test('following a link prints the new URL and the defects gone with the old page', async () => {
    const { code, out } = await page(['click', 'e8'])

    expect(out.split('\n')).toEqual([
      `at file://${FIXTURES}clean.html`,
      '- overflow div#wide: right edge at 2024px, 584px past the 1440px viewport',
      '- covered button#under: covered by div#banner, which takes the click',
      'ok: nothing new, 2 gone',
      '',
    ])
    expect(code).toBe(0)
  })

  test('press reaches the page', async () => {
    expect(await page(['press', 'Tab'])).toEqual({ code: 0, out: 'ok: nothing new\n', err: '' })
  })

  test('opening again with the same options keeps the page and its window name, and reports all defects fresh', async () => {
    const first = await page(['open', 'session.html'])

    expect(first.out).toContain('+ overflow div#wide')
    expect(first.out).toContain('+ covered button#under')
    expect(first.code).toBe(1)

    // Opening the same page again must not suppress defects already seen on it.
    const second = await page(['open', 'session.html'])

    expect(second.out).toContain('+ covered button#under')
    expect(second.out).not.toContain('- covered')
    expect(second.code).toBe(1)
  })

  test('a console line from a frame the page removes is reported once, however often the page is opened', async () => {
    const first = await page(['open', 'console-frame.html'])
    const second = await page(['open', 'console-frame.html'])

    for (const opened of [first, second])
      expect(opened.out.split('\n').filter(line => line.startsWith('+ console'))).toEqual(['+ console warning: main warning', '+ console main error', '+ console frame error'])
  })

  test('opening at another viewport starts a new page', async () => {
    const { out } = await page(['open', 'session.html', '-w', '400'])

    expect(out).not.toContain('overflow')
    expect((await page(['check', '-s', 'default', '--only', 'overflow', '--no-shots'])).out).toBe('ok: no defect at 400px\n')
  })
})

describe('without a session', () => {
  test('a command names the session missing and how to start it', async () => {
    const { code, err } = await page(['snapshot', '-s', 'none'])

    expect(err).toContain('no session none')
    expect(err).toContain('page open <target> -s none first')
    expect(code).toBe(2)
  })

  test('close is fine with nothing to stop', async () => {
    expect(await page(['close', '-s', 'none'])).toEqual({ code: 0, out: 'ok: no session none running\n', err: '' })
  })

  test('a session name that would not make a file name is refused', async () => {
    expect((await page(['open', 'clean.html', '-s', '../x'])).code).toBe(2)
  })

  test('a session holds one viewport', async () => {
    const { code, err } = await page(['open', 'clean.html', '-s', 'two', '-w', '1440,400'])

    expect(err).toContain('-w takes one viewport in a session')
    expect(code).toBe(2)
  })

  test('a socket left by a session that died is replaced', async () => {
    const folder = join(cache, 'kaynooo-page', 'sessions')

    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'stale.sock'), '')

    expect(await page(['open', 'clean.html', '-s', 'stale'])).toEqual({ code: 0, out: `at file://${FIXTURES}clean.html\nok: nothing new\n`, err: '' })
    await page(['close', '-s', 'stale'])
  }, 30_000)
  test('a socket that drops mid-request fails as stopped answering instead of no session', async () => {
    const folder = join(cache, 'kaynooo-page', 'sessions')
    const sock = join(folder, 'dropped.sock')

    mkdirSync(folder, { recursive: true })

    const server = Bun.serve({
      unix: sock,
      fetch: async () => {
        await Bun.sleep(20)
        void server.stop(true)
        await Bun.sleep(20)

        return new Response('ok')
      },
    })

    try {
      const result = await page(['snapshot', '-s', 'dropped'])

      expect(result.code).toBe(2)
      expect(result.err).toContain('stopped answering')
      expect(result.err).not.toContain('no session dropped')
    }
    finally {
      await server.stop(true)
    }
  })
})

describe('sessions over HTTP', () => {
  test('state saves cookies and localStorage and --storage-state reloads them even via a relative path from another folder', async () => {
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Auth</title><style>body{font-family:sans-serif;margin:16px}</style></head><body><main><h1>Auth</h1></main><script>if (document.cookie.includes("sid=ok") && localStorage.getItem("role") === "admin") console.warn("signed in"); document.cookie = "sid=ok; path=/"; localStorage.setItem("role", "admin")</script></body></html>'
    const server = Bun.serve({
      port: 0,
      fetch: req => new URL(req.url).pathname === '/'
        ? new Response(html, { headers: { 'content-type': 'text/html' } })
        : new Response(null, { status: 204 }),
    })
    const stateDir = temp('page-live-state-')
    const stateFile = join(stateDir, 'state.json')

    try {
      const url = `http://127.0.0.1:${server.port}/`

      expect((await page(['open', url, '-s', 'auth'])).code).toBe(0)
      expect((await page(['state', stateFile, '-s', 'auth'])).code).toBe(0)

      const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as { cookies: { name: string, value: string }[], origins: { localStorage: { name: string, value: string }[] }[] }

      expect(saved.cookies.map(({ name, value }) => ({ name, value }))).toEqual([{ name: 'sid', value: 'ok' }])
      expect(saved.origins[0]?.localStorage).toEqual([{ name: 'role', value: 'admin' }])

      // Run open from stateDir with a relative path while the daemon itself was started in FIXTURES.
      const reloaded = await page(['open', url, '-s', 'auth', '--storage-state', 'state.json'], stateDir)

      expect(reloaded.out).toContain('+ console warning: signed in')
      expect(reloaded.code).toBe(1)
    }
    finally {
      await page(['close', '-s', 'auth'])
      await server.stop(true)
    }
  }, 60_000)

  test('opening a second origin with the same -H header starts a new context so the header reaches it', async () => {
    const seen: string[] = []
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>H</title><style>body{font-family:sans-serif;margin:16px}</style></head><body><main><h1>H</h1></main></body></html>'
    const makeServer = (tag: string) => Bun.serve({
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname !== '/')
          return new Response(null, { status: 204 })

        seen.push(`${tag}:${req.headers.get('x-auth') ?? 'none'}`)

        return new Response(html, { headers: { 'content-type': 'text/html' } })
      },
    })
    const a = makeServer('a')
    const b = makeServer('b')

    try {
      expect((await page(['open', `http://127.0.0.1:${a.port}/`, '-s', 'hdr', '-H', 'X-Auth: secret'])).code).toBe(0)
      expect((await page(['open', `http://127.0.0.1:${b.port}/`, '-s', 'hdr', '-H', 'X-Auth: secret'])).code).toBe(0)
      expect(seen).toEqual(['a:secret', 'b:secret'])
    }
    finally {
      await page(['close', '-s', 'hdr'])
      await a.stop(true)
      await b.stop(true)
    }
  }, 60_000)
})

describe('a session left idle', () => {
  test('still stops after a malformed JSON request', async () => {
    const daemon = Bun.spawn([process.execPath, CLI, '__serve', 'badjson', '0.005'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, XDG_CACHE_HOME: cache } })
    const socket = join(cache, 'kaynooo-page', 'sessions', 'badjson.sock')
    const ready = await daemon.stdout.getReader().read()

    expect(new TextDecoder().decode(ready.value)).toBe('ready\n')

    const response = await fetch('http://page/', { unix: socket, method: 'POST', body: 'not-json' })

    expect((await response.json() as { ok: boolean }).ok).toBe(false)
    expect(await daemon.exited).toBe(0)
    expect(existsSync(socket)).toBe(false)
  }, 30_000)

  test('does not stop during a queued request longer than the idle window', async () => {
    // 0.005 minutes = 300ms idle timeout; queued second request takes 500ms so it outlives the idle window if request 1 re-armed the timer.
    const daemon = Bun.spawn([process.execPath, CLI, '__serve', 'overlap', '0.005'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, XDG_CACHE_HOME: cache } })
    const socket = join(cache, 'kaynooo-page', 'sessions', 'overlap.sock')
    const ready = await daemon.stdout.getReader().read()

    expect(new TextDecoder().decode(ready.value)).toBe('ready\n')

    const openRequest = async (delay: number) => fetch('http://page/', {
      unix: socket,
      method: 'POST',
      body: JSON.stringify({
        op: 'open',
        url: `file://${FIXTURES}clean.html`,
        viewport: { width: 1440, height: 900, scale: 1, suffix: '1440', label: '1440px' },
        session: { cookies: [], headers: {}, insecure: false, dark: false, scroll: false, blocks: [], delay, fills: [], clicks: [], hovers: [], focuses: [], steps: [] },
      }),
    })
    const first = openRequest(50)

    await Bun.sleep(10)

    const second = openRequest(500)
    const [r1, r2] = await Promise.all([first, second])

    expect((await r1.json() as { ok: boolean }).ok).toBe(true)
    expect((await r2.json() as { ok: boolean }).ok).toBe(true)

    // The idle timer must start only after the queued request finishes, so a follow-up right after still finds the session running.
    const r3 = await fetch('http://page/', { unix: socket, method: 'POST', body: JSON.stringify({ op: 'snapshot' }) })

    expect((await r3.json() as { ok: boolean }).ok).toBe(true)
    expect(await daemon.exited).toBe(0)
    expect(existsSync(socket)).toBe(false)
  }, 30_000)

  test('stops by itself and takes its socket with it', async () => {
    // The daemon's own entry, idle after 0.005 minutes.
    const daemon = Bun.spawn([process.execPath, CLI, '__serve', 'idle', '0.005'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, XDG_CACHE_HOME: cache } })
    const socket = join(cache, 'kaynooo-page', 'sessions', 'idle.sock')
    const ready = await daemon.stdout.getReader().read()

    expect(new TextDecoder().decode(ready.value)).toBe('ready\n')
    expect(existsSync(socket)).toBe(true)
    expect(await daemon.exited).toBe(0)
    expect(existsSync(socket)).toBe(false)
  }, 30_000)
})
