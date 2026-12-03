import type { ExecResult, SystemdExecutor } from '../src/systemd'
import { Exit } from '@kaynooo/cli-kit'
import { capture } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { controlCmd } from '../src/control'
import { healthCmd } from '../src/health'
import { logsCmd } from '../src/logs'
import { lsCmd } from '../src/ls'
import { statusCmd } from '../src/status'
import { timersCmd } from '../src/timers'

interface MockCall {
  argv: string[]
}

function createMockExecutor(handler: (argv: string[]) => ExecResult): { executor: SystemdExecutor, calls: MockCall[] } {
  const calls: MockCall[] = []
  const executor: SystemdExecutor = {
    async run(argv) {
      calls.push({ argv })

      return handler(argv)
    },
    async stream(argv, onStdout, onStderr) {
      calls.push({ argv })
      const res = handler(argv)

      if (res.stdout !== '')
        onStdout(res.stdout)

      if (res.stderr !== '')
        onStderr(res.stderr)

      return res.exitCode
    },
  }

  return { executor, calls }
}

const SAMPLE_UNITS_JSON = JSON.stringify([
  { unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API backend' },
  { unit: 'worker.service', load: 'loaded', active: 'failed', sub: 'failed', description: 'Background worker' },
])

const SAMPLE_SHOW_API = [
  'Id=api.service',
  'Description=API backend',
  'LoadState=loaded',
  'ActiveState=active',
  'SubState=running',
  'UnitFileState=enabled',
  'MainPID=1234',
  'MemoryCurrent=41943040',
  'CPUUsageNSec=2500000000',
  'ActiveEnterTimestamp=Thu 2026-12-03 00:00:00 UTC',
  'FragmentPath=/home/test/.config/systemd/user/api.service',
  'ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun run api.ts --token ghp_1234567890abcdef1234567890 }',
  'NRestarts=0',
  'Result=success',
  'ExecMainStatus=0',
  'TasksCurrent=8',
  'TriggeredBy=',
].join('\n')

const SAMPLE_SHOW_WORKER = [
  'Id=worker.service',
  'Description=Background worker',
  'LoadState=loaded',
  'ActiveState=failed',
  'SubState=failed',
  'UnitFileState=enabled',
  'MainPID=0',
  'MemoryCurrent=[not set]',
  'CPUUsageNSec=900000000',
  'ActiveEnterTimestamp=',
  'FragmentPath=/home/test/.config/systemd/user/worker.service',
  'ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun run worker.ts }',
  'NRestarts=3',
  'Result=exit-code',
  'ExecMainStatus=1',
  'TasksCurrent=[not set]',
  'TriggeredBy=',
].join('\n')

const SAMPLE_JOURNAL_ERRORS = [
  JSON.stringify({
    __REALTIME_TIMESTAMP: '1764720100000000',
    _SYSTEMD_USER_UNIT: 'worker.service',
    PRIORITY: '3',
    _PID: '9001',
    SYSLOG_IDENTIFIER: 'worker',
    MESSAGE: '2026-12-03T00:01:00Z redis auth failed: redis://:topsecret99@cache:6379/0',
  }),
  JSON.stringify({
    __REALTIME_TIMESTAMP: '1764720200000000',
    _SYSTEMD_USER_UNIT: 'worker.service',
    PRIORITY: '3',
    _PID: '9002',
    SYSLOG_IDENTIFIER: 'worker',
    MESSAGE: '2026-12-03T00:02:00Z redis auth failed: redis://:topsecret99@cache:6379/0',
  }),
].join('\n')

async function expectExit(run: () => Promise<unknown>, expectedCode: number, expectedMessage: string): Promise<void> {
  try {
    await run()
    expect.unreachable(`expected exit ${expectedCode}`)
  }
  catch (error) {
    expect(error).toBeInstanceOf(Exit)
    expect((error as Exit).code).toBe(expectedCode)
    expect((error as Exit).message).toContain(expectedMessage)
  }
}

describe('lsCmd', () => {
  test('lists services, filters by pattern, and passes --system / --failed / --all', async () => {
    const { executor, calls } = createMockExecutor(() => ({ stdout: SAMPLE_UNITS_JSON, stderr: '', exitCode: 0 }))

    const listed = await capture(async () => lsCmd(['--json'], executor))

    expect(listed.result).toBe(0)
    expect(JSON.parse(listed.out)).toHaveLength(2)
    expect(calls[0]?.argv).toContain('--user')

    const filtered = await capture(async () => lsCmd(['worker', '--system', '--all', '--failed'], executor))

    expect(filtered.result).toBe(0)
    expect(filtered.out).toContain('worker.service')
    expect(filtered.out).not.toContain('api.service')
    expect(calls[1]?.argv).toEqual(['systemctl', '--system', '--no-pager', 'list-units', '--type=service', '--all', '--state=failed', '--output=json'])

    const missing = await capture(async () => lsCmd(['does-not-exist'], executor))

    expect(missing.result).toBe(1)
    expect(missing.err).toContain('no unit matched does-not-exist')
  })

  test('falls back to plain tabular format when --output=json is unsupported', async () => {
    const { executor, calls } = createMockExecutor((argv) => {
      if (argv.includes('--output=json'))
        return { stdout: '', stderr: 'systemctl: unrecognized option --output=json', exitCode: 1 }

      return { stdout: 'api.service loaded active running API backend\n', stderr: '', exitCode: 0 }
    })

    const res = await capture(async () => lsCmd(['--json'], executor))

    expect(res.result).toBe(0)
    expect(JSON.parse(res.out)).toEqual([{ unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API backend' }])
    expect(calls).toHaveLength(2)
  })
})

describe('healthCmd', () => {
  test('exits 1 when a unit is failed and reports deduplicated redacted errors', async () => {
    const { executor } = createMockExecutor((argv) => {
      if (argv.includes('list-units'))
        return { stdout: SAMPLE_UNITS_JSON, stderr: '', exitCode: 0 }

      if (argv.includes('show'))
        return { stdout: `${SAMPLE_SHOW_API}\n\n${SAMPLE_SHOW_WORKER}`, stderr: '', exitCode: 0 }

      if (argv[0] === 'journalctl')
        return { stdout: SAMPLE_JOURNAL_ERRORS, stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const res = await capture(async () => healthCmd(['--json'], executor, Date.parse('2026-12-03T01:00:00Z')))

    expect(res.result).toBe(1)
    const report = JSON.parse(res.out) as {
      healthy: boolean
      summary: { total: number, active: number, failed: number, degraded: number, restarted: number }
      units: { unit: string, failed: boolean, restarts: number, errors: { line: string, count: number }[] }[]
    }

    expect(report.healthy).toBe(false)
    expect(report.summary).toEqual({ total: 2, active: 1, failed: 1, degraded: 0, restarted: 1 })
    expect(report.units[0]?.unit).toBe('worker.service')
    expect(report.units[0]?.errors).toHaveLength(1)
    expect(report.units[0]?.errors[0]?.count).toBe(2)
    expect(report.units[0]?.errors[0]?.line).toContain('redis://:***@cache:6379/0')
    expect(report.units[0]?.errors[0]?.line).not.toContain('topsecret99')
  })

  test('exits 0 when all units are healthy', async () => {
    const { executor } = createMockExecutor((argv) => {
      if (argv.includes('list-units'))
        return { stdout: JSON.stringify([{ unit: 'api.service', load: 'loaded', active: 'active', sub: 'running', description: 'API' }]), stderr: '', exitCode: 0 }

      if (argv.includes('show'))
        return { stdout: SAMPLE_SHOW_API, stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const res = await capture(async () => healthCmd([], executor))

    expect(res.result).toBe(0)
    expect(res.out).toContain('api.service')
  })

  test('exits 1 when a unit is degraded (auto-restart)', async () => {
    const degradedShow = SAMPLE_SHOW_API.replace('ActiveState=active', 'ActiveState=activating').replace('SubState=running', 'SubState=auto-restart')
    const { executor } = createMockExecutor((argv) => {
      if (argv.includes('list-units'))
        return { stdout: JSON.stringify([{ unit: 'api.service', load: 'loaded', active: 'activating', sub: 'auto-restart', description: 'API' }]), stderr: '', exitCode: 0 }

      if (argv.includes('show'))
        return { stdout: degradedShow, stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const res = await capture(async () => healthCmd(['--json'], executor))

    expect(res.result).toBe(1)
    const report = JSON.parse(res.out) as { healthy: boolean, summary: { degraded: number } }

    expect(report.healthy).toBe(false)
    expect(report.summary.degraded).toBe(1)
  })
})

describe('healthCmd verdicts and error lines', () => {
  const healthOf = async (show: string, args: string[], journal = '') => {
    const { executor, calls } = createMockExecutor((argv) => {
      if (argv.includes('list-units'))
        return { stdout: SAMPLE_UNITS_JSON, stderr: '', exitCode: 0 }

      if (argv.includes('show'))
        return { stdout: show, stderr: '', exitCode: 0 }

      return { stdout: argv[0] === 'journalctl' ? journal : '', stderr: '', exitCode: 0 }
    })

    return { ...(await capture(async () => healthCmd(args, executor))), calls }
  }
  const stopped = (result: string, triggeredBy = '') => SAMPLE_SHOW_API.replace('ActiveState=active', 'ActiveState=inactive').replace('SubState=running', 'SubState=dead').replace('Result=success', `Result=${result}`).replace('TriggeredBy=', `TriggeredBy=${triggeredBy}`)

  test('exits 1 for a named unit that stopped on a failure, or that is stopped with nothing to start it', async () => {
    expect((await healthOf(stopped('exit-code'), ['api'])).result).toBe(1)
    expect((await healthOf(stopped('success'), ['api'])).result).toBe(1)
  })

  test('exits 0 for a named unit a timer starts, idle after a clean run', async () => {
    expect((await healthOf(stopped('success', 'api.timer'), ['api'])).result).toBe(0)
  })

  test('shows the failure lines systemd writes about a unit, not its other notices', async () => {
    const manager = (priority: string, message: string) => JSON.stringify({ __REALTIME_TIMESTAMP: '1764720300000000', _SYSTEMD_UNIT: 'user@1000.service', _SYSTEMD_USER_UNIT: 'init.scope', USER_UNIT: 'worker.service', _COMM: 'systemd', SYSLOG_IDENTIFIER: 'systemd', PRIORITY: priority, MESSAGE: message })
    const journal = [
      manager('5', 'worker.service: Main process exited, code=exited, status=1/FAILURE'),
      manager('4', 'worker.service: Failed with result \'exit-code\'.'),
      manager('6', 'Started worker.'),
      JSON.stringify({ __REALTIME_TIMESTAMP: '1764720300000000', _SYSTEMD_USER_UNIT: 'worker.service', SYSLOG_IDENTIFIER: 'worker', PRIORITY: '5', MESSAGE: 'cache warmed' }),
    ].join('\n')
    const res = await healthOf(SAMPLE_SHOW_WORKER, ['worker', '--json'], journal)
    const report = JSON.parse(res.out) as { units: { errors: { line: string }[] }[] }
    const lines = report.units[0]?.errors.map(error => error.line) ?? []

    expect(lines.some(line => line.includes('Main process exited'))).toBe(true)
    expect(lines.some(line => line.includes('Failed with result'))).toBe(true)
    expect(lines.some(line => line.includes('Started') || line.includes('cache warmed'))).toBe(false)
    expect(res.calls.find(call => call.argv[0] === 'journalctl')?.argv).toContain('notice..emerg')
  })
})

describe('statusCmd', () => {
  test('inspects a unit, redacts ExecStart and journal errors, and returns JSON', async () => {
    const { executor } = createMockExecutor((argv) => {
      if (argv.includes('show'))
        return { stdout: SAMPLE_SHOW_API, stderr: '', exitCode: 0 }

      if (argv[0] === 'journalctl')
        return { stdout: SAMPLE_JOURNAL_ERRORS, stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const textRes = await capture(async () => statusCmd(['api'], executor, Date.parse('2026-12-03T01:00:00Z')))

    expect(textRes.result).toBe(0)
    expect(textRes.out).toContain('api.service')
    expect(textRes.out).toContain('1234')
    expect(textRes.out).toContain('40M')
    expect(textRes.out).not.toContain('ghp_1234567890abcdef1234567890')
    expect(textRes.out).not.toContain('topsecret99')

    const jsonRes = await capture(async () => statusCmd(['api', '--json'], executor, Date.parse('2026-12-03T01:00:00Z')))

    expect(jsonRes.result).toBe(0)
    const parsed = JSON.parse(jsonRes.out) as { unit: string, mainPid: number, uptimeSeconds: number, execStart: string }

    expect(parsed.unit).toBe('api.service')
    expect(parsed.mainPid).toBe(1234)
    expect(parsed.uptimeSeconds).toBe(3600)
    expect(parsed.execStart).not.toContain('ghp_1234567890abcdef1234567890')
  })

  test('fails with exit 1 when unit is not-found', async () => {
    const { executor } = createMockExecutor((argv) => {
      if (argv.includes('show'))
        return { stdout: 'Id=ghost.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nFragmentPath=\n', stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    await expectExit(async () => statusCmd(['ghost'], executor), 1, 'unit not found: ghost')
  })
})

describe('logsCmd', () => {
  test('redacts secrets by default, supports --raw, --grep, --since, --errors, and -f', async () => {
    const logLines = [
      '2026-12-03T00:00:01+0000 host api[1234]: connected to postgres://u:mysecret@db/app',
      '2026-12-03T00:00:02+0000 host api[1234]: timeout waiting for upstream',
      '2026-12-03T00:00:03+0000 host api[1234]: ok',
    ].join('\n')

    const { executor, calls } = createMockExecutor(() => ({ stdout: `${logLines}\n`, stderr: '', exitCode: 0 }))

    const redacted = await capture(async () => logsCmd(['api', '-n', '20', '--since', '1h', '--errors'], executor))

    expect(redacted.result).toBe(0)
    expect(redacted.out).toContain('postgres://u:***@db/app')
    expect(redacted.out).not.toContain('mysecret')
    expect(calls.find(call => call.argv[0] === 'journalctl')?.argv).toEqual(['journalctl', '--user', '--no-pager', '-u', 'api', '-n', '20', '-o', 'short-iso', '--since=-1h', '-p', 'err..emerg'])

    const raw = await capture(async () => logsCmd(['api', '--raw'], executor))

    expect(raw.result).toBe(0)
    expect(raw.out).toContain('mysecret')

    const follow = await capture(async () => logsCmd(['api', '-f'], executor))

    expect(follow.result).toBe(0)
    expect(calls.at(-1)?.argv).toContain('-f')
  })

  test('hands --grep to journalctl, so it searches before -n keeps the last lines', async () => {
    const { executor, calls } = createMockExecutor(() => ({ stdout: '', stderr: '', exitCode: 0 }))

    await capture(async () => logsCmd(['api', '-n', '1', '--grep', 'Scheduled'], executor))
    await capture(async () => logsCmd(['api', '--json', '--grep', 'Scheduled'], executor))

    for (const argv of calls.filter(call => call.argv[0] === 'journalctl').map(call => call.argv)) {
      expect(argv).toContain('--grep=Scheduled')
      expect(argv).toContain('--case-sensitive=false')
    }
  })

  test('says a unit systemd does not know and the journal never saw is not found', async () => {
    const { executor } = createMockExecutor(argv => ({ stdout: argv.includes('show') ? 'Id=ghost.service\nLoadState=not-found\nActiveState=inactive' : '', stderr: '', exitCode: 0 }))

    await expectExit(async () => logsCmd(['ghost'], executor), 1, 'unit not found: ghost')
  })

  test('returns redacted structured entries with --json', async () => {
    const { executor } = createMockExecutor(() => ({ stdout: SAMPLE_JOURNAL_ERRORS, stderr: '', exitCode: 0 }))
    const res = await capture(async () => logsCmd(['worker', '--json', '--grep', 'redis'], executor))

    expect(res.result).toBe(0)
    const entries = JSON.parse(res.out) as { unit: string, message: string }[]

    expect(entries).toHaveLength(2)
    expect(entries[0]?.message).toContain('redis://:***@cache:6379/0')
    expect(entries[0]?.message).not.toContain('topsecret99')
  })
})

describe('timersCmd', () => {
  test('renders timers table and JSON output', async () => {
    const nowMs = Date.parse('2026-12-03T00:00:00Z')
    const timersJson = JSON.stringify([
      {
        next: (nowMs + 900_000) * 1000,
        left: (nowMs + 900_000) * 1000,
        last: (nowMs - 1800_000) * 1000,
        passed: 146492779436,
        unit: 'sync.timer',
        activates: 'sync.service',
      },
    ])
    const { executor, calls } = createMockExecutor(() => ({ stdout: timersJson, stderr: '', exitCode: 0 }))

    const textRes = await capture(async () => timersCmd([], executor, nowMs))

    expect(textRes.result).toBe(0)
    expect(textRes.out).toContain('sync.timer')
    expect(textRes.out).toContain('sync.service')
    expect(textRes.out).toContain('15m left')
    expect(calls[0]?.argv).toContain('--all')

    const jsonRes = await capture(async () => timersCmd(['--no-all', '--system', '--json'], executor, nowMs))

    expect(jsonRes.result).toBe(0)
    expect(calls[1]?.argv).toEqual(['systemctl', '--system', '--no-pager', 'list-timers', '--output=json'])
    expect((JSON.parse(jsonRes.out) as { unit: string }[])[0]?.unit).toBe('sync.timer')
  })
})

describe('controlCmd', () => {
  test('supports --dry-run without invoking systemctl', async () => {
    const { executor, calls } = createMockExecutor(() => ({ stdout: '', stderr: '', exitCode: 0 }))

    const textRes = await capture(async () => controlCmd('restart', ['api', 'worker', '--dry-run'], executor))

    expect(textRes.result).toBe(0)
    expect(textRes.out).toContain('restart api, worker')
    expect(textRes.out).toContain('systemctl --user --no-pager restart -- api worker')
    expect(calls).toHaveLength(0)

    const jsonRes = await capture(async () => controlCmd('stop', ['nginx', '--system', '--dry-run', '--json'], executor))

    expect(jsonRes.result).toBe(0)
    const parsed = JSON.parse(jsonRes.out) as { action: string, scope: string, dryRun: boolean, command: string[] }

    expect(parsed.action).toBe('stop')
    expect(parsed.scope).toBe('system')
    expect(parsed.dryRun).toBe(true)
    expect(parsed.command).toEqual(['systemctl', '--system', '--no-pager', 'stop', '--', 'nginx'])
    expect(calls).toHaveLength(0)
  })

  test('refuses a unit name starting with a dash and a glob, before running systemctl', async () => {
    const { executor, calls } = createMockExecutor(() => ({ stdout: '', stderr: '', exitCode: 0 }))

    await expectExit(async () => controlCmd('stop', ['--', '-H'], executor), 2, '-H is not a unit name')
    await expectExit(async () => controlCmd('stop', ['api*'], executor), 2, 'api*')
    await expectExit(async () => statusCmd(['--', '--root=/'], executor), 2, '--root=/ is not a unit name')
    expect(calls).toHaveLength(0)
  })

  test('enables a unit, starting it too with --now', async () => {
    const { executor, calls } = createMockExecutor(argv => ({ stdout: argv.includes('show') ? SAMPLE_SHOW_API : '', stderr: '', exitCode: 0 }))

    const res = await capture(async () => controlCmd('enable', ['api', '--now'], executor))

    expect(res.result).toBe(0)
    expect(calls[0]?.argv).toEqual(['systemctl', '--user', '--no-pager', 'enable', '--now', '--', 'api'])
    expect(res.out).toContain('enabled api.service')

    const plain = await capture(async () => controlCmd('disable', ['api'], executor))

    expect(plain.result).toBe(0)
    expect(calls[2]?.argv).toEqual(['systemctl', '--user', '--no-pager', 'disable', '--', 'api'])
  })

  test('takes --now on enable and disable only', async () => {
    const { executor } = createMockExecutor(() => ({ stdout: '', stderr: '', exitCode: 0 }))

    await expectExit(async () => controlCmd('restart', ['api', '--now'], executor), 2, '--now')
  })

  test('runs lifecycle verb and prints post-action state', async () => {
    const { executor, calls } = createMockExecutor((argv) => {
      if (argv.includes('restart'))
        return { stdout: '', stderr: '', exitCode: 0 }

      if (argv.includes('show'))
        return { stdout: SAMPLE_SHOW_API, stderr: '', exitCode: 0 }

      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const res = await capture(async () => controlCmd('restart', ['api'], executor))

    expect(res.result).toBe(0)
    expect(res.out).toContain('restarted api.service')
    expect(res.out).toContain('active (running), pid 1234')
    expect(calls[0]?.argv).toEqual(['systemctl', '--user', '--no-pager', 'restart', '--', 'api'])
  })

  test('fails with exit 1 when systemctl returns non-zero', async () => {
    const { executor } = createMockExecutor(() => ({ stdout: '', stderr: 'Failed to restart api.service: Access denied', exitCode: 4 }))

    await expectExit(async () => controlCmd('restart', ['api'], executor), 1, 'Failed to restart api.service: Access denied')
  })
})
