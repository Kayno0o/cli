import { describe, expect, test } from 'bun:test'
import { evaluateCron } from '../src/cron'

// 2026-06-01T00:00:00.000Z is a Monday.
const MONDAY_UTC = Date.UTC(2026, 5, 1, 0, 0, 0)

describe('evaluateCron', () => {
  test('accepts day-of-week ranges ending in 7 (Sunday)', () => {
    const allWeek = evaluateCron('0 9 * * 1-7', 7, MONDAY_UTC, 'UTC')

    expect(allWeek.next.map(run => run.iso)).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-02T09:00:00.000Z',
      '2026-06-03T09:00:00.000Z',
      '2026-06-04T09:00:00.000Z',
      '2026-06-05T09:00:00.000Z',
      '2026-06-06T09:00:00.000Z',
      '2026-06-07T09:00:00.000Z',
    ])
    expect(allWeek.description).toContain('Sunday')
    expect(allWeek.description).toContain('Saturday')

    const weekend = evaluateCron('0 9 * * 5-7', 3, MONDAY_UTC, 'UTC')

    expect(weekend.next.map(run => run.iso)).toEqual([
      '2026-06-05T09:00:00.000Z',
      '2026-06-06T09:00:00.000Z',
      '2026-06-07T09:00:00.000Z',
    ])

    const stepped = evaluateCron('0 9 * * 1-7/2', 4, MONDAY_UTC, 'UTC')

    expect(stepped.next.map(run => run.iso)).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-03T09:00:00.000Z',
      '2026-06-05T09:00:00.000Z',
      '2026-06-07T09:00:00.000Z',
    ])
  })

  test('accepts single 7, 7-7, 0-7 and 7/2 for Sunday', () => {
    const sunOnly = evaluateCron('0 9 * * 7', 1, MONDAY_UTC, 'UTC')

    expect(sunOnly.next[0]?.iso).toBe('2026-06-07T09:00:00.000Z')
    expect(evaluateCron('0 9 * * 7-7', 1, MONDAY_UTC, 'UTC').next[0]?.iso).toBe('2026-06-07T09:00:00.000Z')
    expect(evaluateCron('0 9 * * 0-7', 7, MONDAY_UTC, 'UTC').next).toHaveLength(7)

    const sunStepped = evaluateCron('0 9 * * 7/2', 4, MONDAY_UTC, 'UTC')

    // 7/2 wraps Sunday to 0 -> 0, 2, 4, 6 (Sun, Tue, Thu, Sat).
    expect(sunStepped.next.map(run => run.iso)).toEqual([
      '2026-06-02T09:00:00.000Z',
      '2026-06-04T09:00:00.000Z',
      '2026-06-06T09:00:00.000Z',
      '2026-06-07T09:00:00.000Z',
    ])
  })

  test('expands @macros and supports named days, months and IANA zones', () => {
    const daily = evaluateCron('@daily', 2, MONDAY_UTC, 'UTC')

    expect(daily.normalized).toBe('0 0 * * *')
    expect(daily.next.map(run => run.iso)).toEqual([
      '2026-06-02T00:00:00.000Z',
      '2026-06-03T00:00:00.000Z',
    ])

    const named = evaluateCron('30 9 * JUN MON-WED', 3, MONDAY_UTC, 'Europe/Paris')

    expect(named.description).toContain('in June')
    expect(named.description).toContain('Monday, Tuesday, Wednesday')
    expect(named.next[0]?.local).toBe('2026-06-01 09:30:00 +02:00')
  })

  test('rejects reversed ranges, out-of-range values and invalid expressions', () => {
    expect(() => evaluateCron('0 9 * * 7-5', 1, MONDAY_UTC, 'UTC')).toThrow('reversed')
    expect(() => evaluateCron('0 9 * * 5-1', 1, MONDAY_UTC, 'UTC')).toThrow('reversed')
    expect(() => evaluateCron('0 9 * * 8', 1, MONDAY_UTC, 'UTC')).toThrow('out of range')
    expect(() => evaluateCron('*/0 * * * *', 1, MONDAY_UTC, 'UTC')).toThrow('positive')
    expect(() => evaluateCron('* * *', 1, MONDAY_UTC, 'UTC')).toThrow('5 fields')
  })

  test('skips non-existent DST spring-forward wall times and picks the first occurrence on fall-back', () => {
    // 2026-03-08 02:30 does not exist in America/New_York (clocks jump 01:59 EST -> 03:00 EDT).
    const nySpring = evaluateCron('30 2 * * *', 2, Date.parse('2026-03-08T05:00:00Z'), 'America/New_York')

    expect(nySpring.next.map(run => run.local)).toEqual([
      '2026-03-09 02:30:00 -04:00',
      '2026-03-10 02:30:00 -04:00',
    ])

    // 2026-10-25 02:30 happens twice in Europe/Paris (+02:00 then +01:00); fire once at the earlier +02:00 instant.
    const parisFall = evaluateCron('30 2 * * *', 2, Date.parse('2026-10-25T00:00:00Z'), 'Europe/Paris')

    expect(parisFall.next.map(run => [run.iso, run.local])).toEqual([
      ['2026-10-25T00:30:00.000Z', '2026-10-25 02:30:00 +02:00'],
      ['2026-10-26T01:30:00.000Z', '2026-10-26 02:30:00 +01:00'],
    ])
  })

  test('handles leap-day schedules and returns empty next for impossible dates', () => {
    const leap = evaluateCron('0 0 29 2 *', 1, Date.UTC(2026, 0, 1), 'Europe/Paris')

    expect(leap.next.map(run => run.local)).toEqual(['2028-02-29 00:00:00 +01:00'])

    const impossible = evaluateCron('0 0 31 2 *', 3, Date.UTC(2026, 0, 1), 'Europe/Paris')

    expect(impossible.next).toEqual([])
  })
})
