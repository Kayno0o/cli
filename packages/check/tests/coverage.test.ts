import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Exit } from '@kaynooo/cli-kit'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { check } from '../src/check'
import { evaluateCoverage, parseCoverage, parseThreshold, withCoverageCommand } from '../src/coverage'

const temp = tempDirs()
const RUNTIME = temp('coverage-runtime-')

process.env.XDG_RUNTIME_DIR = RUNTIME

async function exitOf(run: Promise<number>): Promise<{ code: number, message: string }> {
  try {
    const code = await run

    return { code, message: '' }
  }
  catch (error) {
    if (error instanceof Exit)
      return { code: error.code, message: error.message }

    throw error
  }
}

describe('parseThreshold', () => {
  test('accepts numbers between 0 and 100 inclusive', () => {
    expect(parseThreshold('0')).toBe(0)
    expect(parseThreshold('80')).toBe(80)
    expect(parseThreshold('85.5')).toBe(85.5)
    expect(parseThreshold('100')).toBe(100)
  })

  test('rejects invalid or out-of-range thresholds with exit 2', () => {
    for (const bad of ['', 'abc', '-5', '101', '80%']) {
      let caught: unknown

      try {
        parseThreshold(bad)
      }
      catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(Exit)
      expect((caught as Exit).code).toBe(2)
    }
  })
})

describe('withCoverageCommand', () => {
  test('appends coverage flags for bun test, vitest, jest, and pytest without duplicating', async () => {
    const dir = temp('cov-cmd-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: {
        test: 'bun test',
        vitestBare: 'vitest',
        vitestRun: 'bunx vitest run',
        jest: 'npx jest',
        already: 'bun test --coverage',
        custom: 'sh run.sh',
      },
    }))

    expect(await withCoverageCommand({ name: 'test', command: 'bun run test', source: 'package.json' }, dir)).toEqual({ command: 'bun run test -- --coverage', note: 'coverage' })
    expect(await withCoverageCommand({ name: 'vitestBare', command: 'bun run vitestBare', source: 'package.json' }, dir)).toEqual({ command: 'bun run vitestBare -- --run --coverage', note: 'coverage' })
    expect(await withCoverageCommand({ name: 'vitestRun', command: 'bun run vitestRun', source: 'package.json' }, dir)).toEqual({ command: 'bun run vitestRun -- --coverage', note: 'coverage' })
    expect(await withCoverageCommand({ name: 'jest', command: 'bun run jest', source: 'package.json' }, dir)).toEqual({ command: 'bun run jest -- --coverage', note: 'coverage' })
    expect(await withCoverageCommand({ name: 'already', command: 'bun run already', source: 'package.json' }, dir)).toEqual({ command: 'bun run already' })
    expect(await withCoverageCommand({ name: 'custom', command: 'bun run custom', source: 'package.json' }, dir)).toEqual({ command: 'bun run custom' })
    expect(await withCoverageCommand({ name: 'test', command: 'uv run pytest', source: 'pytest' }, dir)).toEqual({ command: 'uv run pytest --cov', note: 'coverage' })
  })
})

