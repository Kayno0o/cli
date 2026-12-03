import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { onTerminal, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { TEST_CA_PEM, TEST_LEAF_PEM } from './cert.test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()
const SAMPLE = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

// Runs dev under a pseudo-terminal, typing `typed` and Enter once `prompt` shows, answering the exit code, the screen and everything the command wrote.
async function typedOnTerminal(args: string[], prompt: string, typed: string): Promise<{ code: number, screen: string, raw: string }> {
  return onTerminal([process.execPath, CLI, ...args], async ({ until, type, exited, screen, raw }) => {
    await until(prompt)
    type(`${typed}\r`)
    const code = await exited

    return { code, screen: await screen(), raw: raw() }
  }, { env: { ...process.env, NO_COLOR: '1', TZ: 'UTC' }, cols: 120 })
}

function dev(args: string[], stdin?: string, extraEnv?: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', TZ: 'UTC', ...extraEnv } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('dev password', () => {
  test('leaves the clipboard alone unless --copy', () => {
    const bin = temp()
    const clip = join(bin, 'clip')

    for (const tool of ['wl-copy', 'xclip', 'xsel', 'pbcopy'])
      writeFileSync(join(bin, tool), `#!/bin/sh\n/bin/cat > ${clip}\n`, { mode: 0o755 })

    const run = (args: string[]) => Bun.spawnSync([process.execPath, CLI, 'password', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH: bin, WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0', NO_COLOR: '1' } })

    expect(run([]).exitCode).toBe(0)
    expect(Bun.file(clip).size).toBe(0)

    const copied = run(['--copy'])

    expect(copied.stderr.toString()).toContain('copied to clipboard')
    expect(Bun.spawnSync(['cat', clip]).stdout.toString().trim()).toBe(copied.stdout.toString().trim())
  })

  test('defaults to 32 bytes of base64', () => {
    const { code, out } = dev(['password'])

    expect(code).toBe(0)
    expect(out).toMatch(/^[\w+/]{43}=\n$/)
  })

  test('takes a length and a format', () => {
    expect(dev(['password', '8', 'hex']).out).toMatch(/^[0-9a-f]{16}\n$/)
    expect(dev(['password', '32', 'base64url']).out).toMatch(/^[\w-]{43}\n$/)
  })

  test('--bcrypt hashes the given password with $2y$', async () => {
    const { code, out } = dev(['password', '--bcrypt', 'hunter2'])
    const hash = out.trim()

    expect(code).toBe(0)
    expect(hash).toStartWith('$2y$10$')
    expect(await Bun.password.verify('hunter2', hash.replace('$2y$', '$2b$'))).toBe(true)
  })

  test('--bcrypt refuses a password over 72 bytes, given or generated', () => {
    expect(dev(['password', '--bcrypt', 'a'.repeat(72)]).code).toBe(0)
    expect(dev(['password', '--bcrypt', 'a'.repeat(73)])).toMatchObject({ code: 2, err: expect.stringContaining('at most 72 bytes') })
    expect(dev(['password', '64', '--bcrypt'])).toMatchObject({ code: 2, err: expect.stringContaining('pick a smaller <length>') })
  })

  test('--bcrypt alone hashes a generated password and prints that one on stderr', async () => {
    const { out, err } = dev(['password', '-b'])

    expect(out.trim()).toStartWith('$2y$10$')
    expect(await Bun.password.verify(err.trim(), out.trim().replace('$2y$', '$2b$'))).toBe(true)
  })

  test('--bcrypt - reads the password from stdin, or asks for it masked on a terminal', async () => {
    const piped = dev(['password', '--bcrypt', '-'], 'hunter2\n').out.trim()

    expect(await Bun.password.verify('hunter2', piped.replace('$2y$', '$2b$'))).toBe(true)

    const { code, screen, raw } = await typedOnTerminal(['password', '--bcrypt', '-'], 'the password', 'typed_pw_42')
    const hash = (/\$2y\$10\$\S+/).exec(screen)?.[0] ?? ''

    expect(code).toBe(0)
    expect(raw).not.toContain('typed_pw_42')
    expect(await Bun.password.verify('typed_pw_42', hash.replace('$2y$', '$2b$'))).toBe(true)
  })

  test('--json', () => {
    expect(JSON.parse(dev(['password', '4', 'hex', '--json']).out)).toMatchObject({ format: 'hex', bytes: 4, copied: false, password: expect.stringMatching(/^[0-9a-f]{8}$/) })
    expect(JSON.parse(dev(['password', '--bcrypt', 'x', '--json']).out)).toMatchObject({ hash: expect.stringMatching(/^\$2y\$/) })
  })

  test('usage errors exit 2', () => {
    expect(dev(['password', '0']).code).toBe(2)
    expect(dev(['password', 'abc']).code).toBe(2)
    expect(dev(['password', '16', 'octal']).code).toBe(2)
    expect(dev(['password', '99999']).code).toBe(2)
  })
})

describe('dev jwt', () => {
  test('decodes the argument', () => {
    const { code, out } = dev(['jwt', SAMPLE])

    expect(code).toBe(0)
    expect(out).toContain('"name": "John Doe"')
    expect(out).toContain('iat  2018-01-18 01:30:22 +00:00  2018-01-18 01:30:22 UTC')
  })

  test('reads stdin and --json with --zone', () => {
    const json = JSON.parse(dev(['jwt', '--json', '--zone', 'Europe/Paris'], `${SAMPLE}\n`).out) as { header: unknown, claims: unknown[] }

    expect(json.header).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(json.claims[0]).toMatchObject({ claim: 'iat', local: '2018-01-18 02:30:22 +01:00' })
  })

  test('asks for the token masked on a terminal', async () => {
    const { code, screen, raw } = await typedOnTerminal(['jwt'], 'the token', SAMPLE)

    expect(code).toBe(0)
    expect(screen).toContain('John Doe')
    expect(raw).not.toContain(SAMPLE.split('.')[2])
  })

  test('exit 1 on a bad token, 2 with nothing given or a bad zone', () => {
    expect(dev(['jwt', 'nope']).code).toBe(1)
    expect(dev(['jwt']).code).toBe(2)
    expect(dev(['jwt', SAMPLE, '--zone', 'Nowhere/Land']).code).toBe(2)
  })

  test('--sign mints a JWT from arg or stdin with --alg, --exp, --secret/--secret-env/--secret-file and --json', () => {
    const signed = dev(['jwt', '--sign', '{"sub":"42"}', '--alg', 'HS384', '--exp', '1h', '--secret', 'mysecret'])

    expect(signed.code).toBe(0)
    const token = signed.out.trim()

    expect(token.split('.')).toHaveLength(3)

    const verified = dev(['jwt', token, '--verify', '--secret', 'mysecret', '--json'])

    expect(verified.code).toBe(0)
    expect(JSON.parse(verified.out)).toMatchObject({
      valid: true,
      algorithm: 'HS384',
      signatureValid: true,
      expired: false,
      notYetValid: false,
      payload: { sub: '42', iat: expect.any(Number), exp: expect.any(Number) },
    })

    const fromStdin = dev(['jwt', '--sign', '--secret-env', 'JWT_TEST_SECRET', '--json'], '{"role":"dev"}\n', { JWT_TEST_SECRET: 'env-secret' })

    expect(fromStdin.code).toBe(0)
    const fromStdinJson = JSON.parse(fromStdin.out) as { token: string, algorithm: string }

    expect(fromStdinJson.algorithm).toBe('HS256')
    expect(dev(['jwt', fromStdinJson.token, '--verify', '--secret-env', 'JWT_TEST_SECRET'], undefined, { JWT_TEST_SECRET: 'env-secret' }).code).toBe(0)

    const dir = temp('dev-jwt-')
    const keyFile = join(dir, 'jwt.key')

    writeFileSync(keyFile, 'file-secret\n')
    const fileSigned = dev(['jwt', '--sign', '{"a":1}', '--alg', 'HS512', '--secret-file', keyFile])

    expect(fileSigned.code).toBe(0)
    expect(dev(['jwt', fileSigned.out.trim(), '--verify', '--secret-file', keyFile]).code).toBe(0)
  })

  test('--verify exits 1 on wrong secret, expired/future claims or alg:none, and 2 on malformed token or usage error', () => {
    const expiredToken = dev(['jwt', '--sign', '{"sub":"1","exp":1000000}', '--secret', 's']).out.trim()
    const expiredRes = dev(['jwt', expiredToken, '--verify', '--secret', 's', '--json'])

    expect(expiredRes.code).toBe(1)
    expect(JSON.parse(expiredRes.out)).toMatchObject({ valid: false, signatureValid: true, expired: true, reason: 'token expired' })

    const futureToken = dev(['jwt', '--sign', '{"sub":"1","nbf":4102444800}', '--secret', 's']).out.trim()
    const futureRes = dev(['jwt', futureToken, '--verify', '--secret', 's', '--json'])

    expect(futureRes.code).toBe(1)
    expect(JSON.parse(futureRes.out)).toMatchObject({ valid: false, signatureValid: true, notYetValid: true, reason: 'token not yet valid' })

    const wrongSecret = dev(['jwt', SAMPLE, '--verify', '--secret', 'wrong'])

    expect(wrongSecret.code).toBe(1)
    expect(wrongSecret.out).toContain('invalid')
    expect(wrongSecret.out).toContain('invalid signature')

    const noneToken = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.`
    const noneRes = dev(['jwt', noneToken, '--verify', '--secret', 's', '--json'])

    expect(noneRes.code).toBe(1)
    expect(JSON.parse(noneRes.out)).toMatchObject({ valid: false, algorithm: 'none' })

    expect(dev(['jwt', 'not-a-jwt', '--verify', '--secret', 's']).code).toBe(2)
    expect(dev(['jwt', SAMPLE, '--verify']).code).toBe(2)
    expect(dev(['jwt', '--sign', 'not-json', '--secret', 's']).code).toBe(2)
    expect(dev(['jwt', '--sign', '[1,2]', '--secret', 's']).code).toBe(2)
    expect(dev(['jwt', '--sign', '{"a":1}', '--exp', 'bad', '--secret', 's']).code).toBe(2)
    expect(dev(['jwt', SAMPLE, '--verify', '--secret-env', 'UNSET_JWT_SECRET_XYZ']).code).toBe(1)
    expect(dev(['jwt', SAMPLE, '--verify', '--secret-file', '/nonexistent-jwt-secret']).code).toBe(1)
  })

  test('refuses an empty secret from --secret, --secret-env or --secret-file, to sign and to verify', () => {
    const dir = temp('dev-jwt-empty-')
    const emptyFile = join(dir, 'empty.key')
    const newlineFile = join(dir, 'newline.key')

    writeFileSync(emptyFile, '')
    writeFileSync(newlineFile, '\n')

    const sources = [['--secret', ''], ['--secret-env', 'JWT_EMPTY'], ['--secret-file', emptyFile], ['--secret-file', newlineFile]]

    for (const source of sources) {
      const signed = dev(['jwt', '--sign', '{"sub":"x"}', ...source], undefined, { JWT_EMPTY: '' })

      expect(signed).toMatchObject({ code: 2, out: '', err: expect.stringContaining('empty') })

      const verified = dev(['jwt', SAMPLE, '--verify', ...source], undefined, { JWT_EMPTY: '' })

      expect(verified).toMatchObject({ code: 2, out: '', err: expect.stringContaining('empty') })
    }
  })

  test('--secret help points to --secret-env and --secret-file', () => {
    expect(dev(['jwt', '--help']).out).toMatch(/--secret <value> .*visible in ps.*--secret-env/)
  })
})

describe('dev ts', () => {
  test('converts an epoch in the given zone', () => {
    expect(dev(['ts', '1700000000', '--zone', 'Europe/Paris']).out).toContain('local     2023-11-14 23:13:20 +01:00\nutc       2023-11-14 22:13:20 UTC\n')
  })

  test('no value is now, and - reads stdin', () => {
    expect(JSON.parse(dev(['ts', '--json']).out)).toMatchObject({ kind: 'now' })
    expect(JSON.parse(dev(['ts', '-', '--json'], '1700000000\n').out)).toMatchObject({ kind: 'epoch-seconds', utc: '2023-11-14 22:13:20 UTC' })
  })

  test('a duration', () => {
    expect(JSON.parse(dev(['ts', '2h30m', '--json']).out)).toMatchObject({ kind: 'duration', seconds: 9000, human: '2h 30m' })
  })

  test('exit 1 on an unreadable value', () => {
    expect(dev(['ts', 'soon']).code).toBe(1)
  })
})

describe('dev id', () => {
  test('mints uuid (default), v7, ulid and hex, -n counts', () => {
    expect(dev(['id']).out).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/)
    expect(dev(['id', 'v7', '-n', '3']).out.trim().split('\n')).toHaveLength(3)
    expect(dev(['id', 'v7']).out).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    expect(dev(['id', 'ulid']).out).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}\n$/)
    expect(dev(['id', 'hex', '--bytes', '8']).out).toMatch(/^[0-9a-f]{16}\n$/)
    expect(JSON.parse(dev(['id', 'uuid', '-n', '2', '--json']).out)).toHaveLength(2)
    expect(dev(['id', '-n', '0']).code).toBe(2)
    expect(dev(['id', 'uuid', '--bytes', '8']).code).toBe(2)
  })
})

describe('dev enc and dec', () => {
  test('encodes and decodes b64, b64url, hex, url and html', () => {
    expect(dev(['enc', 'b64', 'hello']).out).toBe('aGVsbG8=\n')
    expect(dev(['enc', 'b64url'], 'hello').out).toBe('aGVsbG8\n')
    expect(dev(['enc', 'hex', 'hi']).out).toBe('6869\n')
    expect(dev(['enc', 'url', 'a b&c']).out).toBe('a%20b%26c\n')
    expect(dev(['enc', 'html', '<a "x">']).out).toBe('&lt;a &quot;x&quot;&gt;\n')

    expect(dev(['dec', 'b64', 'aGVsbG8']).out).toBe('hello')
    expect(dev(['dec', 'b64url'], 'aGVsbG8=\n').out).toBe('hello')
    expect(dev(['dec', 'hex', '6869']).out).toBe('hi')
    expect(dev(['dec', 'url', 'a%20b%26c']).out).toBe('a b&c')
    expect(dev(['dec', 'html', '&lt;a&gt;&#39;']).out).toBe('<a>\'')
    expect(JSON.parse(dev(['dec', 'b64', 'aGVsbG8=', '--json']).out)).toEqual({ encoding: 'b64', input: 'aGVsbG8=', output: 'hello' })
  })

  test('exit 1 on bad encoded input, 2 on usage errors', () => {
    expect(dev(['dec', 'b64', 'a$b']).code).toBe(1)
    expect(dev(['dec', 'hex', 'zz']).code).toBe(1)
    expect(dev(['dec', 'url', '%E0%A4%A']).code).toBe(1)
    expect(dev(['enc', 'b64']).code).toBe(2)
  })
})

describe('dev cron', () => {
  test('explains a cron schedule and computes upcoming runs', () => {
    const res = dev(['cron', '30 9 * * 1-5', '-n', '3', '--json'])

    expect(res.code).toBe(0)
    const data = JSON.parse(res.out) as { description: string, next: { iso: string }[] }

    expect(data.description).toContain('At 09:30')
    expect(data.next).toHaveLength(3)
    expect((JSON.parse(dev(['cron', '@daily', '--json']).out) as { normalized: string }).normalized).toBe('0 0 * * *')
    expect(dev(['cron', 'not a cron']).code).toBe(1)
  })
})

describe('dev convert', () => {
  test('converts between json, yaml and toml', () => {
    const yaml = dev(['convert', 'json', 'yaml'], '{"name":"app","port":8080}\n')

    expect(yaml.code).toBe(0)
    expect(yaml.out).toContain('name: app')

    const toml = dev(['convert', 'yaml', 'toml'], 'name: app\nserver:\n  port: 8080\n')

    expect(toml.code).toBe(0)
    expect(toml.out).toContain('name = "app"')
    expect(toml.out).toContain('[server]')
    expect(toml.out).toContain('port = 8080')

    const back = dev(['convert', 'toml', 'json', '--compact'], toml.out)

    expect(back.code).toBe(0)
    expect(JSON.parse(back.out)).toEqual({ name: 'app', server: { port: 8080 } })
  })
})

describe('dev url', () => {
  test('prints the parts and the decoded query', () => {
    const { out } = dev(['url', 'https://example.com:8443/a%20b?q=x%26y#top'])

    expect(out).toContain('hostname  example.com')
    expect(out).toContain('pathname  /a b')
    expect(out).toContain('?q        x&y')
  })

  test('reads stdin and --json, exit 1 on a bad URL', () => {
    expect(JSON.parse(dev(['url', '--json'], 'https://example.com/?a=1\n').out)).toMatchObject({ query: [{ key: 'a', value: '1' }] })
    expect(dev(['url', 'nope']).code).toBe(1)
  })
})

describe('dev hash', () => {
  test('stdin, "-" and a file give the known digests', () => {
    const dir = temp('dev-')

    writeFileSync(join(dir, 'abc.txt'), 'abc')

    expect(dev(['hash', 'sha256', join(dir, 'abc.txt')]).out).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n')
    expect(dev(['hash', 'sha256', '-'], 'abc').out).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n')
    expect(JSON.parse(dev(['hash', 'sha256', '-', '--json'], 'abc').out)).toEqual({
      algorithm: 'sha256',
      hash: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      bytes: 3,
    })
    expect(dev(['hash', 'sha1'], 'abc').out).toBe('a9993e364706816aba3e25717850c26c9cd0d89d\n')
    expect(JSON.parse(dev(['hash', 'md5', '--json'], 'abc').out)).toMatchObject({ hash: '900150983cd24fb0d6963f7d28e17f72' })
  })

  test('exit 1 on a missing file, 2 on an unknown algorithm or nothing to read', () => {
    expect(dev(['hash', 'sha256', '/nonexistent']).code).toBe(1)
    expect(dev(['hash', 'crc32']).code).toBe(2)
    expect(dev(['hash', 'sha256']).code).toBe(2)
    expect(dev(['hash', 'sha256', '-']).code).toBe(2)
  })
})

describe('dev hmac', () => {
  const expected = '88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b'

  test('computes hex and base64 HMAC from arg or stdin', () => {
    expect(dev(['hmac', 'sha256', 'secret', 'hello']).out).toBe(`${expected}\n`)
    expect(dev(['hmac', 'sha256', 'secret'], 'hello').out).toBe(`${expected}\n`)
    expect(dev(['hmac', 'sha256', 'secret', 'hello', '--encoding', 'base64']).out).toBe('iKqz7ejTrflNJquQ07r9SiCDBww7zOnAFO4EpEOEfAs=\n')
    expect(JSON.parse(dev(['hmac', 'sha256', 'secret', 'hello', '--json']).out)).toEqual({
      algorithm: 'sha256',
      encoding: 'hex',
      digest: expected,
    })
  })

  test('supports -, --secret-env and --secret-file, and masked TTY prompt', async () => {
    expect(dev(['hmac', 'sha256', '-', 'hello'], 'secret\n').out).toBe(`${expected}\n`)
    expect(dev(['hmac', 'sha256', '--secret-env', 'TEST_HMAC_SECRET'], 'hello', { TEST_HMAC_SECRET: 'secret' }).out).toBe(`${expected}\n`)

    const dir = temp('dev-hmac-')
    const keyFile = join(dir, 'secret.txt')

    writeFileSync(keyFile, 'secret\n')
    expect(dev(['hmac', 'sha256', '--secret-file', keyFile, 'hello']).out).toBe(`${expected}\n`)

    const { code, screen, raw } = await typedOnTerminal(['hmac', 'sha256', '-', 'hello'], 'the secret', 'typed_key_42')
    const ttyExpected = dev(['hmac', 'sha256', 'typed_key_42', 'hello']).out.trim()

    expect(code).toBe(0)
    expect(screen).toContain(ttyExpected)
    expect(raw).not.toContain('typed_key_42')
  })

  test('--verify strips webhook prefix, exits 0 on match and 1 on mismatch', () => {
    const ok = dev(['hmac', 'sha256', 'secret', 'hello', '--verify', `sha256=${expected}`])

    expect(ok.code).toBe(0)
    expect(ok.out).toContain('valid')

    const bad = dev(['hmac', 'sha256', 'secret', 'hello', '--verify', 'sha256=deadbeef', '--json'])

    expect(bad.code).toBe(1)
    expect(JSON.parse(bad.out)).toEqual({
      algorithm: 'sha256',
      encoding: 'hex',
      valid: false,
      expected: 'deadbeef',
      actual: expected,
    })
  })

  test('exit 1 on missing env/file, 2 on usage errors', () => {
    expect(dev(['hmac', 'sha256', '--secret-env', 'UNSET_HMAC_VAR_XYZ', 'hello']).code).toBe(1)
    expect(dev(['hmac', 'sha256', '--secret-file', '/nonexistent', 'hello']).code).toBe(1)
    expect(dev(['hmac', 'md5', 'secret', 'hello']).code).toBe(2)
    expect(dev(['hmac', 'sha256']).code).toBe(2)
    expect(dev(['hmac', 'sha256', '-'], 'piped').code).toBe(2)
  })
})

describe('dev cert', () => {
  test('inspects a single PEM cert from file or stdin, and chains', () => {
    const dir = temp('dev-cert-')
    const leafPath = join(dir, 'leaf.pem')
    const chainPath = join(dir, 'chain.pem')

    writeFileSync(leafPath, TEST_LEAF_PEM)
    writeFileSync(chainPath, `${TEST_LEAF_PEM}\n${TEST_CA_PEM}\n`)

    const single = dev(['cert', leafPath])

    expect(single.code).toBe(0)
    expect(single.out).toContain('CN=app.example.com')
    expect(single.out).toContain('DNS:app.example.com')
    expect(single.out).toContain('ec (prime256v1)')

    const singleJson = JSON.parse(dev(['cert', '--json'], TEST_LEAF_PEM).out) as { ca: boolean, sans: string[] }

    expect(singleJson.ca).toBe(false)
    expect(singleJson.sans).toContain('DNS:*.example.com')

    const chainJson = JSON.parse(dev(['cert', chainPath, '--json']).out) as { ca: boolean }[]

    expect(chainJson).toHaveLength(2)
    expect(chainJson[1]!.ca).toBe(true)

    const chainText = dev(['cert', chainPath])

    expect(chainText.out).toContain('certificate 1/2')
    expect(chainText.out).toContain('certificate 2/2')
  })

  test('exit 1 on invalid PEM or missing file, 2 with nothing given', () => {
    expect(dev(['cert', '/nonexistent.pem']).code).toBe(1)
    expect(dev(['cert'], 'not a pem').code).toBe(1)
    expect(dev(['cert']).code).toBe(2)
  })
})

describe('dev cidr', () => {
  test('prints IPv4 and IPv6 subnet info and --json', () => {
    const v4 = dev(['cidr', '192.168.1.42/24'])

    expect(v4.code).toBe(0)
    expect(v4.out).toContain('network     192.168.1.0')
    expect(v4.out).toContain('broadcast   192.168.1.255')
    expect(v4.out).toContain('netmask     255.255.255.0')
    expect(v4.out).toContain('usable      254')

    const v6 = JSON.parse(dev(['cidr', '2001:db8::1/64', '--json']).out) as { version: number, network: string, total: string }

    expect(v6).toMatchObject({ version: 6, network: '2001:db8::', total: '18446744073709551616' })
  })

  test('--contains exits 0 when inside, 1 when outside, 2 on invalid IP', () => {
    expect(dev(['cidr', '10.0.0.0/8', '--contains', '10.1.2.3']).code).toBe(0)
    expect(dev(['cidr', '10.0.0.0/8', '--contains', '11.0.0.1']).code).toBe(1)
    expect(JSON.parse(dev(['cidr', '10.0.0.0/8', '--contains', '10.1.2.3', '--json']).out)).toEqual({
      cidr: '10.0.0.0/8',
      version: 4,
      ip: '10.1.2.3',
      contained: true,
    })
    expect(dev(['cidr', '10.0.0.0/8', '--contains', 'not-an-ip']).code).toBe(2)
    expect(dev(['cidr', 'not-a-cidr']).code).toBe(1)
  })
})

describe('dev regex', () => {
  test('matches with flags, literals, stdin and capture groups', () => {
    const res = dev(['regex', '(?<year>\\d{4})-(?<month>\\d{2})', '2026-12'])

    expect(res.code).toBe(0)
    expect(res.out).toContain('#1 [0..7]')
    expect(res.out).toContain('$1')
    expect(res.out).toContain('year')

    const literal = JSON.parse(dev(['regex', '/foo/gi', '--json'], 'FOO bar foo').out) as { matched: boolean, count: number }

    expect(literal).toMatchObject({ matched: true, count: 2 })

    const flagged = JSON.parse(dev(['regex', 'foo', 'FOO bar foo', '-f', 'i', '--json']).out) as { count: number }

    expect(flagged.count).toBe(1)
  })

  test('exits 1 on no match and 2 on invalid regex or missing text', () => {
    const miss = dev(['regex', 'xyz', 'abc', '--json'])

    expect(miss.code).toBe(1)
    expect(JSON.parse(miss.out)).toMatchObject({ matched: false, count: 0, matches: [] })
    expect(dev(['regex', '[unclosed', 'abc']).code).toBe(2)
    expect(dev(['regex', 'abc']).code).toBe(2)
  })
})

describe('dev color', () => {
  test('converts hex, rgb, hsl and oklch and supports --json', () => {
    const res = dev(['color', '#3b82f6'])

    expect(res.code).toBe(0)
    expect(res.out).toContain('hex        #3b82f6')
    expect(res.out).toContain('rgb        rgb(59, 130, 246)')
    expect(res.out).toContain('hsl        hsl(217.2, 91.2%, 59.8%)')
    expect(res.out).toContain('oklch      oklch(')

    const fromModernRgb = JSON.parse(dev(['color', 'rgb(255 0 0 / 50%)', '--json']).out) as { hex: string, rgb: string }

    expect(fromModernRgb.hex).toBe('#ff000080')
    expect(fromModernRgb.rgb).toBe('rgba(255, 0, 0, 0.5)')
  })

  test('--against computes WCAG 2.1 contrast and --fail-below sets exit code', () => {
    const pass = dev(['color', '#000000', '--against', '#ffffff', '--fail-below', '7'])

    expect(pass.code).toBe(0)
    expect(pass.out).toContain('21.00:1')
    expect(pass.out).toContain('AA pass (4.5)')
    expect(pass.out).toContain('AAA pass (7.0)')

    const fail = dev(['color', '#949494', '--against', '#ffffff', '--fail-below', '4.5', '--json'])

    expect(fail.code).toBe(1)
    expect(JSON.parse(fail.out)).toMatchObject({
      hex: '#949494',
      contrast: {
        against: '#ffffff',
        aa: { normal: false, large: true },
        aaa: { normal: false, large: false },
      },
    })
  })

  test('exits 2 on invalid color or usage errors', () => {
    expect(dev(['color', 'not-a-color']).code).toBe(2)
    expect(dev(['color', '#fff', '--against', 'nope']).code).toBe(2)
    expect(dev(['color', '#fff', '--fail-below', '4.5']).code).toBe(2)
    expect(dev(['color', '#fff', '--against', '#000', '--fail-below', '99']).code).toBe(2)
    expect(dev(['color']).code).toBe(2)
  })
})

describe('dev semver', () => {
  test('checks range satisfaction with exit codes 0 and 1', () => {
    const ok = dev(['semver', '1.2.3', '^1.0.0'])

    expect(ok.code).toBe(0)
    expect(ok.out).toContain('satisfies  yes')

    const no = dev(['semver', '2.0.0', '^1.0.0', '--json'])

    expect(no.code).toBe(1)
    expect(JSON.parse(no.out)).toEqual({ version: '2.0.0', range: '^1.0.0', satisfies: false })

    expect(dev(['semver', '1.2.5', '~1.2.0']).code).toBe(0)
    expect(dev(['semver', '1.5.0', '>=1.0.0 <2.0.0']).code).toBe(0)
    expect(dev(['semver', '1.2.9', '1.2.x']).code).toBe(0)
    expect(dev(['semver', '2.5.0', '^1.0.0 || ^2.0.0']).code).toBe(0)
  })

  test('supports --bump, --compare and --sort with --json', () => {
    expect(dev(['semver', '--bump', 'patch', '1.2.3']).out).toBe('1.2.4\n')
    expect(dev(['semver', '--bump', 'minor', '1.2.3']).out).toBe('1.3.0\n')
    expect(dev(['semver', '--bump', 'major', '1.2.3']).out).toBe('2.0.0\n')
    expect(dev(['semver', '--bump', 'prerelease', '--preid', 'alpha', '1.2.3']).out).toBe('1.2.4-alpha.0\n')
    expect(JSON.parse(dev(['semver', '--bump', 'minor', '1.2.3', '--json']).out)).toEqual({
      from: '1.2.3',
      release: 'minor',
      to: '1.3.0',
    })

    const cmp = dev(['semver', '--compare', '1.2.3', '1.10.0'])

    expect(cmp.code).toBe(0)
    expect(cmp.out).toContain('1.2.3 < 1.10.0')
    expect(cmp.out).toContain('-1')
    expect(JSON.parse(dev(['semver', '--compare', '1.2.3', '1.2.3', '--json']).out)).toEqual({
      left: '1.2.3',
      right: '1.2.3',
      order: 0,
      symbol: '=',
    })

    expect(dev(['semver', '--sort', '1.10.0', '1.2.0', '2.0.0-alpha.1']).out).toBe('1.2.0\n1.10.0\n2.0.0-alpha.1\n')
    expect(JSON.parse(dev(['semver', '--sort', '--desc', '1.10.0', '1.2.0', '2.0.0-alpha.1', '--json']).out)).toEqual([
      '2.0.0-alpha.1',
      '1.10.0',
      '1.2.0',
    ])
  })

  test('exits 2 on invalid semver, invalid range or usage errors', () => {
    expect(dev(['semver', 'nope', '^1.0.0']).code).toBe(2)
    expect(dev(['semver', '1.2.3', 'bad-range']).code).toBe(2)
    expect(dev(['semver', '--bump', 'big', '1.2.3']).code).toBe(2)
    expect(dev(['semver', '--compare', '1.2.3']).code).toBe(2)
    expect(dev(['semver']).code).toBe(2)
  })
})

describe('dev --help', () => {
  test('groups commands under clear headings', () => {
    const { code, out } = dev(['--help'])

    expect(code).toBe(0)
    expect(out).toContain('Crypto & Auth:')
    expect(out).toContain('Encoding & Data:')
    expect(out).toContain('Time:')
    expect(out).toContain('Network & Text:')
    expect(out).toContain('Shell:')
  })
})

describe('dev __complete', () => {
  test('lists the commands and a command\'s values', () => {
    const commands = dev(['__complete', '']).out

    expect(commands).toContain('password')
    expect(commands).toContain('hmac')
    expect(commands).toContain('cert')
    expect(commands).toContain('cidr')
    expect(commands).toContain('regex')
    expect(commands).toContain('color')
    expect(commands).toContain('semver')
    expect(dev(['__complete', 'password', '']).out).toBe('16\n24\n32\n48\n64\n')
    expect(dev(['__complete', 'password', '16', '']).out).toContain('hex\thexadecimal')
    expect(dev(['__complete', 'hash', '']).out).toContain('sha256')
    expect(dev(['__complete', 'hmac', '']).out).toContain('sha256')
  })
})
