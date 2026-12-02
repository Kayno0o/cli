import { capture } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { dcStats, formatStatsTable, parseStats } from '../src/stats'

const SAMPLE_NDJSON = [
  JSON.stringify({
    ID: 'a1b2c3d4e5f6',
    Container: 'a1b2c3d4e5f6789012345678901234567890123456789012345678901234abcd',
    Name: '/myapp-api-1',
    CPUPerc: '12.34%',
    MemUsage: '128.5MiB / 7.77GiB',
    MemPerc: '1.62%',
    NetIO: '4.52MB / 1.23MB',
    BlockIO: '12.3MB / 4.56MB',
    PIDs: '24',
  }),
  JSON.stringify({
    ID: 'f6e5d4c3b2a1',
    Container: 'f6e5d4c3b2a1',
    Name: 'myapp-db-1',
    CPUPerc: '0.45%',
    MemUsage: '512MiB / 7.77GiB',
    MemPerc: '6.43%',
    NetIO: '120kB / 89kB',
    BlockIO: '85MB / 140MB',
    PIDs: '8',
  }),
].join('\n')

describe('parseStats', () => {
  test('parses NDJSON stats lines and maps containers to compose service names', () => {
    const map = new Map<string, string>([
      ['a1b2c3d4e5f6789012345678901234567890123456789012345678901234abcd', 'api'],
      ['myapp-db-1', 'db'],
    ])
    const parsed = parseStats(SAMPLE_NDJSON, map)

    expect(parsed).toEqual([
      {
        service: 'api',
        container: 'myapp-api-1',
        id: 'a1b2c3d4e5f6',
        cpu: '12.34%',
        cpuPercent: 12.34,
        mem: '128.5MiB / 7.77GiB',
        memPercent: '1.62%',
        memPercentValue: 1.62,
        netIO: '4.52MB / 1.23MB',
        blockIO: '12.3MB / 4.56MB',
        pids: 24,
      },
      {
        service: 'db',
        container: 'myapp-db-1',
        id: 'f6e5d4c3b2a1',
        cpu: '0.45%',
        cpuPercent: 0.45,
        mem: '512MiB / 7.77GiB',
        memPercent: '6.43%',
        memPercentValue: 6.43,
        netIO: '120kB / 89kB',
        blockIO: '85MB / 140MB',
        pids: 8,
      },
    ])
  })

  test('resolves 12-char ID prefix against 64-char map key and falls back to container name', () => {
    const map = new Map<string, string>([
      ['a1b2c3d4e5f69999999999999999999999999999999999999999999999999999', 'sub/worker'],
    ])
    const text = [
      JSON.stringify({ ID: 'a1b2c3d4e5f6', Name: 'proj-worker-1', CPUPerc: '0.00%', MemUsage: '10MiB / 1GiB', MemPerc: '1.00%', NetIO: '0B / 0B', BlockIO: '0B / 0B', PIDs: '3' }),
      JSON.stringify({ ID: '999999999999', Name: '/standalone-redis', CPUPerc: '--', MemUsage: '-- / --', MemPerc: '--', NetIO: '--', BlockIO: '--', PIDs: '--' }),
    ].join('\n')

    const parsed = parseStats(text, map)

    expect(parsed[0]?.service).toBe('sub/worker')
    expect(parsed[1]?.service).toBe('standalone-redis')
    expect(parsed[1]?.cpuPercent).toBeNull()
    expect(parsed[1]?.memPercentValue).toBeNull()
    expect(parsed[1]?.pids).toBeNull()
  })

  test('handles empty output and JSON array input', () => {
    expect(parseStats('')).toEqual([])
    expect(parseStats('  \n ')).toEqual([])

    const arr = JSON.stringify([{ ID: 'abc', Name: 'web', CPUPerc: '1.0%', MemUsage: '20MiB / 1GiB', MemPerc: '2.0%', NetIO: '1kB / 2kB', BlockIO: '0B / 0B', PIDs: '5' }])

    expect(parseStats(arr)).toHaveLength(1)
    expect(parseStats(arr)[0]?.service).toBe('web')
  })
})

describe('formatStatsTable', () => {
  test('renders header columns and aligned rows', () => {
    const rows = parseStats(SAMPLE_NDJSON, new Map([['myapp-api-1', 'api'], ['myapp-db-1', 'db']]))
    const out = formatStatsTable(rows, { isTTY: false })
    const lines = out.split('\n')

    expect(lines[0]).toContain('SERVICE')
    expect(lines[0]).toContain('CPU')
    expect(lines[0]).toContain('MEM')
    expect(lines[0]).toContain('MEM %')
    expect(lines[0]).toContain('NET I/O')
    expect(lines[0]).toContain('BLOCK I/O')
    expect(lines[0]).toContain('PIDS')
    expect(lines[1]).toContain('api')
    expect(lines[1]).toContain('12.34%')
    expect(lines[1]).toContain('128.5MiB / 7.77GiB')
    expect(lines[1]).toContain('24')
    expect(lines[2]).toContain('db')
    expect(lines[2]).toContain('8')
  })

  test('renders dash when pids is null', () => {
    const out = formatStatsTable([{
      service: 'stopped',
      container: 'stopped-1',
      id: '123',
      cpu: '--',
      cpuPercent: null,
      mem: '-- / --',
      memPercent: '--',
      memPercentValue: null,
      netIO: '--',
      blockIO: '--',
      pids: null,
    }], { isTTY: false })

    expect(out).toContain('stopped')
    expect(out.slice(out.indexOf('\n') + 1)).toEndWith('-')
  })
})

describe('dcStats argument validation', () => {
  test('refuses unknown options', async () => {
    // eslint-disable-next-line ts/await-thenable -- bun types .rejects as void
    await expect(capture(async () => dcStats(['--no-such-flag']))).rejects.toThrow()
  })
})
