import type { ApiReport } from '../src'
import { chmodSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, test } from 'bun:test'
import { API_HINT, apiChangeLine, runApi } from '../src'
import { tempDirs } from '../src/test'

const temp = tempDirs()
const REAL_PATH = process.env.PATH

const REPORT: ApiReport = { name: 'kay', from: '1.0.0', to: '1.1.0', level: 'minor', breaking: 0, changes: [] }

// An `api` script first on PATH that logs its cwd and args, prints stdout, writes stderr and exits with code.
function fakeApi(code: number, stdout: string, stderr = ''): string {
  const dir = temp('api-report-')

  writeFileSync(join(dir, 'api'), `#!/bin/sh\necho "$PWD $*" > "$0.log"\ncat <<'EOF'\n${stdout}\nEOF\ncat >&2 <<'EOF'\n${stderr}\nEOF\nexit ${code}\n`)
  chmodSync(join(dir, 'api'), 0o755)
  process.env.PATH = `${dir}:${REAL_PATH}`

  return join(dir, 'api.log')
}

afterEach(() => {
  process.env.PATH = REAL_PATH
})

describe('runApi', () => {
  test('is undefined when no api bin is on PATH', async () => {
    process.env.PATH = temp('api-none-')

    expect(await runApi(['diff'], '/')).toBeUndefined()
  })

  test('runs the bin in the folder with the arguments and returns the report', async () => {
    const log = fakeApi(0, JSON.stringify(REPORT))
    const cwd = temp('api-cwd-')

    expect(await runApi(['diff', 'x', '--json'], cwd)).toEqual(REPORT)
    expect(await Bun.file(log).text()).toBe(`${realpathSync(cwd)} diff x --json\n`)
  })

  test('reads the report of exit 1, the breaking one', async () => {
    fakeApi(1, JSON.stringify({ ...REPORT, breaking: 1 }))

    expect(await runApi([], '/')).toMatchObject({ breaking: 1 })
  })

  test('reports the message of exit 2, not its JSON', async () => {
    fakeApi(2, JSON.stringify(REPORT), '{"error":"no tsconfig","code":2}')

    expect(await runApi([], '/')).toEqual({ error: 'no tsconfig' })
  })

  test('refuses JSON without changes, as another program named api would print', async () => {
    fakeApi(0, '{"name":"x"}')

    expect(await runApi([], '/')).toEqual({ error: 'api printed no report' })
  })

  test('refuses JSON whose name is not a string', async () => {
    fakeApi(0, '{"name":1,"changes":[]}')

    expect(await runApi([], '/')).toEqual({ error: 'api printed no report' })
  })

  test('refuses a JSON null', async () => {
    fakeApi(0, 'null')

    expect(await runApi([], '/')).toEqual({ error: 'api printed no report' })
  })

  test('refuses output that is not JSON, naming the stderr when there is some', async () => {
    fakeApi(0, 'hello', 'it broke')

    expect(await runApi([], '/')).toEqual({ error: 'it broke' })
  })

  test('refuses output that is not JSON and has no stderr', async () => {
    fakeApi(0, 'hello')

    expect(await runApi([], '/')).toEqual({ error: 'api printed no report' })
  })
})

describe('apiChangeLine', () => {
  const change = { entry: '.', name: 'build', kind: 'changed' as const, breaking: true, reasons: ['required b added', 'export removed'] }

  test('joins the reasons after the name', () => {
    expect(apiChangeLine(change)).toBe('build: required b added; export removed')
  })

  test('prefixes an entry point other than the main one', () => {
    expect(apiChangeLine({ ...change, entry: './progress', name: 'Progress' })).toBe('./progress Progress: required b added; export removed')
  })

  test('says the kind when there is no reason', () => {
    expect(apiChangeLine({ ...change, kind: 'added', reasons: [] })).toBe('build: added')
  })
})

test('the hint names the install command', () => {
  expect(API_HINT).toBe('api bin not found, API changes not checked: bun install -g @kaynooo/cli-api')
})
