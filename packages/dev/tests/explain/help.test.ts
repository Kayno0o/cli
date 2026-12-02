import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import { analyze } from '../../src/explain/analyze'

const dir = mkdtempSync(join(tmpdir(), 'gloss-help-'))
const DEV_CLI = new URL('../../src/cli.ts', import.meta.url).pathname

function tool(name: string, body: string): void {
  const path = join(dir, name)

  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

tool('zzdemo', `cat <<'TEXT'
A demo tool

Usage: zzdemo [options] FILE

-q, --quiet          print nothing
-o, --output FILE    write to FILE
TEXT`)
tool('zzsub', `if [ "$1" = run ]; then echo "  -w, --watch   rerun on change" >&2; else echo "Usage: zzsub <command>"; fi`)
tool('zzmark', `echo ran > "${dir}/marker"`)
tool('zzgnu', `cat <<'TEXT'
Usage: zzgnu [OPTION]... [FILE]...
List the FILEs.

Mandatory arguments to long options are mandatory for short options too.
  -a, --all                  do not ignore entries starting with .
TEXT`)
tool('zzbanner', `cat <<'TEXT'
Usage: zzbanner [options] [url]
Accepts an optional zz:// URL.

ZzBanner - 8.12.36
The demo desktop experience.

Options:
  --lock          lock it
TEXT`)

tool('zzkit', `if [ "$KIT_HELP" = json ]; then
  echo '{"synopsis":"zzkit [options]","summary":"a kit tool","options":[{"name":"dry-run","short":"d","type":"boolean","description":"preview only"},{"name":"out","short":"o","type":"string","description":"output path"}]}'
else
  echo "Usage: zzkit"
fi`)
tool('dev', `exec "${process.execPath}" "${DEV_CLI}" "$@"`)

const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, MANPATH: '/nonexistent', XDG_CACHE_HOME: join(dir, 'cache') }

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('man pages', () => {
  test.skipIf(Bun.which('nroff') === null)('finds the page of a command given by its path under its name', () => {
    mkdirSync(join(dir, 'man/man1'), { recursive: true })
    writeFileSync(join(dir, 'man/man1/zzpage.1'), '.TH ZZPAGE 1\n.SH NAME\nzzpage \\- a demo\n.SH OPTIONS\n.TP\n\\fB\\-l\\fR\nuse a long listing format\n')

    const [command] = analyze('/usr/bin/zzpage -l', { env: { ...env, MANPATH: join(dir, 'man') } }).commands

    expect(command?.notes[0]?.text).toContain('use a long listing format')
    expect(analyze('./zzpage -l', { env: { ...env, MANPATH: join(dir, 'man') } }).commands[0]?.page).toBeUndefined()
  })

  test.skipIf(Bun.which('nroff') === null)('handles git global flags before subcommand lookup and caches parsed man pages', () => {
    mkdirSync(join(dir, 'man/man1'), { recursive: true })
    writeFileSync(join(dir, 'man/man1/git.1'), '.TH GIT 1\n.SH NAME\ngit \\- the stupid content tracker\n.SH OPTIONS\n.TP\n\\fB\\-C\\fR \\fIpath\\fR\nRun as if git was started in path.\n')
    writeFileSync(join(dir, 'man/man1/git-commit.1'), '.TH GIT-COMMIT 1\n.SH NAME\ngit-commit \\- Record changes to the repository\n.SH OPTIONS\n.TP\n\\fB\\-m\\fR \\fImsg\\fR\nUse the given msg as the commit message.\n')

    const manEnv = { ...env, MANPATH: join(dir, 'man') }
    const [cmd] = analyze('git -C /tmp commit -m fix', { env: manEnv }).commands

    expect(cmd?.name).toBe('git commit')
    expect(cmd?.page).toBe('git-commit')
    expect(cmd?.notes.map(note => [note.kind, note.token])).toEqual([['option', '-C'], ['value', '/tmp'], ['option', '-m'], ['value', 'fix']])

    // Second call uses the on-disk parsed cache even with empty PATH (no nroff).
    const [cached] = analyze('git -C /tmp commit -m fix', { env: { ...manEnv, PATH: '' } }).commands

    expect(cached?.page).toBe('git-commit')
    expect(cached?.notes.length).toBe(4)
  })
})

