import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/view.ts', import.meta.url).pathname
const temp = tempDirs()

function view(args: string[], stdin?: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, COLUMNS: '', NO_COLOR: '1', ...env } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('view', () => {
  test('shows a markdown file', () => {
    const dir = temp('view-')

    writeFileSync(join(dir, 'a.md'), '# Title\n\nsome **text**\n')

    expect(view([join(dir, 'a.md')])).toMatchObject({ code: 0, out: '# Title\n\nsome text\n' })
  })

  test('takes the text on stdin and recognises a diff, --markdown forcing the other reading', () => {
    expect(view([], '@@ -1 +1 @@\n-a\n+b\n').out).toBe('@@ -1 +1 @@\n-a\n+b\n')
    expect(view(['--markdown'], '# T\n').out).toBe('# T\n')
    expect(view(['--diff'], '# T\n').out).toBe('# T\n')
  })

  test('describes what it showed as JSON', () => {
    expect(JSON.parse(view(['--json'], '# T\n\nsome **text**\n').out)).toEqual({ kind: 'markdown', language: null, text: '# T\n\nsome text\n' })
    expect(JSON.parse(view(['--json'], '@@ -1 +1 @@\n-a\n+b\n').out)).toMatchObject({ kind: 'diff', language: null })
    expect(JSON.parse(view(['--json', '--lang', 'json'], '{"a":1}\n').out)).toMatchObject({ kind: 'code', language: 'json' })
  })

  test('wraps to --width', () => {
    expect(view(['--width', '20'], 'one two three four five six seven\n').out).toBe('one two three four\nfive six seven\n')
  })

  test('wraps to COLUMNS off a terminal', () => {
    expect(view([], 'one two three four five six seven\n', { COLUMNS: '20' }).out).toBe('one two three four\nfive six seven\n')
  })

  test('drops an OSC 8 hyperlink rather than printing it as text', () => {
    expect(view(['--markdown'], 'see \u001B]8;;https://x.test\u001B\\the link\u001B]8;;\u001B\\ here\n').out).toBe('see the link here\n')
  })

  test('shows .txt and .log files as plain text preserving line breaks, not markdown', () => {
    const dir = temp('view-')

    writeFileSync(join(dir, 'notes.txt'), 'line one\nline two\n**not bold**\n')

    const res = view([join(dir, 'notes.txt')])

    expect(res).toMatchObject({ code: 0, out: 'line one\nline two\n**not bold**\n' })
    expect(JSON.parse(view(['--json', join(dir, 'notes.txt')]).out)).toEqual({ kind: 'text', language: null, text: 'line one\nline two\n**not bold**\n' })
  })

  test('supports multiple files and line ranges', () => {
    const dir = temp('view-')

    writeFileSync(join(dir, 'a.ts'), 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n')
    writeFileSync(join(dir, 'b.txt'), 'hello\nworld\n')

    expect(view([`${join(dir, 'a.ts')}:2-3`, '--lines']).out).toBe('2 │ const b = 2\n3 │ const c = 3\n')
    expect(view([`${join(dir, 'a.ts')}:3-`, '--lines']).out).toBe('3 │ const c = 3\n4 │ const d = 4\n')

    const multi = view([join(dir, 'a.ts'), join(dir, 'b.txt')])

    expect(multi.code).toBe(0)
    expect(multi.out).toContain('a.ts')
    expect(multi.out).toContain('b.txt')
    expect(JSON.parse(view(['--json', join(dir, 'a.ts'), join(dir, 'b.txt')]).out)).toHaveLength(2)
  })

  test('lists --no-lines and --no-pager in help and rejects conflicting mode flags', () => {
    const help = view(['--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('--no-lines')
    expect(help.out).toContain('--no-pager')
    expect(view(['--diff', '--markdown'], 'x')).toMatchObject({ code: 2, err: expect.stringContaining('--diff cannot be used with --markdown') })
    expect(view(['--diff', '--lang', 'ts'], 'x')).toMatchObject({ code: 2, err: expect.stringContaining('--diff cannot be used with --lang') })
    expect(view(['--markdown', '--lang', 'ts'], 'x')).toMatchObject({ code: 2, err: expect.stringContaining('--markdown cannot be used with --lang') })
  })

  test('exits 1 on nothing to show, 2 on a missing file or a usage error', () => {
    expect(view(['/nonexistent.md']).code).toBe(2)
    expect(view([], '  \n').code).toBe(1)
    expect(view(['--diff', '--markdown'], 'x').code).toBe(2)
    expect(view(['a.ts:5-2']).code).toBe(2)
    expect(view(['a', 'b']).code).toBe(2)
  })
})

describe('view code', () => {
  test('shows a source file by its extension, numbered only on request outside a terminal', () => {
    const dir = temp('view-')

    writeFileSync(join(dir, 'a.json'), '{"a": 1}\n')

    expect(view([join(dir, 'a.json')]).out).toBe('{"a": 1}\n')
    expect(view([join(dir, 'a.json'), '--lines']).out).toBe('1 │ {"a": 1}\n')
  })

  test('takes --lang for stdin and refuses an unknown language', () => {
    expect(view(['--lang', 'ts'], '# not a heading\n').out).toBe('# not a heading\n')
    expect(view(['--lang', 'nope'], 'x').code).toBe(2)
  })
})
