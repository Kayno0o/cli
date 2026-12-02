import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { parseFileSpan, UsageError } from '../src'
import { tempDirs } from '../src/test'

const temp = tempDirs()

describe('parseFileSpan', () => {
  test('parses plain paths, single lines, closed ranges and open-ended ranges', () => {
    expect(parseFileSpan('src/cli.ts')).toEqual({ raw: 'src/cli.ts', path: 'src/cli.ts' })
    expect(parseFileSpan('-')).toEqual({ raw: '-', path: '-' })
    expect(parseFileSpan('src/cli.ts:10')).toEqual({ raw: 'src/cli.ts:10', path: 'src/cli.ts', start: 10, end: 10 })
    expect(parseFileSpan('src/cli.ts:10-40')).toEqual({ raw: 'src/cli.ts:10-40', path: 'src/cli.ts', start: 10, end: 40 })
    expect(parseFileSpan('src/cli.ts:10-')).toEqual({ raw: 'src/cli.ts:10-', path: 'src/cli.ts', start: 10 })
    expect(parseFileSpan('dir:1/file.ts:5-12')).toEqual({ raw: 'dir:1/file.ts:5-12', path: 'dir:1/file.ts', start: 5, end: 12 })
    expect(parseFileSpan('file:abc')).toEqual({ raw: 'file:abc', path: 'file:abc' })
  })

  test('keeps an existing file whose name contains a colon intact', () => {
    const dir = temp('kit-span-')
    const literal = join(dir, 'log:10-20')

    writeFileSync(literal, 'hello\n')
    expect(parseFileSpan(literal)).toEqual({ raw: literal, path: literal })
  })

  test('rejects invalid line numbers and reversed ranges', () => {
    expect(() => parseFileSpan('src/cli.ts:0')).toThrow(UsageError)
    expect(() => parseFileSpan('src/cli.ts:0-5')).toThrow(UsageError)
    expect(() => parseFileSpan('src/cli.ts:40-10')).toThrow(UsageError)
    expect(() => parseFileSpan('src/cli.ts:10-0')).toThrow(UsageError)
  })
})
