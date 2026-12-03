import process from 'node:process'
import { describe, expect, test } from 'bun:test'
import { dedupeErrors, normalizeSince, parseJournalJson, parseShow, parseShowMulti, parseTimers, parseUnits } from '../src/parse'

describe('normalizeSince', () => {
  test('prefixes compact timespans with a minus sign', () => {
    expect(normalizeSince('1h')).toBe('-1h')
    expect(normalizeSince('15m')).toBe('-15m')
    expect(normalizeSince('30s')).toBe('-30s')
    expect(normalizeSince('2d')).toBe('-2d')
    expect(normalizeSince('1h30m')).toBe('-1h30m')
  })

  test('keeps native systemd expressions intact', () => {
    expect(normalizeSince('10m ago')).toBe('10m ago')
    expect(normalizeSince('-1h')).toBe('-1h')
    expect(normalizeSince('today')).toBe('today')
    expect(normalizeSince('2026-12-01 08:00:00')).toBe('2026-12-01 08:00:00')
  })
})

describe('parseUnits', () => {
  test('parses systemctl --output=json output', () => {
    const json = JSON.stringify([
      { unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API server' },
      { unit: 'worker.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Queue worker' },
    ])

    expect(parseUnits(json)).toEqual([
      { unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API server' },
      { unit: 'worker.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Queue worker' },
    ])
  })

  test('parses plain tabular output with optional leading markers and legend', () => {
    const tabular = [
      'UNIT             LOAD   ACTIVE SUB     DESCRIPTION',
      '  api.service    loaded active running API server',
      '● worker.service loaded failed failed  Queue worker',
      '× broken.service not-found inactive dead broken.service',
      '',
      '3 loaded units listed.',
    ].join('\n')

    expect(parseUnits(tabular)).toEqual([
      { unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API server' },
      { unit: 'worker.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Queue worker' },
      { unit: 'broken.service', load: 'not-found', active: 'inactive', sub: 'dead', description: 'broken.service' },
    ])
  })
})

describe('parseShow and parseShowMulti', () => {
  test('extracts metrics, uptime, ExecStart with redaction, and ignores UINT64_MAX sentinels', () => {
    const now = Date.parse('2026-12-03T01:00:00Z')
    const raw = [
      'Id=api.service',
      'Description=Main API',
      'LoadState=loaded',
      'ActiveState=active',
      'SubState=running',
      'UnitFileState=enabled',
      'MainPID=4242',
      'MemoryCurrent=52428800',
      'CPUUsageNSec=1500000000',
      'ActiveEnterTimestamp=Thu 2026-12-03 00:00:00 UTC',
      'FragmentPath=/home/user/.config/systemd/user/api.service',
      'ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun run server.ts --dsn postgres://u:supersecret@db/app ; ignore_errors=no }',
      'NRestarts=2',
      'Result=success',
      'ExecMainStatus=0',
      'TasksCurrent=18446744073709551615',
      'TriggeredBy=api.socket',
    ].join('\n')

    const parsed = parseShow(raw, now)

    expect(parsed.unit).toBe('api.service')
    expect(parsed.mainPid).toBe(4242)
    expect(parsed.memoryBytes).toBe(52_428_800)
    expect(parsed.cpuNsec).toBe(1_500_000_000)
    expect(parsed.uptimeSeconds).toBe(3600)
    expect(parsed.restarts).toBe(2)
    expect(parsed.tasks).toBeUndefined()
    expect(parsed.triggeredBy).toBe('api.socket')
    expect(parsed.execStart).toContain('postgres://u:***@db/app')
    expect(parsed.execStart).not.toContain('supersecret')
  })

  test('parses multiple blocks separated by blank lines', () => {
    const raw = [
      'Id=a.service',
      'LoadState=loaded',
      'ActiveState=active',
      'SubState=running',
      'MainPID=100',
      '',
      'Id=b.service',
      'LoadState=loaded',
      'ActiveState=failed',
      'SubState=failed',
      'MainPID=0',
      'NRestarts=4',
      'Result=exit-code',
      'ExecMainStatus=1',
    ].join('\n')

    const details = parseShowMulti(raw)

    expect(details).toHaveLength(2)
    expect(details[0]?.unit).toBe('a.service')
    expect(details[0]?.mainPid).toBe(100)
    expect(details[1]?.unit).toBe('b.service')
    expect(details[1]?.mainPid).toBeUndefined()
    expect(details[1]?.restarts).toBe(4)
    expect(details[1]?.exitCode).toBe(1)
  })
})

describe('parseTimers', () => {
  // As systemd 262 prints it: `left` repeats `next` as an absolute timestamp, and `passed` is no delta from now.
  const captured = { next: 1796304960638259, left: 1796304960638259, last: 1796304660637319, passed: 146492779436, unit: 'health.timer', activates: 'health.service' }
  const capturedAt = 1796304922395

  test('computes LEFT and PASSED from NEXT and LAST, whatever systemd puts in left and passed', () => {
    const [timer] = parseTimers(JSON.stringify([captured]), capturedAt)

    expect(timer?.left).toBe('38s left')
    expect(timer?.passed).toBe('4m 21s ago')
  })

  test('prints NEXT and LAST in local time, as systemctl does', () => {
    const zone = process.env.TZ

    process.env.TZ = 'Europe/Paris'

    try {
      const [timer] = parseTimers(JSON.stringify([captured]), capturedAt)

      expect(timer?.next).toBe('Thu 2026-12-03 14:36:00 CET')
      expect(timer?.last).toBe('Thu 2026-12-03 14:31:00 CET')
    }
    finally {
      if (zone === undefined)
        delete process.env.TZ
      else
        process.env.TZ = zone
    }
  })

  test('parses systemctl list-timers --output=json microsecond fields', () => {
    const nowMs = Date.parse('2026-12-03T00:00:00Z')
    const json = JSON.stringify([
      {
        next: (nowMs + 1800_000) * 1000,
        left: (nowMs + 1800_000) * 1000,
        last: (nowMs - 3600_000) * 1000,
        passed: 0,
        unit: 'backup.timer',
        activates: 'backup.service',
      },
      {
        next: null,
        left: null,
        last: null,
        passed: null,
        unit: 'manual.timer',
        activates: 'manual.service',
      },
    ])

    const timers = parseTimers(json, nowMs)

    expect(timers).toHaveLength(2)
    expect(timers[0]?.unit).toBe('backup.timer')
    expect(timers[0]?.activates).toBe('backup.service')
    expect(timers[0]?.left).toBe('30m left')
    expect(timers[0]?.passed).toBe('1h ago')
    expect(timers[1]?.next).toBe('-')
    expect(timers[1]?.left).toBe('-')
  })

  test('parses plain tabular fallback output', () => {
    const tabular = [
      'NEXT                        LEFT        LAST                        PASSED     UNIT          ACTIVATES',
      'Thu 2026-12-03 01:00:00 UTC 30min left  Thu 2026-12-03 00:00:00 UTC 1h ago     backup.timer  backup.service',
      '-                           -           -                           -          idle.timer    idle.service',
      '',
      '2 timers listed.',
    ].join('\n')

    const timers = parseTimers(tabular)

    expect(timers).toEqual([
      {
        unit: 'backup.timer',
        activates: 'backup.service',
        next: 'Thu 2026-12-03 01:00:00 UTC',
        left: '30min left',
        last: 'Thu 2026-12-03 00:00:00 UTC',
        passed: '1h ago',
        nextTimestampUs: undefined,
        lastTimestampUs: undefined,
      },
      {
        unit: 'idle.timer',
        activates: 'idle.service',
        next: '-',
        left: '-',
        last: '-',
        passed: '-',
        nextTimestampUs: undefined,
        lastTimestampUs: undefined,
      },
    ])
  })
})

describe('parseJournalJson', () => {
  test('parses NDJSON entries including byte-array MESSAGE and redacts secrets', () => {
    const binaryMsg = [...Buffer.from('token=ghp_1234567890abcdef1234567890 failed')]
    const ndjson = [
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1764720000000000',
        _SYSTEMD_USER_UNIT: 'api.service',
        PRIORITY: '3',
        _PID: '555',
        SYSLOG_IDENTIFIER: 'bun',
        MESSAGE: 'connect postgres://admin:s3cr3tpass@db:5432/app failed',
      }),
      JSON.stringify({
        __REALTIME_TIMESTAMP: '1764720060000000',
        _SYSTEMD_UNIT: 'worker.service',
        PRIORITY: '4',
        _PID: '777',
        SYSLOG_IDENTIFIER: 'worker',
        MESSAGE: binaryMsg,
      }),
    ].join('\n')

    const redacted = parseJournalJson(ndjson, true)

    expect(redacted).toHaveLength(2)
    expect(redacted[0]?.unit).toBe('api.service')
    expect(redacted[0]?.priority).toBe(3)
    expect(redacted[0]?.priorityName).toBe('err')
    expect(redacted[0]?.pid).toBe(555)
    expect(redacted[0]?.message).toBe('connect postgres://admin:***@db:5432/app failed')
    expect(redacted[1]?.message).not.toContain('ghp_1234567890abcdef1234567890')

    const raw = parseJournalJson(ndjson, false)

    expect(raw[0]?.message).toContain('s3cr3tpass')
    expect(raw[1]?.message).toContain('ghp_1234567890abcdef1234567890')
  })
})

describe('the unit of a journal entry', () => {
  test('is the unit a systemd manager line is about, not init.scope that wrote it', () => {
    const user = { __REALTIME_TIMESTAMP: '1796158185167980', _SYSTEMD_UNIT: 'user@1000.service', _SYSTEMD_USER_UNIT: 'init.scope', USER_UNIT: 'ceres.service', _COMM: 'systemd', SYSLOG_IDENTIFIER: 'systemd', PRIORITY: '6', MESSAGE: 'ceres.service: Scheduled restart job, restart counter is at 1.' }
    const system = { __REALTIME_TIMESTAMP: '1796158185167980', _SYSTEMD_UNIT: 'init.scope', UNIT: 'nginx.service', _COMM: 'systemd', SYSLOG_IDENTIFIER: 'systemd', PRIORITY: '3', MESSAGE: 'nginx.service: Main process exited, code=exited, status=1/FAILURE' }
    const own = { __REALTIME_TIMESTAMP: '1796158185167980', _SYSTEMD_USER_UNIT: 'ceres.service', PRIORITY: '6', MESSAGE: 'listening' }

    expect(parseJournalJson([user, system, own].map(record => JSON.stringify(record)).join('\n'), true).map(entry => entry.unit)).toEqual(['ceres.service', 'nginx.service', 'ceres.service'])
  })
})

describe('secrets in journal messages, ExecStart and descriptions', () => {
  const journal = (message: string) => JSON.stringify({ __REALTIME_TIMESTAMP: '1764720000000000', _SYSTEMD_USER_UNIT: 'api.service', PRIORITY: '3', MESSAGE: message })

  test('masks keyed secrets, Basic auth and API key headers in journal messages', () => {
    const secrets = ['hunter2hunter2', 'hunter22', 'dXNlcjpwYXNzd29yZA', 'abc123def456', 'abcd1234']
    const messages = [
      'login failed: password=hunter2hunter2',
      'DB_PASSWORD=hunter22',
      'sent Authorization: Basic dXNlcjpwYXNzd29yZA',
      'X-Api-Key: abc123def456',
      'retry with token=abcd1234',
    ]
    const entries = parseJournalJson(messages.map(journal).join('\n'), true)

    for (const [index, secret] of secrets.entries())
      expect(entries[index]?.message).not.toContain(secret)
  })

  test('replaces the body of a private key logged over several lines', () => {
    const [entry] = parseJournalJson(journal('loaded\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----\ndone'), true)

    expect(entry?.message).not.toContain('MIIEvQIBADAN')
    expect(entry?.message).toStartWith('loaded\n')
    expect(entry?.message).toEndWith('\ndone')
  })

  test('masks flags of ExecStart and the command line systemd-run puts in a description', () => {
    const detail = parseShow([
      'Id=run-u42.service',
      'Description=[systemd-run] /usr/bin/app --password=hunter22 --token abcd1234',
      'ExecStart={ path=/usr/bin/app ; argv[]=/usr/bin/app --db-password=hunter22 --token abcd1234 ; ignore_errors=no }',
    ].join('\n'), Date.now())

    expect(detail.execStart).not.toContain('hunter22')
    expect(detail.execStart).not.toContain('abcd1234')
    expect(detail.description).not.toContain('hunter22')
    expect(detail.description).not.toContain('abcd1234')

    const [unit] = parseUnits(JSON.stringify([{ unit: 'run-u42.service', load: 'loaded', active: 'active', sub: 'running', description: '[systemd-run] /usr/bin/app --password=hunter22' }]))

    expect(unit?.description).toBe('[systemd-run] /usr/bin/app --password=hu***(8)')
  })
})

describe('dedupeErrors', () => {
  test('deduplicates repeated errors across timestamps, UUIDs and numbers', () => {
    const lines = [
      '2026-12-03T00:01:00Z req 550e8400-e29b-41d4-a716-446655440000 failed connecting to db (attempt 1)',
      '2026-12-03T00:02:00Z req 660e8400-e29b-41d4-a716-446655440001 failed connecting to db (attempt 2)',
      '2026-12-03T00:03:00Z ECONNREFUSED 127.0.0.1:5432',
    ]

    const deduped = dedupeErrors(lines, 5)

    expect(deduped).toHaveLength(2)
    expect(deduped[0]?.count).toBe(2)
    expect(deduped[1]?.count).toBe(1)
    expect(deduped[1]?.line).toContain('ECONNREFUSED')
  })
})
