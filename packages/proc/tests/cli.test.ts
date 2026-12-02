import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'

const COMMANDS = ['pid', 'ports', 'cleanup', 'ls', 'tree', 'top', 'kill'] as const

function listen() {
  return Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } })
}

function run(command: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, new URL('../src/proc-cli.ts', import.meta.url).pathname, command, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

test('proc prints its version', () => {
  expect(run('--version', []).out.trim()).toBe(version)
})

describe.each(COMMANDS)('proc %s', (command) => {
  test('prints its usage', () => {
    expect(run(command, ['--help']).out).toContain(`proc ${command}`)
  })
})

describe('pid', () => {
  test('describes the process it runs against, with the environment only on request', () => {
    const plain = run('pid', [String(process.pid)])

    expect(plain.code).toBe(0)
    expect(plain.out).toContain(`pid ${process.pid}`)
    expect(plain.out).not.toContain('PATH=')

    const json = JSON.parse(run('pid', [String(process.pid), '--json']).out) as { pid: number, user: { uid: number }, parents: unknown[], env: unknown }

    expect(json.pid).toBe(process.pid)
    expect(json.user.uid).toBe(process.getuid?.() ?? -1)
    expect(json.parents.length).toBeGreaterThan(0)
    expect(json.env).toBeUndefined()
  })

  test('masks secrets in the environment it shows', async () => {
    const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(30000)'], { stdout: 'ignore', env: { ...process.env, PROC_TEST_PASSWORD: 'correct-horse-battery', PROC_TEST_URL: 'postgres://u:s3cretpass@db/app', PROC_TEST_PLAIN: 'visible' } })

    try {
      // The child is up once its environment shows in /proc.
      await Bun.sleep(300)

      const result = run('pid', [String(child.pid), '--env', '--json'])
      const env = (JSON.parse(result.out) as { env: { name: string, value: string }[] }).env

      // Only the environment is checked: a parent's command line may quote anything.
      expect(JSON.stringify(env)).not.toContain('correct-horse')
      expect(JSON.stringify(env)).not.toContain('s3cretpass')
      expect(env.find(entry => entry.name === 'PROC_TEST_PLAIN')?.value).toBe('visible')
      expect(env.find(entry => entry.name === 'PROC_TEST_PASSWORD')?.value).toBe('***')
    }
    finally {
      child.kill()
    }
  })

  test('exits 1 on a pid that does not exist and 2 on a non-number', () => {
    const missing = run('pid', ['999999999'])

    expect(missing.code).toBe(1)
    expect(missing.err).toContain('no process with pid 999999999')
    expect(run('pid', ['abc']).code).toBe(2)
    expect(run('pid', []).code).toBe(2)
  })
})

describe('ports', () => {
  test('lists a listener the test opens, and filters to it', () => {
    const server = listen()

    try {
      const rows = JSON.parse(run('ports', ['--json']).out) as { port: number, pid: number | undefined }[]

      expect(rows.find(row => row.port === server.port)?.pid).toBe(process.pid)

      const one = run('ports', [String(server.port)])

      expect(one.code).toBe(0)
      expect(one.out).toContain(String(process.pid))
      expect(one.out.trim().split('\n')).toHaveLength(2)
    }
    finally {
      server.stop(true)
    }
  })

  test('exits 1 when nothing listens on the port, emitting structured JSON with --json', () => {
    const server = listen()
    const { port } = server

    server.stop(true)

    const result = run('ports', [String(port)])

    expect(result.code).toBe(1)
    expect(result.err).toContain(`nothing listens on port ${port}`)

    const json = run('ports', [String(port), '--json'])

    expect(json.code).toBe(1)
    expect(json.err).toBe('')
    expect(JSON.parse(json.out)).toEqual([])

    const killJson = run('ports', [String(port), '--kill', '--yes', '--json'])

    expect(killJson.code).toBe(1)
    expect(killJson.err).toBe('')
    expect(JSON.parse(killJson.out)).toEqual({ port, terminated: [], killed: [], survived: [], containers: { stopped: [], failed: [] }, refused: [] })
  })

  test('rejects a port that is not a plain decimal number', () => {
    for (const given of ['0x50', '1e3', ' 80', '+80', '0', '65536'])
      expect(run('ports', [given]).code).toBe(2)
  })

  test('refuses to kill ourselves or without a port, emitting JSON with --json', () => {
    const server = listen()

    try {
      const own = run('ports', [String(server.port), '--kill', '--yes'])

      expect(own.code).toBe(1)
      expect(own.err).toContain('ancestors')

      const ownJson = run('ports', [String(server.port), '--kill', '--yes', '--json'])

      expect(ownJson.code).toBe(1)
      expect(ownJson.err).toBe('')

      const parsed = JSON.parse(ownJson.out) as { port: number, terminated: number[], refused: string[] }

      expect(parsed.port).toBe(server.port)
      expect(parsed.terminated).toEqual([])
      expect(parsed.refused.some(reason => reason.includes('ancestors'))).toBe(true)

      expect(run('ports', ['--kill']).code).toBe(2)
      expect(run('ports', ['70000']).code).toBe(2)
    }
    finally {
      server.stop(true)
    }
  })

  test('--kill --json stops a listener and emits structured JSON, requiring --yes off a terminal', async () => {
    const child = Bun.spawn([
      process.execPath,
      '-e',
      'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } }); console.log(s.port); await Bun.sleep(30000)',
    ], { stdout: 'pipe', stderr: 'ignore' })

    try {
      const reader = child.stdout.getReader()
      const decoder = new TextDecoder()
      let line = ''

      while (!line.includes('\n')) {
        const chunk = await reader.read()

        if (chunk.done)
          break

        line += decoder.decode(chunk.value, { stream: true })
      }

      reader.releaseLock()

      const port = Number(line.trim())

      expect(port).toBeGreaterThan(0)

      const noYes = run('ports', [String(port), '--kill', '--json'])

      expect(noYes.code).toBe(2)
      expect((JSON.parse(noYes.err) as { error: string }).error).toContain('--yes')

      const stopped = run('ports', [String(port), '--kill', '--yes', '--json'])

      expect(stopped.code).toBe(0)
      expect(stopped.err).toBe('')
      expect(JSON.parse(stopped.out)).toEqual({
        port,
        terminated: [child.pid],
        killed: [],
        survived: [],
        containers: { stopped: [], failed: [] },
        refused: [],
      })
    }
    finally {
      child.kill('SIGKILL')
    }
  })
})

describe('cleanup', () => {
  test('--json has the groups shape and supports --origin and --tool filters', () => {
    const result = run('cleanup', ['--json'])
    const data = JSON.parse(result.out) as { groups: { origin: string, count: number, rss: number, oldestSeconds: number, pids: number[] }[], skipped: number }

    expect(result.code).toBe(0)
    expect(Array.isArray(data.groups)).toBe(true)
    expect(typeof data.skipped).toBe('number')

    for (const group of data.groups) {
      expect(group.count).toBe(group.pids.length)
      expect(group.pids).not.toContain(process.pid)
    }

    const filtered = JSON.parse(run('cleanup', ['--origin', 'nonexistent-origin-xyz', '--json']).out) as { groups: unknown[] }

    expect(filtered.groups).toEqual([])
  })

  test('--kill exits 0 when nothing matches, and refuses without --yes off a terminal when processes match', async () => {
    const empty = run('cleanup', ['--origin', 'nonexistent-origin-xyz', '--kill', '--json'])

    expect(empty.code).toBe(0)
    expect(JSON.parse(empty.out)).toMatchObject({ groups: [], terminated: [], stopped: [], killed: [], survived: [] })

    const tag = `proc-cleanup-noyes-${process.pid}-${Date.now()}`
    const child = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.sleep(30000)', '--', `--user-data-dir=${tag}`], { stdout: 'pipe', stderr: 'ignore' })

    try {
      const reader = child.stdout.getReader()

      await reader.read()
      reader.releaseLock()

      const plain = run('cleanup', ['--origin', tag, '--min-mem', '1', '--kill'])

      expect(plain.code).toBe(2)
      expect(plain.err).toContain('--yes')

      const json = run('cleanup', ['--origin', tag, '--min-mem', '1', '--kill', '--json'])

      expect(json.code).toBe(2)
      expect((JSON.parse(json.err) as { error: string }).error).toContain('--yes')
      expect(() => process.kill(child.pid, 0)).not.toThrow()
    }
    finally {
      child.kill('SIGKILL')
    }
  })

  test('--kill --yes stops with SIGTERM and only escalates to SIGKILL with --force', async () => {
    const tag = `proc-cleanup-stubborn-${process.pid}-${Date.now()}`
    const child = Bun.spawn([
      process.execPath,
      '-e',
      'process.on("SIGTERM", () => {}); console.log("ready"); await Bun.sleep(30000)',
      '--',
      `--user-data-dir=${tag}`,
    ], { stdout: 'pipe', stderr: 'ignore' })

    try {
      const reader = child.stdout.getReader()

      await reader.read()
      reader.releaseLock()

      const polite = run('cleanup', ['--origin', tag, '--min-mem', '1', '--kill', '--yes', '--grace', '200ms', '--json'])

      expect(polite.code).toBe(1)
      expect(polite.err).toBe('')
      expect(JSON.parse(polite.out)).toMatchObject({ terminated: [], stopped: [], killed: [], survived: [child.pid] })
      expect(() => process.kill(child.pid, 0)).not.toThrow()

      const forced = run('cleanup', ['--origin', tag, '--min-mem', '1', '--kill', '--yes', '--force', '--grace', '200ms', '--json'])

      expect(forced.code).toBe(0)
      expect(forced.err).toBe('')
      expect(JSON.parse(forced.out)).toMatchObject({ terminated: [], stopped: [child.pid], killed: [child.pid], survived: [] })
    }
    finally {
      child.kill('SIGKILL')
    }
  })

  test('--kill --yes stops a normal process with SIGTERM', async () => {
    const tag = `proc-cleanup-term-${process.pid}-${Date.now()}`
    const child = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.sleep(30000)', '--', `--user-data-dir=${tag}`], { stdout: 'pipe', stderr: 'ignore' })

    try {
      const reader = child.stdout.getReader()

      await reader.read()
      reader.releaseLock()

      const stopped = run('cleanup', ['--origin', tag, '--min-mem', '1', '--kill', '--yes', '--json'])

      expect(stopped.code).toBe(0)
      expect(stopped.err).toBe('')
      expect(JSON.parse(stopped.out)).toMatchObject({ terminated: [child.pid], stopped: [child.pid], killed: [], survived: [] })
    }
    finally {
      child.kill('SIGKILL')
    }
  })

  test('refuses a bad size', () => {
    expect(run('cleanup', ['--min-mem', 'lots']).code).toBe(2)
  })
})

describe('ls, tree, top, and kill', () => {
  test('ls/find, tree, top, and kill operate on live processes safely', async () => {
    const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })

    try {
      await Bun.sleep(100)

      const found = JSON.parse(run('ls', ['sleep', '--json']).out) as { pid: number }[]

      expect(found.some(p => p.pid === child.pid)).toBe(true)

      const pidInfo = JSON.parse(run('pid', [String(process.pid), '--json']).out) as { children: { pid: number }[] }

      expect(pidInfo.children.some(c => c.pid === child.pid)).toBe(true)

      const tree = JSON.parse(run('tree', [String(process.pid), '--json']).out) as { pid: number, children: { pid: number }[] }[]

      expect(tree[0]?.pid).toBe(process.pid)
      expect(tree[0]?.children.some(c => c.pid === child.pid)).toBe(true)

      const top = JSON.parse(run('top', ['-n', '5', '--json']).out) as { pid: number }[]

      expect(top.length).toBeGreaterThan(0)
      expect(top.length).toBeLessThanOrEqual(5)

      const killed = run('kill', [String(child.pid), '--yes', '--json'])

      expect(killed.code).toBe(0)
      expect((JSON.parse(killed.out) as { terminated: number[] }).terminated).toContain(child.pid)
    }
    finally {
      child.kill()
    }
  })
})
