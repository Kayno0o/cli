import { chmodSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { writeAtomic } from '../src/atomic'
import { tempDirs } from '../src/test'

const temp = tempDirs()

describe('writeAtomic', () => {
  test('keeps the mode of an existing file and makes a new one 0600', async () => {
    const dir = temp()
    const existing = join(dir, 'a.txt')

    writeFileSync(existing, 'old')
    chmodSync(existing, 0o640)
    await writeAtomic(existing, 'new')
    await writeAtomic(join(dir, 'b.txt'), 'fresh')

    expect(readFileSync(existing, 'utf8')).toBe('new')
    expect(statSync(existing).mode & 0o777).toBe(0o640)
    expect(statSync(join(dir, 'b.txt')).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).toSorted()).toEqual(['a.txt', 'b.txt'])
  })

  test('writes through a symlink and leaves the link in place', async () => {
    const dir = temp()
    const real = join(dir, 'real.txt')
    const link = join(dir, 'link.txt')

    writeFileSync(real, 'old')
    symlinkSync(real, link)
    await writeAtomic(link, 'new')

    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(real, 'utf8')).toBe('new')
  })
})
