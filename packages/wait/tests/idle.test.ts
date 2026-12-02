import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { IdleWatch } from '../src/conditions'
import { waitforHarness } from './waitfor'

const { dir, log, waitfor } = waitforHarness()

describe('waitfor --file --idle', () => {
  test('waits for a file to appear, finish receiving chunks and stay idle for the duration', async () => {
    const path = join(dir(), 'out.bin')
    const started = Date.now()
    const result = await waitfor(['--file', path, '--idle', '500ms', '-t', '5s'], async () => {
      await Bun.sleep(150)
      writeFileSync(path, new Uint8Array([0x00, 0xFF, 0x01]))
      await Bun.sleep(200)
      appendFileSync(path, new Uint8Array([0x02, 0xFE, 0x03]))
      await Bun.sleep(200)
      appendFileSync(path, new Uint8Array([0x04, 0xFD, 0x05]))
    })

    const elapsed = Date.now() - started

    expect(result.code).toBe(0)
    expect(result.out).toMatch(new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} idle for 0\\.5s after \\d+\\.\\ds\\n$`))
    expect(elapsed).toBeGreaterThanOrEqual(950)
  })

  test('supports --json and puts progress on stderr', async () => {
    const path = log('done\n')
    const result = await waitfor(['-f', path, '--idle', '300ms', '--json', '-t', '5s'])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({ met: true, ms: expect.any(Number), line: null, conditions: [{ name: `${path} --idle`, ms: expect.any(Number) }] })
    expect(result.err).toContain(`${path} idle for 0.3s after`)
  })

  test('combines --idle with --fail, failing early on a matching line and succeeding without one', async () => {
    const failing = await waitfor(['-f', log('ok\nFATAL: boom\n'), '--idle', '400ms', '--fail', 'FATAL', '-t', '5s'])

    expect(failing.code).toBe(1)
    expect(failing.err).toContain('matched --fail')

    const clean = await waitfor(['-f', log('all good\n'), '--idle', '300ms', '--fail', 'FATAL', '-t', '5s'])

    expect(clean.code).toBe(0)
    expect(clean.out).toContain('idle for 0.3s after')
  })

  test('works with --any and --while-pid', async () => {
    const path = log('steady\n')
    const anyResult = await waitfor(['--any', '-f', path, '--idle', '300ms', '--cmd', 'false', '-t', '5s'])

    expect(anyResult.code).toBe(0)
    expect(anyResult.out).toContain(`${path} idle for 0.3s after`)

    const gone = Bun.spawn(['true'])

    await gone.exited

    const aborted = await waitfor(['-f', path, '--idle', '5s', '--while-pid', String(gone.pid), '-t', '10s'])

    expect(aborted.code).toBe(1)
    expect(aborted.err).toContain(`--while-pid ${gone.pid} exited`)
  })

  test('times out with 124 when the file never appears or keeps changing', async () => {
    const missingPath = join(dir(), 'never.bin')
    const missing = await waitfor(['-f', missingPath, '--idle', '300ms', '-t', '500ms'])

    expect(missing.code).toBe(124)
    expect(missing.err).toContain(`${missingPath} does not exist`)

    const busyPath = log('start\n')
    const ticker = setInterval(appendFileSync, 100, busyPath, 'tick\n')
    const changing = await waitfor(['-f', busyPath, '--idle', '500ms', '-t', '700ms'])

    clearInterval(ticker)
    expect(changing.code).toBe(124)
    expect(changing.err).toContain(`${busyPath} has not been idle for 0.5s`)
  })

  test('exits 2 when --file is a directory', async () => {
    const result = await waitfor(['-f', dir(), '--idle', '300ms', '-t', '2s'])

    expect(result.code).toBe(2)
    expect(result.err).toContain('--file')
  })

  test('IdleWatch resets when the file changes or disappears', () => {
    const path = join(dir(), 'watch.bin')
    const watch = new IdleWatch(path, 500)

    expect(watch.poll(1000)).toBe(false)
    expect(watch.exists).toBe(false)

    writeFileSync(path, 'a')
    expect(watch.poll(1100)).toBe(false)
    expect(watch.exists).toBe(true)
    expect(watch.stableFor).toBe(0)

    expect(watch.poll(1400)).toBe(false)
    expect(watch.stableFor).toBe(300)

    appendFileSync(path, 'b')
    expect(watch.poll(1500)).toBe(false)
    expect(watch.stableFor).toBe(0)

    unlinkSync(path)
    expect(watch.poll(1600)).toBe(false)
    expect(watch.exists).toBe(false)

    writeFileSync(path, 'final')
    expect(watch.poll(2000)).toBe(false)
    expect(watch.poll(2499)).toBe(false)
    expect(watch.done).toBe(false)
    expect(watch.poll(2500)).toBe(true)
    expect(watch.done).toBe(true)
    expect(watch.poll(3000)).toBe(false)
  })
})
