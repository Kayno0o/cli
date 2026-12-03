import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

async function req(args: string[], env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', CLI, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1', ...env },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { code, out, err }
}

// A second origin (another port) that echoes which headers reach it after a redirect.
const other = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const url = new URL(request.url)

    if (url.pathname === '/sse-headers') {
      const frame = `data: key:${request.headers.get('x-api-key') ?? 'none'} custom:${request.headers.get('x-custom') ?? 'none'}\n\n`

      return new Response(frame, { headers: { 'content-type': 'text/event-stream' } })
    }

    return Response.json({
      apiKey: request.headers.get('x-api-key'),
      custom: request.headers.get('x-custom'),
      authorization: request.headers.get('authorization'),
    })
  },
})

const otherBase = `http://127.0.0.1:${other.port}`

// A raw socket server: one SSE event in a chunked response, then the connection is cut without the closing chunk.
const broken = Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    data(socket) {
      socket.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\nd\r\ndata: first\n\n\r\n')
      setTimeout(() => socket.terminate(), 40)
    },
  },
})

const server = Bun.serve<{ auth: string | null, closeAfterOne: boolean }>({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request, srv) {
    const url = new URL(request.url)

    if (url.pathname === '/ws')
      return srv.upgrade(request, { data: { auth: request.headers.get('authorization'), closeAfterOne: false } }) ? undefined : new Response('upgrade failed', { status: 400 })

    if (url.pathname === '/ws-close')
      return srv.upgrade(request, { data: { auth: null, closeAfterOne: true } }) ? undefined : new Response('upgrade failed', { status: 400 })

    if (url.pathname === '/echo') {
      const bodyText = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text()
      let parsedBody: unknown = null

      if (bodyText !== '') {
        try {
          parsedBody = JSON.parse(bodyText) as unknown
        }
        catch {
          parsedBody = bodyText
        }
      }

      return Response.json({
        method: request.method,
        query: Object.fromEntries(url.searchParams.entries()),
        contentType: request.headers.get('content-type'),
        authorization: request.headers.get('authorization'),
        apiKey: request.headers.get('x-api-key'),
        custom: request.headers.get('x-custom'),
        body: parsedBody,
      }, {
        headers: {
          'set-cookie': 'sid=super-secret-cookie; HttpOnly',
          'x-custom-resp': 'visible-with-headers',
        },
      })
    }

    if (url.pathname === '/users') {
      return Response.json({
        data: {
          total: 50,
          token: 'leaked-response-token',
          items: Array.from({ length: 50 }, (_, index) => ({
            id: index + 1,
            name: `User ${index + 1}`,
            ...(index === 0 ? { admin: true } : {}),
          })),
        },
      })
    }

    if (url.pathname === '/redirect')
      return new Response(null, { status: 302, headers: { location: '/redirected' } })

    if (url.pathname === '/cross-origin')
      return new Response(null, { status: 302, headers: { location: `${otherBase}/landing` } })

    if (url.pathname === '/temporary-cross-origin')
      return new Response(null, { status: 307, headers: { location: `${otherBase}/landing` } })

    if (url.pathname === '/sse-cross-origin')
      return new Response(null, { status: 302, headers: { location: `${otherBase}/sse-headers` } })

    if (url.pathname === '/same-origin')
      return new Response(null, { status: 302, headers: { location: '/echo' } })

    // The body is read first so the client's POST is never cut off by an early answer.
    if (url.pathname === '/see-other') {
      await request.text()

      return new Response(null, { status: 303, headers: { location: '/echo' } })
    }

    if (url.pathname === '/temporary') {
      await request.text()

      return new Response(null, { status: 307, headers: { location: '/echo' } })
    }

    if (url.pathname === '/loop')
      return new Response(null, { status: 302, headers: { location: '/loop' } })

    if (url.pathname === '/secret-arrays')
      return Response.json({ passwords: ['hunter2hunter2'], secrets: { nested: { deep: 'leaky-value' } }, note: 'fine' })

    if (url.pathname === '/token-a')
      return Response.json({ token: 'first-token-value', name: 'same' })

    if (url.pathname === '/token-b')
      return Response.json({ token: 'other-token-value', name: 'same' })

    if (url.pathname === '/text-token-a')
      return new Response('key ghp_aaaaaaaaaaaaaaaaaaaa1\nsame\n', { headers: { 'content-type': 'text/plain' } })

    if (url.pathname === '/text-token-b')
      return new Response('key ghp_bbbbbbbbbbbbbbbbbbbb2\nsame\n', { headers: { 'content-type': 'text/plain' } })

    if (url.pathname === '/status/500')
      return new Response('boom', { status: 500 })

    if (url.pathname === '/redirected')
      return Response.json({ landed: true })

    if (url.pathname === '/status/201')
      return Response.json({ created: true }, { status: 201 })

    if (url.pathname === '/status/404')
      return Response.json({ error: 'not found' }, { status: 404 })

    if (url.pathname === '/diff-a')
      return Response.json({ b: 2, a: 1, nested: { status: 'ok', count: 1 } })

    if (url.pathname === '/diff-a-reordered')
      return Response.json({ a: 1, nested: { count: 1, status: 'ok' }, b: 2 })

    if (url.pathname === '/diff-b')
      return Response.json({ a: 1, nested: { status: 'degraded', count: 1 }, c: 3 })

    if (url.pathname === '/text-a')
      return new Response('line 1\nline 2\n', { headers: { 'content-type': 'text/plain' } })

    if (url.pathname === '/text-b')
      return new Response('line 1\nline TWO\n', { headers: { 'content-type': 'text/plain' } })

    if (url.pathname === '/slow') {
      await Bun.sleep(1500)

      return Response.json({ late: true })
    }

    if (url.pathname === '/sse') {
      const authHeader = request.headers.get('authorization') ?? 'none'
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder()
          const frames = [
            `id: 1\nevent: tick\ndata: hello ${authHeader}\n\n`,
            'id: 2\nevent: tick\ndata: progress 50\n\n',
            'id: 3\nevent: done\ndata: finished\n\n',
            'id: 4\nevent: tick\ndata: trailing\n\n',
          ]

          for (const frame of frames) {
            controller.enqueue(encoder.encode(frame))
            await Bun.sleep(20)
          }

          controller.close()
        },
      })

      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }

    if (url.pathname === '/sse-crlf') {
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder()

          for (const chunk of ['data: a\r', '\ndata: b\r\n\r', '\ndata: c\r\n\r\n']) {
            controller.enqueue(encoder.encode(chunk))
            await Bun.sleep(40)
          }

          controller.close()
        },
      })

      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }

    if (url.pathname === '/sse-hang') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: first\n\n'))
        },
      })

      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }

    return new Response('plain hello', { headers: { 'content-type': 'text/plain' } })
  },
  websocket: {
    open(ws) {
      if (ws.data.auth !== null)
        ws.send(`auth:${ws.data.auth}`)

      if (ws.data.closeAfterOne) {
        ws.send('only-one')
        ws.close()
      }
    },
    message(ws, message) {
      const text = String(message)

      if (text === 'hang')
        return

      ws.send(`echo:${text}`)
    },
  },
})

