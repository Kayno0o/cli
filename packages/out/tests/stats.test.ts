import type { Entry } from '../src/stats'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import { filtered } from '../src/stages'
import { commandKey, harnessCap, readEntries, record, renderSummary, summarize } from '../src/stats'

const dir = mkdtempSync(join(tmpdir(), 'out-stats-'))

afterAll(() => rmSync(dir, { recursive: true, force: true }))

const TEXT = `${Array.from({ length: 30 }, (_, index) => `line ${index + 1}${index === 14 ? ' FAIL here' : ''}`).join('\n')}\n`

describe('filtered', () => {
  test('gives what tail and head would print', () => {
    expect(filtered(TEXT, ['tail -n 2'])).toBe('line 29\nline 30\n')
    expect(filtered(TEXT, ['tail -3'])).toBe('line 28\nline 29\nline 30\n')
    expect(filtered(TEXT, ['tail -n +29'])).toBe('line 29\nline 30\n')
    expect(filtered(TEXT, ['head -n2'])).toBe('line 1\nline 2\n')
    expect(filtered(TEXT, ['head'])?.split('\n')).toHaveLength(11)
    expect(filtered(TEXT, ['head -n -28'])).toBe('line 1\nline 2\n')
  })

  test('gives what grep would print, its context and the -- between groups included', () => {
    expect(filtered(TEXT, ['grep FAIL'])).toBe('line 15 FAIL here\n')
    expect(filtered(TEXT, ['grep -C1 FAIL'])).toBe('line 14\nline 15 FAIL here\nline 16\n')
    expect(filtered(TEXT, ['grep -E "line (1|30)$"'])).toBe('line 1\nline 30\n')
    expect(filtered(TEXT, ['grep "line \\(1\\|30\\)$"'])).toBe('line 1\nline 30\n')
    expect(filtered(TEXT, ['grep -A1 -E "line (1|30)$"'])).toBe('line 1\nline 2\n--\nline 30\n')
    expect(filtered(TEXT, ['grep -vi line'])).toBe('')
    expect(filtered(TEXT, ['grep -F "(x"'])).toBe('')
  })

  test('chains the stages in order, and gives up on one it cannot read', () => {
    expect(filtered(TEXT, ['grep -v FAIL', 'tail -1'])).toBe('line 30\n')
    expect(filtered(TEXT, ['tail -f'])).toBeUndefined()
    expect(filtered(TEXT, ['grep --color=always x'])).toBeUndefined()
    expect(filtered(TEXT, ['sort'])).toBeUndefined()
  })
})

describe('commandKey', () => {
  test('keeps the words naming the command and none of its arguments', () => {
    expect(commandKey(['bun', 'run', 'build', '--minify'])).toBe('bun run build')
    expect(commandKey(['/usr/bin/docker', 'compose', 'exec', 'php'])).toBe('docker compose exec')
    expect(commandKey(['vendor/bin/phpunit', '--filter', 'secret'])).toBe('phpunit')
    expect(commandKey(['curl', 'https://user:pw@host/x'])).toBe('curl')
    expect(commandKey(['sh', '-c', 'cd a && bun test'])).toBe('bun test')
    expect(commandKey(['sh', '-c', 'TOKEN=abc bun test'])).toBe('bun test')
    expect(commandKey(['API_KEY=x9', 'mycli', 'login', 'sk3cRet'])).toBe('mycli login')
    expect(commandKey(['slot', '--', 'bun', 'test', 'a.test.ts'])).toBe('bun test')
    expect(commandKey(['slot', '-l', 'db', '--', 'vendor/bin/phpunit'])).toBe('phpunit')
    expect(commandKey(['slot', 'ls'])).toBe('slot ls')
  })
})

describe('stats', () => {
  const entry = (command: string, bytes: number, baseline: number, shown: number, at = '2026-11-01T10:00:00.000Z'): Entry => ({ at, dir: '/repo', command, bytes, baseline, shown, folded: shown < bytes })

  test('are appended to a JSONL file and read back since a date, a broken line skipped', async () => {
    const path = join(dir, 'a', 'stats.jsonl')

    record(entry('bun test', 4000, 4000, 400, '2026-10-01T00:00:00.000Z'), path)
    record(entry('bun install', 800, 800, 800), path)
    await Bun.write(path, `${await Bun.file(path).text()}not json\n`)

    expect((await readEntries(path)).map(each => each.command)).toEqual(['bun test', 'bun install'])
    expect((await readEntries(path, Date.parse('2026-10-15'))).map(each => each.command)).toEqual(['bun install'])
    expect(await readEntries(join(dir, 'missing.jsonl'))).toEqual([])
  })

  test('count the tokens saved against the baseline, a tail that printed less than out showed counting against', () => {
    const summary = summarize([entry('bun test', 40_000, 40_000, 4000), entry('bun test', 40_000, 40_000, 4000), entry('bun run lint', 8000, 400, 2000)], 100_000)

    expect(summary).toMatchObject({ runs: 3, folded: 3, bytes: 88_000, shown: 10_000, tokensSaved: 17_600 })
    expect(summary.commands.map(each => [each.command, each.tokensSaved])).toEqual([['bun test', 18_000], ['bun run lint', -400]])
    expect(renderSummary(summary, 'recorded')).toContain('about 17,600 tokens saved (bytes / 4, a run counted up to the 100,000 characters Claude Code shows)')
    expect(renderSummary(summarize([]), 'in the last 7d')).toBe('no run of out recorded in the last 7d')
  })

  test('count a run only up to what Claude Code would have shown of it', () => {
    expect(summarize([entry('bun test', 40_000, 40_000, 4000)], 30_000).tokensSaved).toBe(6500)
    expect(summarize([entry('bun test', 30_000, 30_000, 4000)], 30_000).tokensSaved).toBe(6500)
    expect(summarize([entry('bun test', 50_000, 50_000, 40_000)], 30_000).tokensSaved).toBe(0)
  })

  test('take the cap from BASH_MAX_OUTPUT_LENGTH, 30,000 without a usable one', () => {
    expect(harnessCap({ BASH_MAX_OUTPUT_LENGTH: '150000' })).toBe(150_000)
    expect(harnessCap({})).toBe(30_000)
    expect(harnessCap({ BASH_MAX_OUTPUT_LENGTH: 'lots' })).toBe(30_000)
  })

  test('report the share of runs folded and the median cut of the folded runs per command', () => {
    const summary = summarize([entry('bun test', 40_000, 40_000, 4000), entry('bun test', 40_000, 40_000, 20_000), entry('bun test', 10, 10, 10), entry('bun run lint', 100, 100, 100)])

    expect(summary.foldedShare).toBe(50)
    expect(summary.commands.find(each => each.command === 'bun test')?.medianCut).toBe(70)
    expect(summary.commands.find(each => each.command === 'bun run lint')?.medianCut).toBeUndefined()
    expect(renderSummary(summary, 'recorded')).toContain('(50%)')
  })

  test('trims stats.jsonl to the newest half of lines once it exceeds maxBytes', async () => {
    const path = join(dir, 'trim', 'stats.jsonl')

    for (let i = 0; i < 10; i++)
      record(entry(`cmd-${i}`, 1000, 1000, 100), path, 400)

    const kept = await readEntries(path)

    expect(kept.length).toBeLessThan(10)
    expect(kept.at(-1)?.command).toBe('cmd-9')
  })
})