describe('parseCoverage', () => {
  test('parses bun test coverage table', () => {
    const output = [
      'bun test v1.4.5',
      '-----------|---------|---------|-------------------',
      'File       | % Funcs | % Lines | Uncovered Line #s',
      '-----------|---------|---------|-------------------',
      'All files  |   75.00 |   82.50 |',
      ' src/a.ts  |  100.00 |  100.00 |',
      ' src/b.ts  |   50.00 |   65.00 | 10-14, 22',
      '-----------|---------|---------|-------------------',
      '',
      ' 2 pass',
    ].join('\n')

    const parsed = parseCoverage(output)

    expect(parsed).toEqual({
      format: 'bun',
      overall: { lines: 82.5, functions: 75 },
      files: [
        { file: 'src/a.ts', lines: 100, functions: 100 },
        { file: 'src/b.ts', lines: 65, functions: 50, uncovered: '10-14, 22' },
      ],
    })
  })

  test('parses vitest / v8 / istanbul table including directory headers', () => {
    const output = [
      ' % Coverage report from v8',
      '-------------------|---------|----------|---------|---------|-------------------',
      'File               | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s',
      '-------------------|---------|----------|---------|---------|-------------------',
      'All files          |   78.57 |    66.66 |   75.00 |   80.00 |',
      ' src               |   85.00 |    70.00 |   80.00 |   85.00 |',
      '  index.ts         |   90.00 |    75.00 |  100.00 |   90.00 | 12-15',
      '  utils.ts         |   70.00 |    50.00 |   60.00 |   72.50 | 4, 8-11',
      ' src/sub           |   60.00 |    50.00 |   50.00 |   60.00 |',
      '  helper.ts        |   60.00 |    50.00 |   50.00 |   60.00 | 3-9',
      '-------------------|---------|----------|---------|---------|-------------------',
    ].join('\n')

    const parsed = parseCoverage(output)

    expect(parsed).toEqual({
      format: 'istanbul',
      overall: { lines: 80, functions: 75, statements: 78.57, branches: 66.66 },
      files: [
        { file: 'src/index.ts', lines: 90, functions: 100, statements: 90, branches: 75, uncovered: '12-15' },
        { file: 'src/utils.ts', lines: 72.5, functions: 60, statements: 70, branches: 50, uncovered: '4, 8-11' },
        { file: 'src/sub/helper.ts', lines: 60, functions: 50, statements: 60, branches: 50, uncovered: '3-9' },
      ],
    })
  })

  test('parses pytest-cov tables with and without branch and missing columns', () => {
    const simple = [
      '---------- coverage: platform linux, python 3.12.0 -----------',
      'Name                 Stmts   Miss  Cover   Missing',
      '--------------------------------------------------',
      'src/app.py              20      4    80%   12-15',
      'src/utils.py            15      6    60%   4, 8-12',
      '--------------------------------------------------',
      'TOTAL                   35     10    71%',
    ].join('\n')

    expect(parseCoverage(simple)).toEqual({
      format: 'pytest',
      overall: { lines: 71 },
      files: [
        { file: 'src/app.py', lines: 80, uncovered: '12-15' },
        { file: 'src/utils.py', lines: 60, uncovered: '4, 8-12' },
      ],
    })

    const withBranch = [
      'Name                 Stmts   Miss Branch BrPart  Cover   Missing',
      '----------------------------------------------------------------',
      'src/app.py              20      4      6      1  77.5%   12-15',
      '----------------------------------------------------------------',
      'TOTAL                   20      4      6      1  77.5%',
    ].join('\n')

    expect(parseCoverage(withBranch)).toEqual({
      format: 'pytest',
      overall: { lines: 77.5 },
      files: [{ file: 'src/app.py', lines: 77.5, uncovered: '12-15' }],
    })
  })

  test('returns undefined when output has no coverage table', () => {
    expect(parseCoverage('all tests passed\n3 pass\n0 fail')).toBeUndefined()
  })
})

describe('evaluateCoverage', () => {
  test('fails when overall or any file line or function coverage is below threshold', () => {
    const report = {
      format: 'bun' as const,
      overall: { lines: 90, functions: 85 },
      files: [
        { file: 'a.ts', lines: 100, functions: 100 },
        { file: 'b.ts', lines: 85, functions: 70 },
      ],
    }

    expect(evaluateCoverage(report, 80)).toEqual({ ok: false, below: [{ file: 'b.ts', lines: 85, functions: 70 }] })
    expect(evaluateCoverage(report, 70)).toEqual({ ok: true, below: [] })
  })
})