const base = `http://127.0.0.1:${server.port}`
const wsBase = `ws://127.0.0.1:${server.port}`

afterAll(async () => {
  await server.stop(true)
  await other.stop(true)
  broken.stop(true)
})

describe('req HTTP requests', () => {
  test('GET default, method shorthands, JSON POST auto Content-Type, @file and query params', async () => {
    const getRes = await req([`${base}/echo`, '-q', 'page=2', '-q', 'tag=cli', '-H', 'X-Custom: ok', '--json'])

    expect(getRes.code).toBe(0)

    const getJson = JSON.parse(getRes.out) as { method: string, status: number, ok: boolean, headers: Record<string, string>, body: { method: string, query: Record<string, string>, custom: string } }

    expect(getJson.method).toBe('GET')
    expect(getJson.status).toBe(200)
    expect(getJson.ok).toBe(true)
    expect(getJson.body.query).toEqual({ page: '2', tag: 'cli' })
    expect(getJson.body.custom).toBe('ok')
    expect(getJson.headers['set-cookie']).toBe('***')
    expect(getJson.headers['x-custom-resp']).toBeUndefined()

    const allHeadersRes = await req([`${base}/echo`, '--headers', '--json'])
    const allHeadersJson = JSON.parse(allHeadersRes.out) as { headers: Record<string, string> }

    expect(allHeadersJson.headers['x-custom-resp']).toBe('visible-with-headers')

    const postRes = await req(['post', `${base}/echo`, '-d', '{"name":"demo"}', '--json'])

    expect(postRes.code).toBe(0)

    const postJson = JSON.parse(postRes.out) as { method: string, body: { method: string, contentType: string, body: { name: string } } }

    expect(postJson.method).toBe('POST')
    expect(postJson.body.contentType).toBe('application/json')
    expect(postJson.body.body).toEqual({ name: 'demo' })

    const dir = temp('req-data-')
    const payloadPath = join(dir, 'payload.json')

    writeFileSync(payloadPath, '{"fromFile":true}')

    const putRes = await req(['put', `${base}/echo`, '-d', `@${payloadPath}`, '--json'])
    const putJson = JSON.parse(putRes.out) as { method: string, body: { body: { fromFile: boolean } } }

    expect(putRes.code).toBe(0)
    expect(putJson.method).toBe('PUT')
    expect(putJson.body.body).toEqual({ fromFile: true })

    const sendMethodRes = await req(['send', 'PATCH', `${base}/echo`, '-d', '{"patched":1}', '--json'])
    const sendMethodJson = JSON.parse(sendMethodRes.out) as { method: string, body: { method: string } }

    expect(sendMethodRes.code).toBe(0)
    expect(sendMethodJson.method).toBe('PATCH')
    expect(sendMethodJson.body.method).toBe('PATCH')

    const headRes = await req(['head', `${base}/echo`, '--json'])

    expect(headRes.code).toBe(0)
    expect((JSON.parse(headRes.out) as { method: string, bytes: number }).method).toBe('HEAD')
  })

  test('follows redirects by default and stops with --no-follow', async () => {
    const followed = await req([`${base}/redirect`, '--json'])

    expect(followed.code).toBe(0)
    expect((JSON.parse(followed.out) as { status: number, body: { landed: boolean } }).status).toBe(200)

    const manual = await req([`${base}/redirect`, '--no-follow', '--json'])

    expect(manual.code).toBe(0)
    expect((JSON.parse(manual.out) as { status: number, headers: Record<string, string> }).status).toBe(302)
    expect((JSON.parse(manual.out) as { headers: Record<string, string> }).headers.location).toBe('/redirected')
  })

  test('reads secrets from --env-file and env without leaking them; --raw disables body masking', async () => {
    const dir = temp('req-env-')
    const envPath = join(dir, '.env.test')

    writeFileSync(envPath, 'API_TOKEN=top-secret-bearer-val\nSERVICE_KEY=my-secret-api-key\nBASIC_U=admin\nBASIC_P=hunter2secret\n')

    const masked = await req([
      `${base}/echo`,
      '--env-file',
      envPath,
      '--bearer-env',
      'API_TOKEN',
      '--header-env',
      'X-Api-Key:SERVICE_KEY',
      '--json',
    ])

    expect(masked.code).toBe(0)
    expect(masked.out).not.toContain('top-secret-bearer-val')
    expect(masked.out).not.toContain('my-secret-api-key')
    expect(masked.out).not.toContain('super-secret-cookie')

    const maskedJson = JSON.parse(masked.out) as { body: { authorization: string, apiKey: string } }

    expect(maskedJson.body.authorization).toBe('***')
    expect(maskedJson.body.apiKey).toBe('***')

    const rawRes = await req([
      `${base}/echo`,
      '--env-file',
      envPath,
      '--bearer-env',
      'API_TOKEN',
      '--header-env',
      'X-Api-Key:SERVICE_KEY',
      '--raw',
      '--json',
    ])

    expect(rawRes.code).toBe(0)

    const rawJson = JSON.parse(rawRes.out) as { headers: Record<string, string>, body: { authorization: string, apiKey: string } }

    expect(rawJson.body.authorization).toBe('Bearer top-secret-bearer-val')
    expect(rawJson.body.apiKey).toBe('my-secret-api-key')
    expect(rawJson.headers['set-cookie']).toBe('***')

    const basicRes = await req([
      `${base}/echo`,
      '--env-file',
      envPath,
      '--basic-env',
      'BASIC_U:BASIC_P',
      '--raw',
      '--json',
    ])

    expect(basicRes.code).toBe(0)

    const expectedBasic = `Basic ${Buffer.from('admin:hunter2secret').toString('base64')}`

    expect((JSON.parse(basicRes.out) as { body: { authorization: string } }).body.authorization).toBe(expectedBasic)
  })

  test('--pick, --shape and --expect work in text and JSON modes', async () => {
    const picked = await req([`${base}/users`, '--pick', 'data.items[0].name', '--json'])

    expect(picked.code).toBe(0)
    expect((JSON.parse(picked.out) as { picked: string }).picked).toBe('User 1')

    const pickedMissing = await req([`${base}/users`, '--pick', 'data.items[999].name'])

    expect(pickedMissing.code).toBe(1)

    const shaped = await req([`${base}/users`, '--shape'])

    expect(shaped.code).toBe(0)
    expect(shaped.out).toContain('items: array[50] of {')
    expect(shaped.out).toContain('token: string ("***")')
    expect(shaped.out).not.toContain('leaked-response-token')
    expect(shaped.out).not.toContain('User 25')

    const expectOk = await req([`${base}/status/201`, '--expect', '2xx'])

    expect(expectOk.code).toBe(0)

    const expectFail = await req([`${base}/status/404`, '--expect', '200'])

    expect(expectFail.code).toBe(1)
    expect(expectFail.err).toContain('expected status 200, got 404')
  })

  test('times out with exit code 124', async () => {
    const res = await req([`${base}/slow`, '-t', '100ms'])

    expect(res.code).toBe(124)
  })
})

