import { describe, expect, test } from 'bun:test'
import { waitforHarness } from './waitfor'

const { waitfor } = waitforHarness()

const listener = (hostname = '127.0.0.1') => Bun.listen({ hostname, port: 0, socket: { data: socket => void socket.end() } })

function listenOnLoopback6() {
  try {
    return listener('::1')
  }
  catch {
    return undefined
  }
}

describe('waitfor --port-free', () => {
  test('waits until a listening TCP server closes', async () => {
    const server = listener()
    const port = server.port
    const started = Date.now()
    const result = await waitfor(['--port-free', String(port), '-t', '5s'], async () => {
      await Bun.sleep(400)
      server.stop(true)
    })

    expect(result.code).toBe(0)
    expect(result.out).toMatch(new RegExp(`^127\\.0\\.0\\.1:${port} free after \\d+\\.\\ds\\n$`))
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
  })

  test('succeeds at once when the port is already free', async () => {
    const server = listener()
    const port = server.port

    server.stop(true)

    const result = await waitfor(['--port-free', String(port), '-t', '5s'])

    expect(result.code).toBe(0)
    expect(result.out).toStartWith(`127.0.0.1:${port} free after`)
  })

  test('respects --host', async () => {
    const server = listener('127.0.0.2')
    const port = server.port
    const otherHost = await waitfor(['--port-free', String(port), '--host', '127.0.0.1', '-t', '5s'])

    expect(otherHost.code).toBe(0)

    const sameHost = await waitfor(['--port-free', String(port), '--host', '127.0.0.2', '-t', '5s'], async () => {
      await Bun.sleep(350)
      server.stop(true)
    })

    expect(sameHost.code).toBe(0)
    expect(sameHost.out).toStartWith(`127.0.0.2:${port} free after`)
  })

  test('times out with 124 while the port is still listening', async () => {
    const server = listener()
    const result = await waitfor(['--port-free', String(server.port), '-t', '500ms'])

    server.stop(true)
    expect(result.code).toBe(124)
    expect(result.err).toContain(`127.0.0.1:${server.port} is still listening`)
  })

  test('repeats --port-free for all ports, supports --any and --json', async () => {
    const [one, two] = [listener(), listener()]
    const [portOne, portTwo] = [one.port, two.port]
    const all = await waitfor(['--port-free', String(portOne), '--port-free', String(portTwo), '--json', '-t', '5s'], async () => {
      await Bun.sleep(250)
      one.stop(true)
      await Bun.sleep(250)
      two.stop(true)
    })

    expect(all.code).toBe(0)

    const parsed = JSON.parse(all.out) as { met: boolean, ms: number, line: null, conditions: { name: string, ms: number }[] }

    expect(parsed.met).toBe(true)
    expect(parsed.line).toBeNull()
    expect(parsed.conditions.map(item => item.name).toSorted()).toEqual([`port-free:127.0.0.1:${portOne}`, `port-free:127.0.0.1:${portTwo}`].toSorted())

    const [first, second] = [listener(), listener()]
    const anyResult = await waitfor(['--any', '--port-free', String(first.port), '--port-free', String(second.port), '-t', '5s'], async () => {
      await Bun.sleep(300)
      first.stop(true)
    })

    second.stop(true)
    expect(anyResult.code).toBe(0)
    expect(anyResult.out).toContain(`127.0.0.1:${first.port} free after`)
  })

  test('aborts with exit 1 when --while-pid exits before the port is free', async () => {
    const server = listener()
    const gone = Bun.spawn(['true'])

    await gone.exited

    const result = await waitfor(['--port-free', String(server.port), '--while-pid', String(gone.pid), '-t', '10s'])

    server.stop(true)
    expect(result.code).toBe(1)
    expect(result.err).toContain(`--while-pid ${gone.pid} exited`)
  })

  // A host with IPv6 loopback disabled cannot run this.
  test('waits until ::1 stops listening too when --host is omitted', async () => {
    const server = listenOnLoopback6()

    if (server === undefined)
      return

    const port = server.port
    const timedOut = await waitfor(['--port-free', String(port), '-t', '500ms'])

    expect(timedOut.code).toBe(124)
    expect(timedOut.err).toContain(`[::1]:${port} is still listening`)

    const freed = await waitfor(['--port-free', String(port), '-t', '5s'], async () => {
      await Bun.sleep(350)
      server.stop(true)
    })

    expect(freed.code).toBe(0)
    expect(freed.out).toStartWith(`127.0.0.1:${port} free after`)
  })
})
