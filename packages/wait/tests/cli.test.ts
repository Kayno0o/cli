import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'
import { waitforHarness } from './waitfor'

const { waitfor } = waitforHarness()

describe('waitfor usage', () => {
  test('prints its version, help, completions, and handles --plain task', async () => {
    expect((await waitfor(['--version'])).out.trim()).toBe(version)
    expect((await waitfor(['-v'])).out.trim()).toBe(version)

    const help = (await waitfor(['--help'])).out

    expect(help).toContain('wait')
    expect(help).toContain('task')
    expect((await waitfor(['wait', '--help'])).out).toContain('waitfor [<condition> <value>]... [options]')
    expect((await waitfor(['task', '--help'])).out).toContain('waitfor task [options]')

    const complete = await waitfor(['__complete', ''])

    expect(complete.code).toBe(0)
    expect(complete.out).toContain('task\t')

    const plainTask = await waitfor(['--plain', 'task', '--help'])

    expect(plainTask.code).toBe(0)
    expect(plainTask.out).toContain('waitfor task [options]')
  })

  test('refuses what cannot be waited for', async () => {
    expect((await waitfor([])).err).toContain('give --until or --idle with --file, --port, --port-free, --url, --healthy, --pid or --cmd')
    expect((await waitfor(['-u', 'x'])).err).toContain('--file needs one of them')
    expect((await waitfor(['--idle', '1s'])).err).toContain('--file needs one of them')
    expect((await waitfor(['-f', 'a.log', '-p', '80'])).err).toContain('--file needs one of them')
    expect((await waitfor(['-f', 'a.log', '-u', '('])).err).toContain('--until is no valid regular expression')
    expect((await waitfor(['-f', 'a.log', '--idle', 'soon'])).err).toContain('--idle takes a duration')
    expect((await waitfor(['-p', '70000'])).err).toContain('up to 65535')
    expect((await waitfor(['--port-free', '70000'])).err).toContain('up to 65535')
    expect((await waitfor(['--host', '127.0.0.1', '--port-free', '70000'])).err).toContain('up to 65535')
    expect((await waitfor(['-p', '80', '-t', 'soon'])).err).toContain('--timeout takes a duration')
    expect((await waitfor(['--url', 'nope'])).code).toBe(2)
  })

  test('exits 2 on a usage error', async () => {
    const results = await Promise.all([[], ['--host', 'db', '--url', 'http://x'], ['-p', '80', 'extra'], ['-p', 'eighty'], ['--pid', '-1']].map(async args => waitfor(args)))

    expect(results.map(({ code }) => code)).toEqual([2, 2, 2, 2, 2])
    expect(results[1]?.err).toContain('--host goes with --port')
    expect(results[2]?.err).toContain('unexpected argument extra')
  })

  test('takes each condition as a word and its value, and refuses a word without one', async () => {
    const results = await Promise.all([['port'], ['pid', '1', 'pid', '2'], ['port', 'eighty']].map(async args => waitfor(args)))

    expect(results.map(({ code }) => code)).toEqual([2, 2, 2])
    expect(results[0]?.err).toContain('port needs a value')
    expect(results[1]?.err).toContain('pid is given twice')
    expect(results[2]?.err).toContain('eighty')
  })
})