describe('req diff', () => {
  test('returns 0 when JSON matches regardless of key order', async () => {
    const res = await req(['diff', `${base}/diff-a`, `${base}/diff-a-reordered`, '--json'])

    expect(res.code).toBe(0)

    const json = JSON.parse(res.out) as { equal: boolean, changes: unknown[] }

    expect(json.equal).toBe(true)
    expect(json.changes).toEqual([])
  })

  test('returns 1 with exact $.path JSON changes and text diffs', async () => {
    const jsonDiff = await req(['diff', `${base}/diff-a`, `${base}/diff-b`, '--json'])

    expect(jsonDiff.code).toBe(1)

    const parsed = JSON.parse(jsonDiff.out) as { equal: boolean, kind: string, changes: { path: string, kind: string }[] }

    expect(parsed.equal).toBe(false)
    expect(parsed.kind).toBe('json')
    expect(parsed.changes.map(entry => `${entry.kind}:${entry.path}`)).toEqual([
      'remove:$.b',
      'add:$.c',
      'change:$.nested.status',
    ])

    const textDiff = await req(['diff', `${base}/text-a`, `${base}/text-b`])

    expect(textDiff.code).toBe(1)
    expect(textDiff.out).toContain('- line 2')
    expect(textDiff.out).toContain('+ line TWO')
  })
})

