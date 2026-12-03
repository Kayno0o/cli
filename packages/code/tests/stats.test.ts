import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { analyzeStats, countLines, languageOf } from '../src/stats'

const temp = tempDirs()
const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1' }

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), text)
}

function runSrc(dir: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: dir, env: ENV, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('countLines', () => {
  test('counts code, comments and blank lines for JS/TS without tripping on strings', () => {
    const sample = [
      '// leading comment',
      '/* block',
      '   comment */',
      '',
      'const url = "https://example.com/*not-a-comment*/"',
      'const x = 1 /* trailing block',
      '   continues here */',
      '/* inline */ const y = 2',
      '',
    ].join('\n')

    expect(countLines(sample, languageOf('file.ts').style)).toEqual({
      code: 3,
      comments: 4,
      blank: 1,
      total: 8,
    })
  })

  test('counts Python # comments and triple-quoted blocks', () => {
    const sample = [
      '# header',
      '"""',
      'docstring',
      '"""',
      '',
      'def run():',
      '    return 1',
      '',
    ].join('\n')

    expect(countLines(sample, languageOf('app.py').style)).toEqual({
      code: 2,
      comments: 4,
      blank: 1,
      total: 7,
    })
  })

  test('counts PHP //, # and /* */ comments and empty files', () => {
    const sample = [
      '<?php',
      '// line comment',
      '# hash comment',
      '/* block */',
      '',
      'echo "hi";',
      '',
    ].join('\n')

    expect(countLines(sample, languageOf('index.php').style)).toEqual({
      code: 2,
      comments: 3,
      blank: 1,
      total: 6,
    })
    expect(countLines('', languageOf('empty.ts').style)).toEqual({
      code: 0,
      comments: 0,
      blank: 0,
      total: 0,
    })
  })
})

describe('src stats / src loc', () => {
  test('breaks down lines by language and by top-level folder, with --top and --json', async () => {
    const dir = temp('stats-basic-')

    write(dir, 'src/app.ts', '// app\nexport const a = 1\n\nexport const b = 2\n')
    write(dir, 'src/util.ts', 'export const u = 1\n')
    write(dir, 'scripts/run.py', '# py\ndef go():\n    return 1\n')
    write(dir, 'web/index.php', '<?php\n// hi\necho 1;\n')
    write(dir, 'README.md', '# Title\n\nHello\n')

    const byLang = await analyzeStats([], dir)

    expect(byLang.totals).toEqual({ files: 5, code: 9, comments: 3, blank: 2, total: 14 })
    expect(byLang.groups.map(group => group.name)).toEqual(['TypeScript', 'Markdown', 'PHP', 'Python'])
    expect(byLang.groups[0]).toEqual({ name: 'TypeScript', files: 2, code: 3, comments: 1, blank: 1, total: 5 })

    const byDir = runSrc(dir, ['stats', '--by-dir', '--top', '2', '--json'])

    expect(byDir.code).toBe(0)

    const parsed = JSON.parse(byDir.out) as { totals: { files: number, code: number }, groups: { name: string, files: number, code: number }[] }

    expect(parsed.totals.files).toBe(5)
    expect(parsed.groups).toHaveLength(2)
    expect(parsed.groups[0]).toMatchObject({ name: 'src', files: 2, code: 3 })

    // Alias `loc` works identically.
    const alias = runSrc(dir, ['loc', 'src', '--by-dir'])

    expect(alias.code).toBe(0)
    expect(alias.out).toContain('Total')
    expect(alias.out).toContain('.')
  })

  test('respects .gitignore inside a git repository', () => {
    const dir = temp('stats-gitignore-')

    Bun.spawnSync(['git', 'init', '-q', '-b', 'main'], { cwd: dir, env: ENV })
    write(dir, '.gitignore', 'ignored/\n')
    write(dir, 'src/main.ts', 'export const ok = 1\n')
    write(dir, 'ignored/huge.ts', 'const a = 1\nconst b = 2\nconst c = 3\n')

    const res = runSrc(dir, ['stats', '--json'])

    expect(res.code).toBe(0)

    const parsed = JSON.parse(res.out) as { totals: { files: number }, groups: { name: string, code: number }[] }

    expect(parsed.groups.find(group => group.name === 'TypeScript')?.code).toBe(1)
  })

  test('exits 1 when no readable files exist and 2 on usage errors', () => {
    const empty = temp('stats-empty-')

    expect(runSrc(empty, ['stats']).code).toBe(1)
    expect(runSrc(empty, ['stats', 'missing-dir']).code).toBe(2)
    expect(runSrc(empty, ['stats', '--top', '0']).code).toBe(2)
    expect(runSrc(empty, ['stats', '--help']).code).toBe(0)
    expect(runSrc(empty, ['stats', '--nope']).code).toBe(2)
  })
})
