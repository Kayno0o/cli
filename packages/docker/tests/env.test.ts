import { knownSecrets } from '@kaynooo/cli-env/mask'
import { capture } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { dcEnv, formatEnvTable, maskEnvEntries, parseInspectEnv } from '../src/env'

describe('parseInspectEnv', () => {
  test('parses JSON array of KEY=VALUE strings and preserves = inside values', () => {
    const raw = JSON.stringify([
      'NODE_ENV=production',
      'DATABASE_URL=postgres://app:pass@db:5432/app?sslmode=require&pool=5',
      'BASE64_DATA=YWJj==',
      'EMPTY=',
      'BARE_KEY',
    ])

    expect(parseInspectEnv(raw)).toEqual([
      ['NODE_ENV', 'production'],
      ['DATABASE_URL', 'postgres://app:pass@db:5432/app?sslmode=require&pool=5'],
      ['BASE64_DATA', 'YWJj=='],
      ['EMPTY', ''],
      ['BARE_KEY', ''],
    ])
  })

  test('returns empty list for null, empty string, or empty array', () => {
    expect(parseInspectEnv('')).toEqual([])
    expect(parseInspectEnv('null\n')).toEqual([])
    expect(parseInspectEnv('[]')).toEqual([])
  })
})

describe('maskEnvEntries', () => {
  test('masks secret keys, embedded URL passwords, tokens, and PEM keys while keeping plain settings intact', () => {
    const entries = maskEnvEntries([
      ['PORT', '3000'],
      ['APP_ENV', 'production'],
      ['DB_PASSWORD', 'supersecret123'],
      ['API_KEY', 'my-api-key-value-999'],
      ['DATABASE_URL', 'postgres://app:hunter2pass@db:5432/app'],
      ['GITHUB_REF_VAR', 'ghp_1234567890abcdefghij1234567890'],
      ['CERT_DATA', '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADAN\n-----END PRIVATE KEY-----'],
      ['EMPTY_SECRET', ''],
    ])

    // Sorted alphabetically by key.
    expect(entries.map(e => e.key)).toEqual([
      'API_KEY',
      'APP_ENV',
      'CERT_DATA',
      'DATABASE_URL',
      'DB_PASSWORD',
      'EMPTY_SECRET',
      'GITHUB_REF_VAR',
      'PORT',
    ])

    const byKey = new Map(entries.map(e => [e.key, e]))

    expect(byKey.get('APP_ENV')).toEqual({ key: 'APP_ENV', value: 'production', masked: false })
    expect(byKey.get('PORT')).toEqual({ key: 'PORT', value: '3000', masked: false })
    expect(byKey.get('EMPTY_SECRET')).toEqual({ key: 'EMPTY_SECRET', value: '', masked: false })

    expect(byKey.get('DB_PASSWORD')?.masked).toBe(true)
    expect(byKey.get('DB_PASSWORD')?.value).not.toContain('supersecret123')

    expect(byKey.get('API_KEY')?.masked).toBe(true)
    expect(byKey.get('API_KEY')?.value).not.toContain('my-api-key-value-999')

    expect(byKey.get('DATABASE_URL')?.masked).toBe(true)
    expect(byKey.get('DATABASE_URL')?.value).toBe('postgres://app:***@db:5432/app')

    expect(byKey.get('GITHUB_REF_VAR')?.masked).toBe(true)
    expect(byKey.get('GITHUB_REF_VAR')?.value).not.toContain('1234567890abcdefghij')

    expect(byKey.get('CERT_DATA')?.masked).toBe(true)
    expect(byKey.get('CERT_DATA')?.value).not.toContain('MIIEvAIBADAN')
  })

  test('masks known .env secrets even under unrelated key names', () => {
    const known = knownSecrets([['UPSTREAM_PASS', 'zq81vkw0pLm']])
    const entries = maskEnvEntries([['CUSTOM_CONFIG', 'prefix-zq81vkw0pLm-suffix']], { known })

    expect(entries[0]?.masked).toBe(true)
    expect(entries[0]?.value).not.toContain('zq81vkw0pLm')
  })

  test('filters by key regex without matching against values', () => {
    const entries = maskEnvEntries([
      ['DB_HOST', 'postgres'],
      ['DB_PASSWORD', 'secretvalue123'],
      ['APP_NAME', 'db-viewer'],
    ], { grep: /^db_/i })

    expect(entries.map(e => e.key)).toEqual(['DB_HOST', 'DB_PASSWORD'])
    expect(entries[0]).toEqual({ key: 'DB_HOST', value: 'postgres', masked: false })
    expect(entries[1]?.masked).toBe(true)
  })
})

describe('formatEnvTable', () => {
  test('renders key and value columns', () => {
    const out = formatEnvTable([
      { key: 'APP_ENV', value: 'production', masked: false },
      { key: 'DB_PASSWORD', value: 'sup***(14)', masked: true },
    ], { isTTY: false })

    expect(out).toContain('APP_ENV')
    expect(out).toContain('production')
    expect(out).toContain('DB_PASSWORD')
    expect(out).toContain('sup***(14)')
  })
})

describe('dcEnv argument validation', () => {
  test('requires a service name and refuses invalid --grep or --raw', async () => {
    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(capture(async () => dcEnv([]))).rejects.toThrow('missing <service>')
    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(capture(async () => dcEnv(['api', '--grep', '[unclosed']))).rejects.toThrow('--grep takes a regex')
    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(capture(async () => dcEnv(['api', '--raw']))).rejects.toThrow()
  })
})