describe('req sse', () => {
  test('reads bounded --count and --until with auth masking and never hangs on --timeout', async () => {
    const bounded = await req(['sse', `${base}/sse`, '--count', '2', '--bearer-env', 'SSE_TOK', '--json'], { SSE_TOK: 'my-sse-secret' })

    expect(bounded.code).toBe(0)
    expect(bounded.out).not.toContain('my-sse-secret')

    const boundedJson = JSON.parse(bounded.out) as { count: number, reason: string, events: { event: string, data: string, id?: string }[] }

    expect(boundedJson.count).toBe(2)
    expect(boundedJson.reason).toBe('count')
    expect(boundedJson.events[0]?.event).toBe('tick')
    expect(boundedJson.events[0]?.id).toBe('1')

    const untilRes = await req(['sse', `${base}/sse`, '--until', 'finished', '--json'])

    expect(untilRes.code).toBe(0)

    const untilJson = JSON.parse(untilRes.out) as { count: number, reason: string }

    expect(untilJson.reason).toBe('until')
    expect(untilJson.count).toBe(3)

    const timeoutRes = await req(['sse', `${base}/sse-hang`, '--count', '5', '--timeout', '150ms', '--json'])

    expect(timeoutRes.code).toBe(124)

    const timeoutJson = JSON.parse(timeoutRes.out) as { count: number, reason: string }

    expect(timeoutJson.reason).toBe('timeout')
    expect(timeoutJson.count).toBe(1)
  })
})

