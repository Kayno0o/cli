import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'

const CLI = new URL('../../src/cli.ts', import.meta.url).pathname
const binDir = mkdtempSync(join(tmpdir(), 'dev-explain-bin-'))
const realDevPath = join(binDir, 'dev')

writeFileSync(realDevPath, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`)
chmodSync(realDevPath, 0o755)
afterAll(() => rmSync(binDir, { recursive: true, force: true }))

function explain(args: string[], stdin = '', extraEnv?: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, CLI, 'explain', ...args], { stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', MANPATH: '/nonexistent', ...extraEnv } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('dev explain', () => {
  test('lists a command with no man page and joins what the operators do', () => {
    const { code, out } = explain(['zz-nope -x file | zz-other > out'])

    expect(code).toBe(0)
    expect(out).toContain('zz-nope  no man page found')
    expect(out).toContain('| pipes the output into the next command')
    expect(out).toContain('> out  writes the output to out')
  })

  test('takes bare commands without -- and quotes the words that need it', () => {
    const bare = JSON.parse(explain(['--json', 'zz-nope', '-x', 'a b']).out) as { commands: { name: string, notes: { token: string, kind: string }[] }[] }

    expect(bare.commands[0]?.name).toBe('zz-nope')
    expect(bare.commands[0]?.notes).toMatchObject([{ token: '-x', kind: 'unknown' }, { token: 'a b', kind: 'argument' }])
  })

  test('does not let bare command flags collide with explain own flags', () => {
    const curl = explain(['curl', '-v'])

    expect(curl.code).toBe(0)
    expect(curl.out).toContain('curl')
    expect(curl.out).toContain('-v')

    const ft = explain(['ft', '--json'])

    expect(ft.code).toBe(0)
    expect(ft.out).toContain('ft')
    expect(ft.out).toContain('--json')
    expect(() => JSON.parse(ft.out) as unknown).toThrow()

    const ftAsJson = JSON.parse(explain(['--json', 'ft', '--json']).out) as { commands: { name: string, notes: { token: string }[] }[] }

    expect(ftAsJson.commands[0]?.name).toBe('ft')
    expect(ftAsJson.commands[0]?.notes).toMatchObject([{ token: '--json' }])

    const colored = explain(['--color', 'never', 'curl', '-v'])

    expect(colored.code).toBe(0)
    expect(colored.out).toContain('curl')
    expect(colored.out).toContain('-v')

    const coloredEq = explain(['--color=never', '--json', 'curl', '-v'])

    expect(coloredEq.code).toBe(0)
    expect((JSON.parse(coloredEq.out) as { commands: { name: string, notes: { token: string }[] }[] }).commands[0]).toMatchObject({ name: 'curl', notes: [{ token: '-v' }] })
  })

  test('still rejects unknown leading flags before the command', () => {
    expect(explain(['--bogus']).code).toBe(2)
    expect(explain(['--bogus', 'curl', '-v']).code).toBe(2)
  })

  test('--run-help explains a real kit-built CLI via KIT_HELP=json', () => {
    const res = explain(
      ['--run-help', '--json', 'dev', 'hmac', 'sha256', 'secret', 'hello', '--encoding', 'base64', '--json'],
      '',
      { PATH: `${binDir}:${process.env.PATH}` },
    )

    expect(res.code).toBe(0)
    const parsed = JSON.parse(res.out) as { commands: { name: string, source: string, summary: string, notes: { kind: string, token: string, text?: string }[] }[] }
    const [cmd] = parsed.commands

    expect(cmd).toMatchObject({ name: 'dev hmac', source: 'help', summary: 'computes or verifies an HMAC digest' })
    expect(cmd?.notes.map(note => [note.kind, note.token])).toEqual([
      ['argument', 'sha256'],
      ['argument', 'secret'],
      ['argument', 'hello'],
      ['option', '--encoding'],
      ['value', 'base64'],
      ['option', '--json'],
    ])
    expect(cmd?.notes[4]?.text).toBe('the hex|base64 for --encoding')
  })

  test('takes the words after -- and quotes the ones that need it', () => {
    expect((JSON.parse(explain(['--json', '--', 'zz-nope', 'a b']).out) as { commands: { notes: unknown[] }[] }).commands[0]?.notes).toMatchObject([{ token: 'a b', kind: 'argument' }])
  })

  test('unwraps sudo, env, out and slot wrappers', () => {
    const sudo = JSON.parse(explain(['--json', 'sudo', '-u', 'root', 'zz-nope', '-x']).out) as { commands: { name: string, wrappers?: string[] }[] }
    const slot = JSON.parse(explain(['--json', 'slot', '--', 'zz-nope', '-x']).out) as { commands: { name: string, wrappers?: string[] }[] }

    expect(sudo.commands[0]).toMatchObject({ name: 'zz-nope', wrappers: ['sudo -u root'] })
    expect(slot.commands[0]).toMatchObject({ name: 'zz-nope', wrappers: ['slot --'] })
  })

  test('reads the command line from stdin', () => {
    expect(explain([], 'zz-nope -x\n').out).toContain('zz-nope')
  })

  test('refuses an empty command line', () => {
    expect(explain([], '')).toMatchObject({ code: 2, err: expect.stringContaining('command line') })
  })
})
