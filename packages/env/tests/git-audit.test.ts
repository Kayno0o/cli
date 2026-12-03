import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { $ } from 'bun'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { isPlaceholderValue, scanDiff } from '../src/git-audit'

const CLI = new URL('../src/ev.ts', import.meta.url).pathname
const GITHUB = `ghp_${'Ab1'.repeat(12)}`
const OPENAI = `sk-${'q'.repeat(40)}`
const AWS_KEY = `AKIA${'A1B2'.repeat(4)}`
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nzzzzbodyzzzz\n-----END RSA PRIVATE KEY-----'
const RAW_PASSWORD = 'hunter2-never-printed'
const RAW_SALT = 'my-real-salt'
const GIT_ENV = {
  ...process.env,
  NO_COLOR: '1',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ev-git-audit-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function ev(args: string[], cwd = dir) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: GIT_ENV })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

async function initRepo(cwd = dir) {
  await $`git init -q -b main`.cwd(cwd).env(GIT_ENV).quiet()
}

async function write(name: string, text: string, cwd = dir) {
  await mkdir(join(cwd, name, '..'), { recursive: true })
  await writeFile(join(cwd, name), text)
}

async function commitAll(message: string, cwd = dir): Promise<string> {
  await $`git add -A`.cwd(cwd).env(GIT_ENV).quiet()
  await $`git commit -q -m ${message}`.cwd(cwd).env(GIT_ENV).quiet()

  return (await $`git rev-parse --short HEAD`.cwd(cwd).env(GIT_ENV).quiet().text()).trim()
}

describe('isPlaceholderValue', () => {
  test('treats templates, placeholder words, flags, and env lookups as placeholders', () => {
    for (const value of [
      '',
      'changeme',
      'CHANGE_ME',
      'replace-me',
      'your-api-key-here',
      'YOUR_SECRET',
      '<your-token>',
      // eslint-disable-next-line no-template-curly-in-string
      '${DB_PASSWORD}',
      '$API_KEY',
      '{{SECRET}}',
      '%API_KEY%',
      '/run/secrets/db',
      '[REDACTED]',
      'xxxx',
      '****',
      'example-secret',
      'dummy',
      'placeholder',
      'TODO',
      'password',
      'process.env.API_KEY',
      'Bun.env.DB_PASSWORD',
    ])
      expect(isPlaceholderValue(value)).toBe(true)
  })

  test('does not dismiss real secret values', () => {
    for (const value of [RAW_PASSWORD, RAW_SALT, 's3cr3t-p@ssw0rd', 'password123', 'my_secret_123', GITHUB, OPENAI])
      expect(isPlaceholderValue(value)).toBe(false)
  })
})

describe('scanDiff', () => {
  test('tracks file names and added line numbers across hunks, ignoring deleted lines and placeholders', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,2 +20,3 @@',
      `-const old = "${GITHUB}"`,
      '+const ok = process.env.API_KEY',
      '+ ++ not a file header',
      `+const token = "${OPENAI}"`,
      'diff --git a/.env b/.env',
      '--- /dev/null',
      '+++ b/.env',
      '@@ -0,0 +1,6 @@',
      '+PORT=3000',
      '+DB_PASSWORD=changeme',
      // eslint-disable-next-line no-template-curly-in-string
      '+DATABASE_URL=postgres://user:${DB_PASS}@localhost/db',
      `+APP_SALT="${RAW_SALT}" # prod`,
      `+AWS_ACCESS_KEY_ID=${AWS_KEY}`,
      '+SESSION_DRIVER=redis',
      '',
    ].join('\n')

    const findings = scanDiff(diff)

    expect(findings).toEqual([
      { file: 'src/a.ts', line: 22, kind: 'API key', value: 'sk-***(43)' },
      { file: '.env', line: 4, kind: 'env secret (APP_SALT)', value: 'my-***(12)' },
      { file: '.env', line: 5, kind: 'AWS access key', value: 'AKI***(20)' },
    ])
  })

  test('reports a multiline PEM private key once at its first added line', () => {
    const diff = [
      'diff --git a/key.pem b/key.pem',
      '--- /dev/null',
      '+++ b/key.pem',
      '@@ -0,0 +1,4 @@',
      ...PEM.split('\n').map(line => `+${line}`),
      '',
    ].join('\n')

    expect(scanDiff(diff)).toEqual([
      { file: 'key.pem', line: 1, kind: 'private key', value: '*** private key redacted ***' },
    ])
  })
})