describe('req ws', () => {
  test('sends messages, reads bounded --count/--until, masks auth and bounds --timeout', async () => {
    const exchanged = await req(['ws', `${wsBase}/ws`, '--send', 'ping', '--send', 'pong', '--count', '2', '--json'])

    expect(exchanged.code).toBe(0)

    const json = JSON.parse(exchanged.out) as { sent: number, messages: string[], reason: string }

    expect(json.sent).toBe(2)
    expect(json.messages).toEqual(['echo:ping', 'echo:pong'])
    expect(json.reason).toBe('count')

    const authed = await req(['ws', `${wsBase}/ws`, '--bearer-env', 'WS_TOK', '--count', '1', '--json'], { WS_TOK: 'ws-secret-value' })

    expect(authed.code).toBe(0)
    expect(authed.out).not.toContain('ws-secret-value')
    expect((JSON.parse(authed.out) as { messages: string[] }).messages[0]).toContain('***')

    const untilRes = await req(['ws', `${wsBase}/ws`, '--send', 'first', '--send', 'ready-now', '--until', 'ready', '--json'])

    expect(untilRes.code).toBe(0)

    const untilJson = JSON.parse(untilRes.out) as { messages: string[], reason: string }

    expect(untilJson.reason).toBe('until')
    expect(untilJson.messages).toEqual(['echo:first', 'echo:ready-now'])

    const timeoutRes = await req(['ws', `${wsBase}/ws`, '--send', 'hang', '--count', '1', '--timeout', '150ms', '--json'])

    expect(timeoutRes.code).toBe(124)
    expect((JSON.parse(timeoutRes.out) as { reason: string }).reason).toBe('timeout')
  })
})

