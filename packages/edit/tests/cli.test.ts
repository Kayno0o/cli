import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { version } from '../package.json'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname

let dir = ''

function sub(args: string[], stdin?: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: dir, env: { ...process.env, ...env }, stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

function file(name: string, text: string): string {
  writeFileSync(join(dir, name), text)

  return name
}

function read(name: string): string {
  return readFileSync(join(dir, name), 'utf8')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sub-test-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('sub', () => {
  test('prints its version and its help', () => {
    expect(sub(['--version']).out.trim()).toBe(version)
    expect(sub(['--help']).out).toContain('sub [options] <file>...')
  })

  test('--skip-missing leaves a file with no match alone, lists it, and keeps the count checks on the others', () => {
    file('a.ts', 'foo foo\n')
    file('b.ts', 'bar\n')
    const result = sub(['--from', 'foo', '--to', 'baz', '--all', '--skip-missing', 'a.ts', 'b.ts'])

    expect(result).toMatchObject({ code: 0, out: 'a.ts: 2 replacements on lines 1, 1, +1 -1\nskipped 1 file with no match: b.ts\n' })
    expect(read('b.ts')).toBe('bar\n')
    expect(JSON.parse(sub(['--from', 'baz', '--to', 'q', '--all', '--skip-missing', '--json', 'a.ts', 'b.ts']).out)).toMatchObject({ skipped: ['b.ts'] })
    expect(sub(['--from', 'nothing', '--to', 'x', '--all', '--skip-missing', 'a.ts', 'b.ts']).code).toBe(1)
    expect(sub(['--from', 'a', '--to', 'x', '--skip-missing', 'a.ts']).code).toBe(2)
    expect(sub(['--from', 'nothing', '--to', 'x', '--all', 'a.ts', 'b.ts']).code).toBe(1)
  })

  test('--regex reads an emoji as one character and \\p{L} as a letter, and still takes the legacy \\- escape', () => {
    file('u.txt', 'a😀b é-1 c-d\n')

    expect(sub(['--regex', '--from', 'a.', '--to', 'X', 'u.txt']).code).toBe(0)
    expect(sub(['--regex', '--from', String.raw`\p{L}-1`, '--to', 'Y', 'u.txt']).code).toBe(0)
    expect(sub(['--regex', '--from', String.raw`c\-d`, '--to', 'Z', 'u.txt']).code).toBe(0)
    expect(read('u.txt')).toBe('Xb Y Z\n')
    expect(sub(['--regex', '--from', String.raw`\p{Foo}`, '--to', 'Z', 'u.txt'])).toMatchObject({ code: 2, err: expect.stringContaining('--from is no valid regular expression') })
  })

  test.skipIf(process.getuid?.() === 0)('writes no file when the folder of a later one is not writable', () => {
    file('g.txt', 'old\n')
    mkdirSync(join(dir, 'ro'))
    file('ro/f.txt', 'old\n')
    chmodSync(join(dir, 'ro'), 0o555)

    const result = sub(['--from', 'old', '--to', 'new', 'g.txt', 'ro/f.txt'])

    chmodSync(join(dir, 'ro'), 0o755)
    expect(result).toMatchObject({ code: 1, err: 'sub: nothing written\nro/f.txt: not writable\n' })
    expect(read('g.txt')).toBe('old\n')
  })

  test('--ignore-case and --dotall need --regex, and a pair takes ignoreCase and dotAll', () => {
    file('a.ts', 'Foo\nbar\n')

    expect(sub(['--from', 'foo', '--to', 'x', '--ignore-case', 'a.ts']).code).toBe(2)
    expect(sub(['--regex', '--ignore-case', '--dotall', '--from', 'foo.bar', '--to', 'x', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('x\n')

    file('b.ts', 'Foo\n')
    expect(sub(['--pairs', '[{"from":"foo","to":"y","regex":true,"ignoreCase":true}]', 'b.ts']).code).toBe(0)
    expect(read('b.ts')).toBe('y\n')
  })

  test('walks a folder given as a path, .gitignore respected, binary and unmatched files skipped', () => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    mkdirSync(join(dir, 'src/deep'), { recursive: true })
    mkdirSync(join(dir, 'build'))
    writeFileSync(join(dir, '.gitignore'), 'build/\n')
    file('src/a.ts', 'foo\n')
    file('src/deep/b.ts', 'foo\n')
    file('src/c.ts', 'bar\n')
    file('build/d.ts', 'foo\n')
    writeFileSync(join(dir, 'src/bin.dat'), Buffer.from([102, 111, 111, 0, 1]))

    const result = sub(['--from', 'foo', '--to', 'baz', 'src', 'build'])

    expect(result).toMatchObject({ code: 0 })
    expect(result.out).toContain('skipped 1 file with no match: src/c.ts')
    expect(read('src/a.ts')).toBe('baz\n')
    expect(read('src/deep/b.ts')).toBe('baz\n')
    expect(read('build/d.ts')).toBe('foo\n')
    expect(readFileSync(join(dir, 'src/bin.dat')).includes(0)).toBe(true)
    expect(sub(['--from', 'foo', '--to', 'x', 'src']).code).toBe(1)
  })

  test('replaces one literal match and reports its line and diff stat', () => {
    file('a.ts', 'const a = 1\nconst b = a.b(1)\n')
    const result = sub(['--from', 'a.b(1)', '--to', 'a.c(2)', 'a.ts'])

    expect(result.code).toBe(0)
    expect(read('a.ts')).toBe('const a = 1\nconst b = a.c(2)\n')
    expect(result.out).toBe('a.ts: 1 replacement on line 2, +1 -1\n')
  })

  test('--json prints each file\'s replacements, lines and diff stat, with the diff under --diff', () => {
    file('a.ts', 'const x = 1\n')
    file('b.ts', 'x\nx\n')

    const result = sub(['--json', '--all', '--from', 'x', '--to', 'y', 'b.ts', 'a.ts'])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({ dryRun: false, files: [{ path: 'b.ts', replacements: 2, lines: [1, 2], added: 2, removed: 2 }, { path: 'a.ts', replacements: 1, lines: [1], added: 1, removed: 1 }] })
    expect(read('b.ts')).toBe('y\ny\n')

    const diff = JSON.parse(sub(['--json', '--diff', '--dry-run', '--from', 'y', '--to', 'z', '--all', 'b.ts']).out) as { dryRun: boolean, files: { diff: string }[] }

    expect(diff.dryRun).toBe(true)
    expect(diff.files[0]?.diff).toContain('+z')
    expect(read('b.ts')).toBe('y\ny\n')
  })

  test('--json names the failures on stderr and writes nothing', () => {
    file('a.ts', 'function a() {\n    return 1\n}\n')

    const result = sub(['--json', '--from', 'nope', '--to', 'x', 'a.ts', 'missing.ts'])

    expect(result.code).toBe(1)
    expect(result.out).toBe('')
    expect(JSON.parse(result.err)).toEqual({ error: 'nothing written', failures: [{ path: 'a.ts', problem: 'matched 0 times, expected 1' }, { path: 'missing.ts', problem: 'no such file' }] })
  })

  test('takes a --from and --to starting with a dash, a Markdown list item', () => {
    file('a.md', '- one\n- two\n')

    expect(sub(['--from', '- one', '--to', '- first', 'a.md']).code).toBe(0)
    expect(read('a.md')).toBe('- first\n- two\n')
  })

  test('takes --from literally, regex characters and $ included', () => {
    file('a.ts', 'x.*$1\n')

    expect(sub(['-f', 'x.*$1', '-t', '$&y', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('$&y\n')
  })

  test('writes nothing when --from matches nowhere, naming where its first line is', () => {
    file('a.ts', 'function a() {\n    return 1\n}\n')
    const result = sub(['--from', 'function a() {\n  return 1', '--to', 'x', 'a.ts'])

    expect(result.code).toBe(1)
    expect(result.err).toContain('nothing written')
    expect(result.err).toContain('a.ts: matched 0 times, expected 1 (its first line is on line 1)')
    expect(read('a.ts')).toBe('function a() {\n    return 1\n}\n')
  })

  test('writes nothing when --from matches more often than expected, listing the lines', () => {
    file('a.ts', 'a\nb\na\n')
    const result = sub(['-f', 'a', '-t', 'c', 'a.ts'])

    expect(result.code).toBe(1)
    expect(result.err).toContain('matched 2 times, expected 1 on lines 1, 3: add context to --from, or pass --count 2 or --all')
    expect(read('a.ts')).toBe('a\nb\na\n')
  })

  test('--count and --all accept several matches', () => {
    file('a.ts', 'a\nb\na\n')

    expect(sub(['-f', 'a', '-t', 'c', '-n', '2', 'a.ts']).out).toBe('a.ts: 2 replacements on lines 1, 3, +2 -2\n')
    expect(sub(['-f', 'c', '-t', 'd', '--all', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('d\nb\nd\n')
    expect(sub(['-f', 'zzz', '-t', 'd', '--all', 'a.ts']).code).toBe(1)
  })

  test('checks every file before writing any', () => {
    file('a.ts', 'old\n')
    file('b.ts', 'new\n')
    const result = sub(['-f', 'old', '-t', 'new', 'a.ts', 'b.ts', 'missing.ts'])

    expect(result.code).toBe(1)
    expect(result.err).toContain('b.ts: matched 0 times')
    expect(result.err).toContain('missing.ts: no such file')
    expect(read('a.ts')).toBe('old\n')
  })

  test('applies pairs from stdin in order, all or nothing', () => {
    file('a.ts', 'one\ntwo\n')
    const ok = sub(['--pairs', '-', 'a.ts'], JSON.stringify([{ from: 'one', to: 'uno' }, { from: 'uno\ntwo', to: 'both' }]))

    expect(ok.code).toBe(0)
    expect(read('a.ts')).toBe('both\n')

    const failed = sub(['-p', '-', 'a.ts'], JSON.stringify([{ from: 'both', to: 'x' }, { from: 'nowhere', to: 'y' }]))

    expect(failed.code).toBe(1)
    expect(failed.err).toContain('a.ts: pair 2: matched 0 times')
    expect(read('a.ts')).toBe('both\n')
  })

  test('refuses malformed pairs before touching a file', () => {
    file('a.ts', 'a\n')

    expect(sub(['-p', '-', 'a.ts'], '{').err).toContain('--pairs is no valid JSON')
    expect(sub(['-p', '-', 'a.ts'], '[{"from":"a"}]').err).toContain('pair 1: from and to must both be strings')
    expect(sub(['-p', '-', 'a.ts'], '[{"from":"a","to":"b","count":0}]').err).toContain('count takes a whole number from 1')
    expect(sub(['-p', '-', 'a.ts'], '[]').err).toContain('at least one')
  })

  test('--regex replaces with capture groups, ^ and $ per line', () => {
    file('a.ts', 'foo(1)\nfoo(22)\n')

    expect(sub(['-r', '-f', String.raw`^foo\((\d+)\)$`, '-t', 'bar($1)', '--all', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('bar(1)\nbar(22)\n')
    expect(sub(['-r', '-f', '(', '-t', 'x', 'a.ts']).err).toContain('--from is no valid regular expression')
  })

  /* eslint-disable no-template-curly-in-string -- ${1} is sub's syntax here, not a template */
  test('--regex reads ${1} and ${name} in --to, so digits can follow a group', () => {
    file('a.ts', 'sha: "old"\nkey: "old"\n')

    expect(sub(['-r', '-f', '^(sha: ")old', '-t', '${1}0123', 'a.ts']).code).toBe(0)
    expect(sub(['-r', '-f', '^(?<key>key: ")old', '-t', '${key}9$${1}', 'a.ts']).code).toBe(0)
    expect(sub(['-r', '-f', '^sha', '-t', '${0}1', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('sha1: "0123"\nkey: "9${1}"\n')
  })
  /* eslint-enable no-template-curly-in-string */

  test('matches a --from typed with plain newlines in a CRLF file, keeping CRLF', () => {
    file('a.ts', 'a\r\nb\r\nc\r\n')

    expect(sub(['-f', 'a\nb', '-t', 'x\ny', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('x\r\ny\r\nc\r\n')
  })

  test('--quiet prints nothing on success but still writes and still shows a requested diff', () => {
    file('a.ts', 'a\nb\n')

    const quiet = sub(['-f', 'b', '-t', 'c', '--quiet', 'a.ts'])

    expect(quiet).toMatchObject({ code: 0, out: '', err: '' })
    expect(read('a.ts')).toBe('a\nc\n')
    expect(sub(['-f', 'c', '-t', 'd', '-q', '--diff', 'a.ts']).out).toStartWith('--- a/a.ts')
  })

  test('--dry-run and --diff show the change without writing it', () => {
    file('a.ts', 'a\nb\n')
    const result = sub(['-f', 'b', '-t', 'c', '--dry-run', '--diff', 'a.ts'])

    expect(result.code).toBe(0)
    expect(result.out).toContain('--- a/a.ts\n+++ b/a.ts\n')
    expect(result.out).toContain('-b\n+c\n')
    expect(result.out).toContain('dry run: nothing written')
    expect(read('a.ts')).toBe('a\nb\n')
  })

  test('keeps the file\'s mode and its missing trailing newline', () => {
    file('run.sh', 'echo a')
    chmodSync(join(dir, 'run.sh'), 0o750)

    expect(sub(['-f', 'a', '-t', 'b', 'run.sh']).code).toBe(0)
    expect(read('run.sh')).toBe('echo b')
    expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o750)
  })

  test('refuses a file that is not valid UTF-8 and leaves its bytes alone', () => {
    const bytes = Buffer.from([0x61, 0xE9, 0x62])

    writeFileSync(join(dir, 'latin.txt'), bytes)
    const result = sub(['--from', 'a', '--to', 'c', 'latin.txt'])

    expect(result.code).toBe(1)
    expect(result.err).toContain('not valid UTF-8')
    expect(readFileSync(join(dir, 'latin.txt')).equals(bytes)).toBe(true)
  })

  test('counts a removed line starting with dashes', () => {
    file('a.sql', 'x\n-- old\ny\n')

    expect(sub(['--from', '-- old\n', '--to', '', 'a.sql']).out).toContain('+0 -1')
  })

  test('deletes with an empty --to', () => {
    file('a.ts', 'keep drop\n')

    expect(sub(['-f', ' drop', '-t', '', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('keep\n')
  })

  test('--count with --all checks the exact count', () => {
    file('a.ts', 'a\na\n')

    expect(sub(['-f', 'a', '-t', 'b', '-n', '3', '--all', 'a.ts']).err).toContain('matched 2 times, expected 3')
    expect(sub(['-f', 'a', '-t', 'b', '-n', '2', '--all', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('b\nb\n')
  })

  test('refuses unclear arguments', () => {
    file('a.ts', 'a\n')

    expect(sub(['-f', 'a', 'a.ts']).err).toContain('give --from and --to')
    expect(sub(['-f', 'a', '-t', 'b']).err).toContain('give at least one file')

    expect(sub(['-f', '', '-t', 'b', 'a.ts']).err).toContain('--from is empty')
    expect(sub(['-p', '-', '-f', 'a', 'a.ts'], '[]').err).toContain('give either --pairs or --from and --to')
  })
})

function block(from: string, to: string, name = ''): string {
  return `${name === '' ? '' : `${name}\n`}<<<<<<< SEARCH\n${from}\n=======\n${to}\n>>>>>>> REPLACE\n`
}

describe('sub blocks on stdin', () => {
  test('applies several blocks in order, multi-line text with quotes and backslashes untouched', () => {
    file('a.php', 'function f() {\n    echo "a\\n";\n}\nlast\n')
    const result = sub(['a.php'], `${block('    echo "a\\n";\n}', '    echo "b\\n";\n    return 1;\n}')}\n${block('return 1;', 'return 2;')}`)

    expect(result.code).toBe(0)
    expect(read('a.php')).toBe('function f() {\n    echo "b\\n";\n    return 2;\n}\nlast\n')
    expect(result.out).toContain('a.php: 2 replacements')
  })

  test('writes nothing when one block does not match, naming it', () => {
    file('a.ts', 'one\ntwo\n')
    const result = sub(['a.ts'], block('one', '1') + block('three', '3'))

    expect(result.code).toBe(1)
    expect(result.err).toContain('pair 2: matched 0 times')
    expect(read('a.ts')).toBe('one\ntwo\n')
  })

  test('refuses a SEARCH matching twice, and takes --all as a default', () => {
    file('a.ts', 'x\nx\n')

    expect(sub(['a.ts'], block('x', 'y')).err).toContain('matched 2 times, expected 1')
    expect(sub(['--all', 'a.ts'], block('x', 'y')).code).toBe(0)
    expect(read('a.ts')).toBe('y\ny\n')
  })

  test('an empty REPLACE deletes, a neighbouring line included for whole lines', () => {
    file('a.ts', 'a\nb\nc\n')

    expect(sub(['a.ts'], '<<<<<<< SEARCH\nb\n=======\n>>>>>>> REPLACE\n').code).toBe(0)
    expect(read('a.ts')).toBe('a\n\nc\n')
    expect(sub(['a.ts'], block('a\n', 'a')).code).toBe(0)
    expect(read('a.ts')).toBe('a\nc\n')
  })

  test('keeps CRLF and a missing trailing newline', () => {
    file('crlf.txt', 'a\r\nb\r\nc')
    sub(['crlf.txt'], block('a\nb', 'x\ny\nz'))

    expect(read('crlf.txt')).toBe('x\r\ny\r\nz\r\nc')
  })

  test('blocks naming their files edit several files, all or nothing', () => {
    file('a.ts', 'a\n')
    file('b.ts', 'b\n')

    expect(sub([], block('a', 'A', 'a.ts') + block('b', 'B', './b.ts')).code).toBe(0)
    expect(read('a.ts') + read('b.ts')).toBe('A\nB\n')

    file('a.ts', 'a\n')
    file('b.ts', 'b\n')
    const failing = sub([], block('a', 'A', 'a.ts') + block('zzz', 'B', 'b.ts'))

    expect(failing.code).toBe(1)
    expect(failing.err).toContain('b.ts: matched 0 times')
    expect(read('a.ts')).toBe('a\n')
  })

  test('mixes file-less blocks with the file arguments and named blocks', () => {
    file('a.ts', 'a z\n')
    file('b.ts', 'b z\n')
    sub(['a.ts'], block('z', 'Z') + block('b', 'B', 'b.ts'))

    expect(read('a.ts')).toBe('a Z\n')
    expect(read('b.ts')).toBe('B z\n')
  })

  test('gathers the blocks of one file named two ways, losing none', () => {
    file('a.ts', 'a b\n')
    const result = sub([join(dir, 'a.ts')], block('a', 'A') + block('b', 'B', 'a.ts'))

    expect(result.code).toBe(0)
    expect(read('a.ts')).toBe('A B\n')
  })

  test('a longer opener lets a marker line sit in the text', () => {
    file('a.md', 'Title\n=======\nbody\n')
    const result = sub(['a.md'], '<<<<<<<<<< SEARCH\nTitle\n=======\n==========\nNew\n=======\n>>>>>>>>>> REPLACE\n')

    expect(result.code).toBe(0)
    expect(read('a.md')).toBe('New\n=======\nbody\n')
  })

  test('honours --dry-run and --diff', () => {
    file('a.ts', 'one\n')
    const result = sub(['--dry-run', '--diff', 'a.ts'], block('one', 'two'))

    expect(result.out).toContain('-one')
    expect(result.out).toContain('+two')
    expect(read('a.ts')).toBe('one\n')
  })

  test('refuses malformed blocks and a block with no file', () => {
    file('a.ts', 'one\n')

    expect(sub(['a.ts'], '<<<<<<< SEARCH\none\n=======\ntwo\n').err).toContain('never reaches')
    expect(sub(['a.ts'], 'nothing here\n').err).toContain('is not followed by a block')
    expect(sub(['a.ts'], '').err).toContain('no <<<<<<< SEARCH block')
    expect(sub([], block('one', 'two')).err).toContain('names no file')
    expect(sub(['a.ts'], block('', 'two')).err).toContain('--from is empty')
    expect(sub(['a.ts', 'b.ts'], block('one', 'two', 'a.ts')).err).toContain('no block applies to b.ts')
  })

  test('shows the block format in its help', () => {
    expect(sub(['--help']).out).toContain('<<<<<<< SEARCH')
  })
})

describe('sub --pairs inline', () => {
  test('takes inline JSON when the value starts with [', () => {
    file('a.ts', 'a b\n')

    expect(sub(['--pairs', '[{"from":"a","to":"x"},{"from":"b","to":"y"}]', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('x y\n')
  })

  test('refuses an unknown key naming the known ones', () => {
    file('a.ts', 'a\n')
    const result = sub(['--pairs', '[{"from":"a","to":"b","n":2}]', 'a.ts'])

    expect(result.code).toBe(2)
    expect(result.err).toContain('unknown key n, known: from, to, count, all, word, regex')
  })
})

describe('sub --word, --ext/--glob/--exclude, file:from-to, and --undo', () => {
  test('--word matches whole words only', () => {
    file('a.ts', 'const foo = foobar + foo\n')
    expect(sub(['-w', '-f', 'foo', '-t', 'bar', '--all', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('const bar = foobar + bar\n')
  })

  test('--ext, --glob, and --exclude filter walked folders', () => {
    mkdirSync(join(dir, 'src/ignored'), { recursive: true })
    file('src/a.ts', 'old\n')
    file('src/b.js', 'old\n')
    file('src/ignored/c.ts', 'old\n')

    expect(sub(['-f', 'old', '-t', 'new', '--ext', 'ts', '--exclude', '**/ignored/**', 'src']).code).toBe(0)
    expect(read('src/a.ts')).toBe('new\n')
    expect(read('src/b.js')).toBe('old\n')
    expect(read('src/ignored/c.ts')).toBe('old\n')
  })

  test('file:from-to and file:from- restrict replacements to the specified line range', () => {
    file('a.ts', 'old\nold\nold\nold\n')
    expect(sub(['-f', 'old', '-t', 'new', '--all', 'a.ts:2-3']).code).toBe(0)
    expect(read('a.ts')).toBe('old\nnew\nnew\nold\n')

    expect(sub(['-f', 'old', '-t', 'end', 'a.ts:4-']).code).toBe(0)
    expect(read('a.ts')).toBe('old\nnew\nnew\nend\n')

    expect(sub(['-f', 'old', '-t', 'x', 'a.ts:3-1'])).toMatchObject({ code: 2, err: expect.stringContaining('invalid line range') })
  })

  test('--undo restores the last sub run in the directory and refuses if edited afterward', () => {
    file('a.ts', 'before\n')
    expect(sub(['-f', 'before', '-t', 'after', 'a.ts']).code).toBe(0)
    expect(read('a.ts')).toBe('after\n')

    const undone = sub(['--undo'])

    expect(undone.code).toBe(0)
    expect(read('a.ts')).toBe('before\n')
    expect(sub(['--undo']).code).toBe(1)
  })

  test('--undo rejects conflicting flags and positional file arguments', () => {
    file('a.ts', 'before\n')
    expect(sub(['-f', 'before', '-t', 'after', 'a.ts']).code).toBe(0)

    expect(sub(['--undo', '--from', 'a'])).toMatchObject({ code: 2, err: expect.stringContaining('--undo cannot be used with --from') })
    expect(sub(['--undo', '--all'])).toMatchObject({ code: 2, err: expect.stringContaining('--undo cannot be used with --all') })
    expect(sub(['--undo', '--glob', '*.ts'])).toMatchObject({ code: 2, err: expect.stringContaining('--undo cannot be used with --glob') })
    expect(sub(['--undo', 'a.ts'])).toMatchObject({ code: 2, err: expect.stringContaining('--undo takes no file arguments') })
    expect(read('a.ts')).toBe('after\n')
  })

  test('writes undo.json atomically with mode 0600', () => {
    const stateHome = join(dir, 'state')
    const subStateDir = join(stateHome, 'sub')
    const undoPath = join(subStateDir, 'undo.json')

    file('a.ts', 'before\n')
    expect(sub(['-f', 'before', '-t', 'after', 'a.ts'], undefined, { XDG_STATE_HOME: stateHome }).code).toBe(0)
    expect(statSync(undoPath).mode & 0o777).toBe(0o600)
    expect(readdirSync(subStateDir)).toEqual(['undo.json'])

    expect(sub(['--undo'], undefined, { XDG_STATE_HOME: stateHome }).code).toBe(0)
    expect(statSync(undoPath).mode & 0o777).toBe(0o600)
    expect(readdirSync(subStateDir)).toEqual(['undo.json'])
  })
})

describe('sub misused', () => {
  test('names --from and --to when later arguments are no files', () => {
    file('a.txt', 'old')

    const run = sub(['a.txt', 'old', 'new'])

    expect(run.code).toBe(2)
    expect(run.err).toContain('no file old, no file new')
    expect(run.err).toContain('--from and --to')
    expect(read('a.txt')).toBe('old')
  })

  test('--json reports a structured JSON error when later arguments are no files', () => {
    file('a.txt', 'old')

    const run = sub(['--json', 'a.txt', 'old', 'new'])

    expect(run.code).toBe(2)
    expect(run.out).toBe('')
    expect(JSON.parse(run.err)).toMatchObject({
      error: expect.stringContaining('--from and --to'),
      code: 2,
      command: 'sub',
    })
  })

  test('fails at once on a stdin that stays open and silent, and returns JSON with --json', async () => {
    file('a.txt', 'old')

    const started = performance.now()
    const proc = Bun.spawn([process.execPath, CLI, '--json', 'a.txt'], { cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const code = await proc.exited
    const stderr = await new Response(proc.stderr).text()

    expect(code).toBe(2)
    expect(JSON.parse(stderr)).toMatchObject({
      error: expect.stringContaining('--from and --to'),
      code: 2,
      command: 'sub',
    })
    expect(performance.now() - started).toBeLessThan(8000)
  }, 15_000)
})