describe('ev audit --staged', () => {
  test('exits 0 when staged changes are clean, with plain and --json output', async () => {
    await initRepo()
    await write('src/app.ts', 'export const port = 3000\n')
    await $`git add src/app.ts`.cwd(dir).env(GIT_ENV).quiet()

    expect(ev(['audit', '--staged'])).toEqual({ code: 0, out: 'no secrets found in staged changes\n', err: '' })
    expect(ev(['audit', '--staged', '--json'])).toEqual({ code: 0, out: `${JSON.stringify({ findings: [] }, null, 2)}\n`, err: '' })
  })

  test('reports leaked secrets as file:line: kind with masked values, never raw secrets, and exits 1', async () => {
    await initRepo()
    await write('src/config.ts', `const ok = 1\nconst gh = "${GITHUB}"\n`)
    await write('.env', `DB_PASSWORD=${RAW_PASSWORD}\nAPP_SALT=${RAW_SALT}\nDATABASE_URL=postgres://app:mysecret99@db/app\n`)
    await $`git add -A`.cwd(dir).env(GIT_ENV).quiet()

    const plain = ev(['audit', '--staged'])

    expect(plain.code).toBe(1)
    expect(plain.out).toContain('.env:1: password (hun***(21))')
    expect(plain.out).toContain('.env:2: env secret (APP_SALT) (my-***(12))')
    expect(plain.out).toContain('.env:3: URL password (***)')
    expect(plain.out).toContain('src/config.ts:2: GitHub token (ghp***(40))')
    expect(plain.out + plain.err).not.toContain(GITHUB)
    expect(plain.out + plain.err).not.toContain(RAW_PASSWORD)
    expect(plain.out + plain.err).not.toContain(RAW_SALT)
    expect(plain.out + plain.err).not.toContain('mysecret99')

    const jsonRes = ev(['audit', '--staged', '--json'])

    expect(jsonRes.code).toBe(1)
    expect(jsonRes.out).not.toContain(GITHUB)
    expect(jsonRes.out).not.toContain(RAW_PASSWORD)
    expect(jsonRes.out).not.toContain(RAW_SALT)
    expect(jsonRes.out).not.toContain('mysecret99')

    const parsed = JSON.parse(jsonRes.out) as { findings: { file: string, line: number, kind: string, value: string }[] }

    expect(parsed.findings).toEqual([
      { file: '.env', line: 1, kind: 'password', value: 'hun***(21)' },
      { file: '.env', line: 2, kind: 'env secret (APP_SALT)', value: 'my-***(12)' },
      { file: '.env', line: 3, kind: 'URL password', value: '***' },
      { file: 'src/config.ts', line: 2, kind: 'GitHub token', value: 'ghp***(40)' },
    ])
  })

  test('ignores deleted secret lines and placeholder values', async () => {
    await initRepo()
    await write('config.env', `GITHUB_TOKEN=${GITHUB}\nDB_PASSWORD=${RAW_PASSWORD}\n`)
    await commitAll('initial')

    await write('config.env', [
      'GITHUB_TOKEN=<your-github-token>',
      'DB_PASSWORD=changeme',
      // eslint-disable-next-line no-template-curly-in-string
      'API_KEY=${API_KEY}',
      'SECRET_KEY=your_secret_here',
      'DATABASE_URL=postgres://user:changeme@localhost/db',
      '',
    ].join('\n'))
    await $`git add config.env`.cwd(dir).env(GIT_ENV).quiet()

    expect(ev(['audit', '--staged']).code).toBe(0)
  })

  test('exits 2 outside a git repository and on conflicting flags', () => {
    expect(ev(['audit', '--staged']).code).toBe(2)
    expect(ev(['audit', '--staged', '--fix']).code).toBe(2)
    expect(ev(['audit', '--staged', '--git']).code).toBe(2)
  })
})

