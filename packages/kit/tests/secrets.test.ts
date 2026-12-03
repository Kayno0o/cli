import { describe, expect, test } from 'bun:test'
import { isSecretName, MASK, maskEnviron, maskText, maskValue } from '../src/secrets'

describe('isSecretName', () => {
  test('is true for the spellings of a secret, in any case or style', () => {
    for (const name of ['API_TOKEN', 'client_secret', 'DB_PASSWORD', 'PGPASSWORD', 'DB_PASSWD', 'DB_PASS', 'SMTP_PWD', 'AUTH', 'SALT', 'COOKIE', 'CREDENTIALS', 'STRIPE_KEY', 'apiKey', 'APIKey', 'PRIVATE_PEM', 'SENTRY_DSN', 'session_id', 'ssn', 'iban', 'cvv', 'jwt', 'PGPASS', 'DBPASS', 'pgPass', 'GPG_PASSPHRASE', 'AUTHORIZATION', 'sessionid', 'PHPSESSID', 'connectionString'])
      expect(isSecretName(name)).toBe(true)
  })

  test('is false for names that only contain the letters', () => {
    for (const name of ['PORT', 'compass', 'COMPASS_URL', 'BYPASS_CACHE', 'passenger', 'author', 'keyword', 'created_at', 'footprint', 'hashtag', 'id'])
      expect(isSecretName(name)).toBe(false)
  })
})

describe('maskText', () => {
  test('masks PEM private keys and URL passwords', () => {
    expect(maskText('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----')).toBe(MASK)
    expect(maskText('-----BEGIN PRIVATE KEY-----\ntruncated')).toBe(MASK)
    expect(maskText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----\nafter')).toBe(`${MASK}\nafter`)
    expect(maskText('postgres://user:s3cr3t@db.local:5432/app')).toBe(`postgres://user:${MASK}@db.local:5432/app`)
    expect(maskText('https://:token123@git.example.com/org/repo.git')).toBe(`https://:${MASK}@git.example.com/org/repo.git`)
    expect(maskText('https://example.com:8080/path')).toBe('https://example.com:8080/path')
  })

  test('masks well-known token prefixes, JWTs, AWS keys and Bearer tokens', () => {
    const tokens = [
      `ghp_${'a'.repeat(36)}`,
      `gho_${'b'.repeat(20)}`,
      `ghu_${'c'.repeat(20)}`,
      `ghs_${'d'.repeat(20)}`,
      `ghr_${'e'.repeat(20)}`,
      `github_pat_${'f'.repeat(24)}`,
      `glpat-${'a'.repeat(20)}`,
      `glrt-${'a'.repeat(20)}`,
      `gldt-${'a'.repeat(20)}`,
      `glptt-${'a'.repeat(20)}`,
      `sk-${'a'.repeat(24)}`,
      `xoxb-${'1'.repeat(16)}`,
      `xoxp-${'1'.repeat(16)}`,
      `npm_${'A'.repeat(30)}`,
      `sk_live_${'1'.repeat(16)}`,
      `rk_test_${'1'.repeat(16)}`,
      `whsec_${'a'.repeat(24)}`,
      `hf_${'A'.repeat(32)}`,
      `AIza${'A'.repeat(35)}`,
      `SG.${'a'.repeat(22)}.${'b'.repeat(22)}`,
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature123',
      'AKIAIOSFODNN7EXAMPLE',
      'ASIAIOSFODNN7EXAMPLE',
      'Bearer abcdef1234567890ghij',
    ]

    for (const token of tokens)
      expect(maskText(`val=${token} ok`)).toBe(`val=${MASK} ok`)
  })

  test('masks genuine mixed-case opaque tokens while keeping UUIDs, git SHAs and Docker container IDs intact', () => {
    expect(maskText('tok=aB3dE6fG9hI2jK5lM8nO1pQ4rS7tU0vW')).toBe(`tok=${MASK}`)

    const safe = [
      'uuid=550e8400-e29b-41d4-a716-446655440000',
      'uuid_upper=550E8400-E29B-41D4-A716-446655440000',
      'uuid_mixed=550e8400-E29B-41d4-A716-446655440000',
      'commit=a1b2c3d4e5f678901234567890abcdef12345678',
      'commit_upper=A1B2C3D4E5F678901234567890ABCDEF12345678',
      'container=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    ]

    for (const line of safe)
      expect(maskText(line)).toBe(line)
  })

  test('masks email:password and user:app-password pairs while leaving SSH paths, ports and plain emails alone', () => {
    expect(maskText('me@example.com:abcd efgh ijkl mnop,other@example.com:qrst uvwx yzab cdef')).toBe(`me@example.com:${MASK},other@example.com:${MASK}`)
    expect(maskText('me@example.com:abcdefghijklmnop')).toBe(`me@example.com:${MASK}`)
    expect(maskText('connect alice:abcd efgh ijkl mnop ok')).toBe(`connect alice:${MASK} ok`)

    for (const line of [
      'me@example.com',
      'git@github.com:kaynooo/cli.git',
      'deploy@host.example.com:/var/www/app',
      'deploy@host.example.com:~/app',
      'postgres://user@host.example.com:5432/db',
      'Contact me@example.com: we will reply soon',
      'web:8080,db:5432',
      'would not give this file back as it is',
      'scp me@host.com:backup.tar.gz .',
      'rsync -a deploy@host.example.com:data ./out',
      'sftp bob@files.example.com:reports',
    ])
      expect(maskText(line)).toBe(line)

    expect(maskText('login me@example.com:report.pdf2x failed')).toBe(`login me@example.com:${MASK} failed`)
  })
})

describe('maskValue and maskEnviron', () => {
  test('masks secret names wholly (except empty values) and delegates plain names to maskText', () => {
    expect(maskValue('DB_PASSWORD', 'hunter2')).toBe(MASK)
    expect(maskValue('EMPTY_TOKEN', '')).toBe('')
    expect(maskValue('DATABASE_URL', 'postgres://user:pass@localhost/db')).toBe(`postgres://user:${MASK}@localhost/db`)
    expect(maskValue('PATH', '/usr/bin:/bin')).toBe('/usr/bin:/bin')
    expect(maskEnviron([['HOME', '/home/u'], ['API_KEY', 'secret'], ['COMMIT', 'a1b2c3d4e5f678901234567890abcdef12345678']])).toEqual([
      ['HOME', '/home/u'],
      ['API_KEY', MASK],
      ['COMMIT', 'a1b2c3d4e5f678901234567890abcdef12345678'],
    ])
  })

  test('masks user:password pairs under account/login keys and bare Gmail app passwords, keeping plain settings shown', () => {
    expect(isSecretName('GMAIL_ACCOUNTS')).toBe(false)
    expect(isSecretName('SMTP_LOGINS')).toBe(false)
    expect(maskValue('GMAIL_ACCOUNTS', 'me@example.com:abcd efgh ijkl mnop,other@example.com:qrst uvwx yzab cdef')).toBe(`me@example.com:${MASK},other@example.com:${MASK}`)
    expect(maskValue('SMTP_LOGINS', 'alice:hunter22,bob:s3cr3tPass')).toBe(`alice:${MASK},bob:${MASK}`)
    expect(maskValue('GMAIL_APP', 'abcd efgh ijkl mnop')).toBe(MASK)
    expect(maskValue('GMAIL_ACCOUNTS', 'me@example.com')).toBe('me@example.com')
    expect(maskValue('SMTP_LOGINS', 'alice,bob')).toBe('alice,bob')
  })
})