describe('CLI invariants and exit codes', () => {
  test('top-level help, JSON description, completion and usage errors', async () => {
    const help = await req(['--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('send')
    expect(help.out).toContain('diff')
    expect(help.out).toContain('sse')
    expect(help.out).toContain('ws')

    const described = await req(['--help'], { KIT_HELP: 'json' })

    expect(described.code).toBe(0)

    const meta = JSON.parse(described.out) as { summary: string, replaces?: string, examples: { line: string }[] }

    expect(meta.summary).not.toBe('')
    expect(meta.replaces ?? '').not.toBe('')
    expect(meta.examples.length).toBeGreaterThanOrEqual(2)
    expect(meta.examples.every(({ line }) => line.includes('req'))).toBe(true)

    const complete = await req(['__complete', ''])

    expect(complete.code).toBe(0)
    expect(complete.err).toBe('')

    for (const sub of ['send', 'get', 'post', 'put', 'patch', 'delete', 'head', 'diff', 'sse', 'ws']) {
      const subHelp = await req([sub, '--help'])
      const unknown = await req([sub, '--no-such-flag'])

      expect(subHelp.code).toBe(0)
      expect(subHelp.out).toContain('Exit codes:')
      expect(unknown.code).toBe(2)
    }

    const badUrl = await req(['not-a-url'])

    expect(badUrl.code).toBe(2)

    const badExpect = await req([`${base}/echo`, '--expect', 'bogus'])

    expect(badExpect.code).toBe(2)
  })
})

describe('req never echoes a secret in an error', () => {
  const echoes: [string, string[], string][] = [
    ['a --bearer-env value pasted as a name', ['--bearer-env', 'mypassword is hunter2hunter2', `${base}/echo`], 'hunter2hunter2'],
    ['a URL query value in a URL that does not parse', ['api.example.com/x?token=hunter2hunter2'], 'hunter2hunter2'],
    ['a URL query value behind an unsupported scheme', ['ftp://user:hunter2hunter2@example.com/x?token=hunter2hunter2'], 'hunter2hunter2'],
    ['a -H value without a colon', ['-H', 'Authorization Bearer hunter2hunter2', `${base}/echo`], 'hunter2hunter2'],
    ['a --basic-env pair holding a password', ['--basic-env', 'admin:p@sshunter2', `${base}/echo`], 'p@sshunter2'],
    ['a --header-env value pasted as a variable', ['--header-env', 'X-Api-Key:ghp_hunter2hunter2', `${base}/echo`], 'hunter2hunter2'],
    ['a --header-env pair without a variable', ['--header-env', 'X-Api-Key=hunter2hunter2', `${base}/echo`], 'hunter2hunter2'],
    ['a -q value without an equals sign', ['-q', 'hunter2hunter2', `${base}/echo`], 'hunter2hunter2'],
    ['an unreachable URL with a token query', ['http://127.0.0.1:1/x?token=hunter2hunter2'], 'hunter2hunter2'],
  ]

  for (const [name, args, secret] of echoes) {
    test(name, async () => {
      const res = await req(args)

      expect(res.code).not.toBe(0)
      expect(res.err).not.toContain(secret)
      expect(res.out).not.toContain(secret)
    })
  }

  test('names the flag that was misused', async () => {
    const res = await req(['--bearer-env', 'mypassword is hunter2hunter2', `${base}/echo`])

    expect(res.code).toBe(2)
    expect(res.err).toContain('--bearer-env')
  })

  test('sse and ws mask the URL they fail on', async () => {
    const sse = await req(['sse', 'http://127.0.0.1:1/x?token=hunter2hunter2'])
    const ws = await req(['ws', 'ws://127.0.0.1:1/x?token=hunter2hunter2'])

    expect(sse.code).toBe(1)
    expect(sse.err).not.toContain('hunter2hunter2')
    expect(ws.code).toBe(1)
    expect(ws.err).not.toContain('hunter2hunter2')
  })
})

describe('req redirects', () => {
  const secretEnv = { SECRET_KEY: 'redirect-secret-key', BEARER_TOKEN: 'redirect-bearer-token' }
  const sent = ['--header-env', 'X-Api-Key:SECRET_KEY', '--bearer-env', 'BEARER_TOKEN', '-H', 'X-Custom: user-supplied']

  test('drops secret and user headers when the origin changes', async () => {
    const res = await req([`${base}/cross-origin`, ...sent, '--json'], secretEnv)
    const body = (JSON.parse(res.out) as { body: { apiKey: string | null, custom: string | null, authorization: string | null } }).body

    expect(res.code).toBe(0)
    expect(body).toEqual({ apiKey: null, custom: null, authorization: null })
  })

  test('keeps headers on a same-origin redirect', async () => {
    const res = await req([`${base}/same-origin`, ...sent, '--json'], secretEnv)
    const body = (JSON.parse(res.out) as { body: { apiKey: string, custom: string, authorization: string } }).body

    expect(body).toMatchObject({ apiKey: '***', custom: 'user-supplied', authorization: '***' })
  })

  test('a 303 turns the request into a bodiless GET while a 307 keeps method and body', async () => {
    const seeOther = await req(['post', `${base}/see-other`, '-d', '{"a":1}', '--json'])
    const temporary = await req(['post', `${base}/temporary`, '-d', '{"a":1}', '--json'])

    expect(JSON.parse(seeOther.out)).toMatchObject({ body: { method: 'GET', body: null } })
    expect(JSON.parse(temporary.out)).toMatchObject({ body: { method: 'POST', body: { a: 1 } } })
  })

  test('returns a 307 to another origin unfollowed rather than resend the body there', async () => {
    const res = await req(['post', `${base}/temporary-cross-origin`, '-d', '{"password":"hunter22"}', '--json'])

    expect(JSON.parse(res.out)).toMatchObject({ status: 307, headers: { location: `${otherBase}/landing` } })
    expect(res.err).toContain('another origin')
  })

  test('stops a redirect loop', async () => {
    const res = await req([`${base}/loop`])

    expect(res.code).toBe(1)
    expect(res.err).toContain('too many redirects')
  })

  test('sse drops the secret header on a cross-origin redirect', async () => {
    const res = await req(['sse', `${base}/sse-cross-origin`, ...sent, '--count', '1', '--json'], secretEnv)

    expect((JSON.parse(res.out) as { events: { data: string }[] }).events[0]?.data).toBe('key:none custom:none')
  })
})

describe('req response masking', () => {
  test('--shape masks arrays and objects under secret-named keys', async () => {
    const res = await req([`${base}/secret-arrays`, '--shape'])

    expect(res.code).toBe(0)
    expect(res.out).not.toContain('hunter2hunter2')
    expect(res.out).not.toContain('leaky-value')
    expect(res.out).toContain('"fine"')
  })

  test('--json masks arrays and objects under secret-named keys', async () => {
    const res = await req([`${base}/secret-arrays`, '--json'])

    expect(res.out).not.toContain('hunter2hunter2')
    expect(res.out).not.toContain('leaky-value')
  })
})

describe('req diff of secrets', () => {
  test('reports a changed secret field as changed without printing either value', async () => {
    const json = await req(['diff', `${base}/token-a`, `${base}/token-b`, '--json'])
    const parsed = JSON.parse(json.out) as { equal: boolean, changes: { path: string, kind: string, masked?: boolean }[] }

    expect(json.code).toBe(1)
    expect(parsed.equal).toBe(false)
    expect(parsed.changes).toMatchObject([{ path: '$.token', kind: 'change', masked: true }])
    expect(json.out).not.toContain('first-token-value')
    expect(json.out).not.toContain('other-token-value')

    const text = await req(['diff', `${base}/token-a`, `${base}/token-b`])

    expect(text.code).toBe(1)
    expect(text.out).toContain('$.token')
    expect(text.out).toContain('(masked, differs)')
    expect(text.out).not.toContain('first-token-value')
    expect(text.out).not.toContain('other-token-value')
  })

  test('reports a secret that differs inside a text body as masked', async () => {
    const res = await req(['diff', `${base}/text-token-a`, `${base}/text-token-b`])

    expect(res.code).toBe(1)
    expect(res.out).toContain('(masked, differs)')
    expect(res.out).not.toContain('aaaaaaaaaaaaaaaaaaaa')
    expect(res.out).not.toContain('bbbbbbbbbbbbbbbbbbbb')
  })

  test('still matches when the secret is the same on both sides', async () => {
    const res = await req(['diff', `${base}/token-a`, `${base}/token-a`])

    expect(res.code).toBe(0)
  })
})

describe('req exit codes on failure', () => {
  test('HTTP 4xx and 5xx exit 1 without --expect, the response still printed', async () => {
    const notFound = await req([`${base}/status/404`])
    const broken = await req([`${base}/status/500`, '--json'])

    expect(notFound.code).toBe(1)
    expect(notFound.out).toContain('404')
    expect(notFound.err).toContain('HTTP 404')
    expect(broken.code).toBe(1)
    expect((JSON.parse(broken.out) as { status: number }).status).toBe(500)
  })

  test('--expect decides the exit code of an error status', async () => {
    const res = await req([`${base}/status/404`, '--expect', '404'])

    expect(res.code).toBe(0)
  })

  test('a WebSocket closed before --count exits 1 with the messages it got', async () => {
    const res = await req(['ws', `${wsBase}/ws-close`, '--count', '3', '--json'])

    const text = await req(['ws', `${wsBase}/ws-close`, '--count', '3'])

    expect(res.code).toBe(1)
    expect(JSON.parse(res.out)).toMatchObject({ messages: ['only-one'], reason: 'closed' })
    expect(text.code).toBe(1)
    expect(text.err).toContain('closed before --count 3 was reached')
  })

  test('an SSE stream ending before --count exits 1 with the events it got', async () => {
    const res = await req(['sse', `${base}/sse`, '--count', '10', '--json'])

    const text = await req(['sse', `${base}/sse`, '--count', '10'])

    expect(res.code).toBe(1)
    expect(JSON.parse(res.out)).toMatchObject({ count: 4, reason: 'eof' })
    expect(text.code).toBe(1)
    expect(text.err).toContain('stream ended before --count 10 was reached')
  })
})

describe('req sse parsing', () => {
  test('a \\r\\n split across chunks neither adds an event nor splits one', async () => {
    const res = await req(['sse', `${base}/sse-crlf`, '--count', '2', '--json'])
    const parsed = JSON.parse(res.out) as { events: { data: string }[], reason: string }

    expect(parsed.events.map(event => event.data)).toEqual(['a\nb', 'c'])
    expect(parsed.reason).toBe('count')
  })

  test('a non-2xx status is reported as the status, not as a broken stream', async () => {
    const res = await req(['sse', `${base}/status/404`])

    expect(res.code).toBe(1)
    expect(res.err).toContain('SSE endpoint returned HTTP 404')
  })

  test('a stream that breaks mid-way still prints the events read before it', async () => {
    const res = await req(['sse', `http://127.0.0.1:${broken.port}/`, '--count', '5', '--json'])

    expect(res.code).toBe(1)
    expect(JSON.parse(res.out)).toMatchObject({ events: [{ data: 'first' }], reason: 'error' })
  })
})