describe('--run-help', () => {
  test('reads KIT_HELP=json natively for @kaynooo/cli tools', () => {
    const [gloss] = analyze('zzkit -d -o file.txt', { env, runHelp: true }).commands

    expect(gloss).toMatchObject({ source: 'help', summary: 'a kit tool' })
    expect(gloss?.notes.map(note => [note.kind, note.token, note.text])).toEqual([
      ['option', '-d', 'preview only'],
      ['option', '-o', 'output path'],
      ['value', 'file.txt', 'the OUT for -o'],
    ])

    const [withPositional] = analyze('zzkit input.txt -d', { env, runHelp: true }).commands

    expect(withPositional).toMatchObject({ name: 'zzkit', source: 'help' })
    expect(withPositional?.notes.map(note => [note.kind, note.token])).toEqual([
      ['argument', 'input.txt'],
      ['option', '-d'],
    ])
  })

  test('reads KIT_HELP=json from a real kit-built CLI with string, boolean and choices options', () => {
    const [cidr] = analyze('dev cidr 10.0.0.0/8 --contains 10.1.2.3 --json', { env, runHelp: true }).commands

    expect(cidr).toMatchObject({ name: 'dev cidr', source: 'help' })
    expect(cidr?.notes.map(note => [note.kind, note.token])).toEqual([
      ['argument', '10.0.0.0/8'],
      ['option', '--contains'],
      ['value', '10.1.2.3'],
      ['option', '--json'],
    ])
    expect(cidr?.notes[1]?.text).toContain('falls inside <cidr>')
    expect(cidr?.notes[2]?.text).toBe('the CONTAINS for --contains')
    expect(cidr?.notes[3]?.text).toContain('print JSON')
  })
  test('reads the options of a command with no man page from its help', () => {
    const [gloss] = analyze('zzdemo -q -o out.txt in', { env, runHelp: true }).commands

    expect(gloss).toMatchObject({ source: 'help', summary: 'A demo tool' })
    expect(gloss?.notes.map(note => [note.kind, note.token, note.text])).toEqual([['option', '-q', 'print nothing'], ['option', '-o', 'write to FILE'], ['value', 'out.txt', 'the FILE for -o'], ['argument', 'in', undefined]])
  })

  test('does not run anything without the flag', () => {
    expect(analyze('zzdemo -q', { env }).commands[0]).toMatchObject({ source: undefined, page: undefined })
  })

  test('reads a subcommand\'s help, from stderr too', () => {
    const [gloss] = analyze('zzsub run -w', { env, runHelp: true }).commands

    expect(gloss).toMatchObject({ name: 'zzsub run', source: 'help' })
    expect(gloss?.notes.map(note => note.token)).toEqual(['-w'])
  })

  test('reads the summary under the usage line, or under a version banner', () => {
    expect(analyze('zzgnu', { env, runHelp: true }).commands[0]?.summary).toBe('List the FILEs.')
    expect(analyze('zzbanner', { env, runHelp: true }).commands[0]?.summary).toBe('The demo desktop experience.')
  })

  test('runs a command given by the absolute path of the program PATH finds', () => {
    expect(analyze(`${dir}/zzdemo -q`, { env, runHelp: true }).commands[0]).toMatchObject({ source: 'help', summary: 'A demo tool' })
  })

  test('runs only a program found on PATH', () => {
    analyze('./zzmark', { env: { ...env, PATH: `${dir}:${process.env.PATH}` }, runHelp: true })
    analyze('/nope/zzdemo -q', { env, runHelp: true })

    expect(Bun.file(join(dir, 'marker')).size).toBe(0)
  })
})