describe('ev audit --git', () => {
  test('scans all commits when fewer than 20 exist, reports short commit hash and masked value, supports --json', async () => {
    await initRepo()
    await write('a.ts', `export const token = "${GITHUB}"\n`)

    const first = await commitAll('add token')

    await write('b.ts', 'export const ok = true\n')
    await commitAll('clean commit')

    const plain = ev(['audit', '--git'])

    expect(plain.code).toBe(1)
    expect(plain.out).toBe(`${first} a.ts:1: GitHub token (ghp***(40))\n`)
    expect(plain.out + plain.err).not.toContain(GITHUB)

    const jsonRes = ev(['audit', '--git', '--json'])

    expect(jsonRes.code).toBe(1)
    expect(jsonRes.out).not.toContain(GITHUB)
    expect(JSON.parse(jsonRes.out)).toEqual({
      range: 'HEAD',
      findings: [{ commit: first, file: 'a.ts', line: 1, kind: 'GitHub token', value: 'ghp***(40)' }],
    })
  })

  test('defaults to HEAD~20..HEAD when more than 20 commits exist', async () => {
    await initRepo()
    await write('old.ts', `export const old = "${GITHUB}"\n`)
    await commitAll('commit 0 with old secret')

    for (let i = 1; i <= 21; i++) {
      await write('counter.txt', `${i}\n`)
      await commitAll(`commit ${i}`)
    }

    const clean = ev(['audit', '--git', '--json'])

    expect(clean.code).toBe(0)
    expect(JSON.parse(clean.out)).toEqual({ range: 'HEAD~20..HEAD', findings: [] })

    await write('recent.ts', `export const recent = "${OPENAI}"\n`)

    const latest = await commitAll('commit 22 with recent secret')
    const found = ev(['audit', '--git'])

    expect(found.code).toBe(1)
    expect(found.out).toBe(`${latest} recent.ts:1: API key (sk-***(43))\n`)
    expect(found.out + found.err).not.toContain(OPENAI)
  })

  test('supports explicit ranges (--git a..b, --git=a..b) and single commits, and ignores deleted secret lines', async () => {
    await initRepo()
    await write('old.ts', `export const a = "${GITHUB}"\n`)

    const c1 = await commitAll('c1')

    await write('old.ts', 'export const a = "placeholder"\n')

    const c2 = await commitAll('c2 removes secret')

    await write('new.env', `DB_PASSWORD=${RAW_PASSWORD}\n`)

    const c3 = await commitAll('c3 adds password')

    expect(ev(['audit', '--git', `${c1}..${c2}`]).code).toBe(0)

    const rangeOut = ev(['audit', '--git', `${c2}..${c3}`])

    expect(rangeOut.code).toBe(1)
    expect(rangeOut.out).toBe(`${c3} new.env:1: password (hun***(21))\n`)
    expect(rangeOut.out).not.toContain(RAW_PASSWORD)

    const eqRange = ev(['audit', `--git=${c2}..${c3}`, '--json'])

    expect(eqRange.code).toBe(1)
    expect(JSON.parse(eqRange.out)).toEqual({
      range: `${c2}..${c3}`,
      findings: [{ commit: c3, file: 'new.env', line: 1, kind: 'password', value: 'hun***(21)' }],
    })

    const single = ev(['audit', '--git', c1])

    expect(single.code).toBe(1)
    expect(single.out).toBe(`${c1} old.ts:1: GitHub token (ghp***(40))\n`)
    expect(ev(['audit', '--git', c2]).code).toBe(0)
  })

  test('exits 2 on non-git folder, repo without commits, invalid range, or option-like range', async () => {
    expect(ev(['audit', '--git']).code).toBe(2)

    await initRepo()
    expect(ev(['audit', '--git']).code).toBe(2)

    await write('a.txt', 'ok\n')
    await commitAll('init')

    expect(ev(['audit', '--git', 'no-such-ref..HEAD']).code).toBe(2)
    expect(ev(['audit', '--git=--all']).code).toBe(2)
  })
})

describe('ev audit CLI contract', () => {
  test('--help exits 0 and states exit codes, unknown options exit 2', () => {
    const help = ev(['audit', '--help'])

    expect(help.code).toBe(0)
    expect(help.out).toMatch(/^(?:Exits(?::| (?:0 |with ))|Exit codes:)/m)
    expect(ev(['audit', '--no-such-option-for-the-exit-test']).code).toBe(2)
    expect(ev(['audit', '--git', '--no-such-option-for-the-exit-test']).code).toBe(2)
  })
})