describe('check --coverage end-to-end', () => {
  test('runs bun test with coverage, shows only files below threshold, and respects default 80 and custom threshold', async () => {
    const dir = temp('cov-e2e-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'echo lint-should-not-run', test: 'bun test' } }))
    writeFileSync(join(dir, 'covered.ts'), 'export function ok(a: number): number {\n  return a + 1\n}\n')
    writeFileSync(join(dir, 'partial.ts'), 'export function hit(a: number): number {\n  return a + 1\n}\nexport function miss(b: number): number {\n  return b * 2\n}\n')
    writeFileSync(join(dir, 'suite.test.ts'), [
      'import { expect, test } from \'bun:test\'',
      'import { ok } from \'./covered\'',
      'import { hit } from \'./partial\'',
      'test(\'covered and partial\', () => {',
      '  expect(ok(1)).toBe(2)',
      '  expect(hit(2)).toBe(3)',
      '})',
    ].join('\n'))

    // Default threshold (80%): partial.ts is at 50%, so exit 1 and only partial.ts is listed in the table.
    const failedDefault = await capture(async () => check(['--no-slot', '--coverage'], dir))

    expect(failedDefault.result).toBe(1)
    expect(failedDefault.out).toContain('FAIL  test')
    expect(failedDefault.out).toContain('threshold 80%')
    expect(failedDefault.out).toContain('partial.ts')
    expect(failedDefault.out).not.toContain('covered.ts')

    // Lower threshold (40%): all files meet threshold -> exit 0 and compact overall summary.
    const passedCustom = await capture(async () => check(['--no-slot', '--coverage', '40'], dir))

    expect(passedCustom.result).toBe(0)
    expect(passedCustom.out).toContain('ok    test')
    expect(passedCustom.out).toContain('threshold 40%')
    expect(passedCustom.out).toContain('all above threshold')

    // Equals syntax --coverage=40 also works.
    const passedEq = await capture(async () => check(['--no-slot', '--coverage=40'], dir))

    expect(passedEq.result).toBe(0)

    // --coverage --json does not greedily consume --json and defaults threshold to 80.
    const asJson = await capture(async () => check(['--no-slot', '--coverage', '--json'], dir))
    const payload = JSON.parse(asJson.out) as {
      threshold: number
      ok: boolean
      steps: {
        name: string
        ok: boolean
        testsOk: boolean
        coverageOk: boolean
        coverage: { format: string, overall: { lines: number, functions?: number }, below: { file: string }[], files: { file: string }[] }
      }[]
    }

    expect(asJson.result).toBe(1)
    expect(payload.threshold).toBe(80)
    expect(payload.ok).toBe(false)
    expect(payload.steps).toHaveLength(1)
    expect(payload.steps[0]?.name).toBe('test')
    expect(payload.steps[0]?.testsOk).toBe(true)
    expect(payload.steps[0]?.coverageOk).toBe(false)
    expect(payload.steps[0]?.coverage.format).toBe('bun')
    expect(payload.steps[0]?.coverage.below.map(f => f.file)).toEqual(['partial.ts'])
    expect(payload.steps[0]?.coverage.files).toHaveLength(2)

    // --coverage --list reflects the augmented coverage command.
    const listed = await capture(async () => check(['--coverage', '--list'], dir))

    expect(listed.result).toBe(0)
    expect(listed.out).toContain('bun run test -- --coverage')
  })

  test('--coverage does not greedily consume a positional workspace path', async () => {
    const root = temp('cov-pos-')
    const appDir = join(root, 'app')

    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }))
    writeFileSync(join(appDir, 'calc.ts'), 'export const double = (n: number) => n * 2\n')
    writeFileSync(join(appDir, 'calc.test.ts'), 'import { expect, test } from \'bun:test\'\nimport { double } from \'./calc\'\ntest(\'double\', () => expect(double(2)).toBe(4))\n')

    const { result, out } = await capture(async () => check(['--no-slot', '--coverage', 'app', '--json'], root))
    const payload = JSON.parse(out) as { threshold: number, ok: boolean, steps: { name: string }[] }

    expect(result).toBe(0)
    expect(payload.threshold).toBe(80)
    expect(payload.ok).toBe(true)
    expect(payload.steps[0]?.name).toBe('app/test')
  })

  test('fails when tests fail or when no coverage table is emitted, and rejects bad usage with exit 2', async () => {
    const dir = temp('cov-fail-')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo no table here' } }))

    const missingTable = await capture(async () => check(['--no-slot', '--coverage'], dir))

    expect(missingTable.result).toBe(1)
    expect(missingTable.out).toContain('no coverage report found in output')

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo fail && exit 1' } }))

    const testFailed = await capture(async () => check(['--no-slot', '--coverage', '--json'], dir))
    const payload = JSON.parse(testFailed.out) as { ok: boolean, steps: { testsOk: boolean, coverageOk: boolean }[] }

    expect(testFailed.result).toBe(1)
    expect(payload.ok).toBe(false)
    expect(payload.steps[0]?.testsOk).toBe(false)
    expect(payload.steps[0]?.coverageOk).toBe(false)

    expect((await exitOf(check(['--coverage=150'], dir))).code).toBe(2)
    expect((await exitOf(check(['--coverage=abc'], dir))).code).toBe(2)
    expect((await exitOf(check(['--fix', '--coverage'], dir))).code).toBe(2)
    expect((await exitOf(check(['--watch', '--coverage'], dir))).code).toBe(2)

    const noTest = temp('cov-notest-')

    writeFileSync(join(noTest, 'package.json'), JSON.stringify({ scripts: { lint: 'true' } }))
    expect((await exitOf(check(['--coverage'], noTest))).code).toBe(2)
  })
})
