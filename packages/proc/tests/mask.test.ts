import { expect, test } from 'bun:test'
import { MASK, maskArgs, maskEnviron, maskText, maskValue } from '../src/mask'

test('a secret-looking name masks the whole value', () => {
  expect(maskValue('DB_PASSWORD', 'hunter2')).toBe(MASK)
  expect(maskValue('GITHUB_TOKEN', 'x')).toBe(MASK)
  expect(maskValue('PATH', '/usr/bin:/bin')).toBe('/usr/bin:/bin')
  expect(maskValue('EMPTY_TOKEN', '')).toBe('')
})

test('a secret shape is masked whatever the name', () => {
  expect(maskValue('DATABASE_URL', 'postgres://user:s3cr3t@db:5432/app')).toBe('postgres://user:***@db:5432/app')
  expect(maskValue('NOTE', `use ghp_${'a'.repeat(30)} here`)).toBe('use *** here')
  expect(maskValue('X', `eyJhbGciOi.eyJzdWIiOi.abcdef`)).toBe('***')
  expect(maskText('-----BEGIN RSA PRIVATE KEY-----\nabc')).toBe('***')
  expect(maskText('token AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 end')).toBe('token *** end')
})

test('maskEnviron keeps names and plain values', () => {
  expect(maskEnviron([['HOME', '/home/kay'], ['API_KEY', 'abc']])).toEqual([['HOME', '/home/kay'], ['API_KEY', '***']])
})

test('maskArgs masks the password of sshpass and a mysql style -psecret, but not a port flag', () => {
  expect(maskArgs(['sshpass', '-p', 'hunter2', 'ssh', 'host'])).toEqual(['sshpass', '-p', '***', 'ssh', 'host'])
  expect(maskArgs(['/usr/bin/mysql', '-uroot', '-phunter2', 'db'])).toEqual(['/usr/bin/mysql', '-uroot', '-p***', 'db'])
  expect(maskArgs(['ssh', '-p', '22', 'host'])).toEqual(['ssh', '-p', '22', 'host'])
})

test('does not mask UUIDs, 40-char git SHAs, or 64-char Docker container IDs in argv or env', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000'
  const mixedUuid = '550E8400-e29b-41d4-A716-446655440000'
  const gitSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4'
  const mixedSha = 'A1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4'
  const containerId = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  const realOpaque = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'

  expect(maskText(uuid)).toBe(uuid)
  expect(maskText(mixedUuid)).toBe(mixedUuid)
  expect(maskText(gitSha)).toBe(gitSha)
  expect(maskText(mixedSha)).toBe(mixedSha)
  expect(maskText(containerId)).toBe(containerId)
  expect(maskText(realOpaque)).toBe(MASK)

  expect(maskArgs([
    'docker',
    'inspect',
    containerId,
    `--request-id=${uuid}`,
    `--commit=${gitSha}`,
    `BUILD_SHA=${mixedSha}`,
    `--token=${uuid}`,
    `API_KEY=${containerId}`,
    `--opaque=${realOpaque}`,
  ])).toEqual([
    'docker',
    'inspect',
    containerId,
    `--request-id=${uuid}`,
    `--commit=${gitSha}`,
    `BUILD_SHA=${mixedSha}`,
    '--token=***',
    'API_KEY=***',
    '--opaque=***',
  ])

  expect(maskEnviron([
    ['REQUEST_ID', uuid],
    ['MIXED_UUID', mixedUuid],
    ['GIT_COMMIT', gitSha],
    ['CONTAINER_ID', containerId],
    ['SECRET_TOKEN', containerId],
    ['OPAQUE_VAL', realOpaque],
  ])).toEqual([
    ['REQUEST_ID', uuid],
    ['MIXED_UUID', mixedUuid],
    ['GIT_COMMIT', gitSha],
    ['CONTAINER_ID', containerId],
    ['SECRET_TOKEN', MASK],
    ['OPAQUE_VAL', MASK],
  ])
})

test('maskArgs masks a flag value, joined or in the next word', () => {
  expect(maskArgs(['app', '--password=abc', '--port=80', '--token', 'xyz', '--verbose', 'API_KEY=1', 'TZ=UTC'])).toEqual(['app', '--password=***', '--port=80', '--token', '***', '--verbose', 'API_KEY=***', 'TZ=UTC'])
})
