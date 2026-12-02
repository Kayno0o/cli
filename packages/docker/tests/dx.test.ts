import type { Stack } from '../src/stack'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { followMasked, followOrNot, maskedLogs } from '../src/dx'
import { logsOf } from '../src/stack'

const SECRET = 'zq81vkw0pLm'
const original = process.cwd()
const folder = mkdtempSync(join(tmpdir(), 'dx-'))

beforeAll(() => {
  writeFileSync(join(folder, '.env'), `DB_PASSWORD=${SECRET}\n`)
  process.chdir(folder)
})

afterAll(() => {
  process.chdir(original)
  rmSync(folder, { recursive: true, force: true })
})

describe('maskedLogs', () => {
  test('runs the logs through this CLI, which masks them in-process, so ev is not needed', () => {
    expect(maskedLogs(['docker', 'logs'], ['bun', '/x/dc-cli.js'])).toEqual(['bun', '/x/dc-cli.js', '--masked', 'docker', 'logs'])
  })
})

describe('followMasked', () => {
  test('masks the known secrets of the folder in both stdout and stderr', async () => {
    const outWritten: string[] = []
    const errWritten: string[] = []
    const outWrite = process.stdout.write.bind(process.stdout)
    const errWrite = process.stderr.write.bind(process.stderr)

    process.stdout.write = (chunk: string) => {
      outWritten.push(chunk)

      return true
    }

    process.stderr.write = (chunk: string) => {
      errWritten.push(chunk)

      return true
    }

    try {
      expect(await followMasked(['sh', '-c', `echo "login ${SECRET} failed"; echo "stderr ${SECRET} leak" >&2`])).toBe(0)
    }
    finally {
      process.stdout.write = outWrite
      process.stderr.write = errWrite
    }

    expect(outWritten.join('')).toContain('login')
    expect(outWritten.join('')).not.toContain(SECRET)
    expect(errWritten.join('')).toContain('stderr')
    expect(errWritten.join('')).not.toContain(SECRET)
  })
})

describe('logsOf', () => {
  test('masks the known secrets of the folder', async () => {
    const stack: Stack = { dir: '.', run: [], list: { argv: ['sh', '-c', `echo "login ${SECRET} failed"`], cwd: folder, env: {} } }
    const text = await logsOf(stack, 'php')

    expect(text).toContain('login')
    expect(text).not.toContain(SECRET)
  })
})

describe('followOrNot', () => {
  test('follows on a terminal and prints once elsewhere, an explicit flag winning', () => {
    expect(followOrNot(undefined, { isTTY: true })).toBe(true)
    expect(followOrNot(undefined, {})).toBe(false)
    expect(followOrNot(true, {})).toBe(true)
    expect(followOrNot(false, { isTTY: true })).toBe(false)
  })
})
