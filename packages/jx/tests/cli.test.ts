import { chmodSync, lstatSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function jx(args: string[], stdin?: string, extraEnv?: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1', ...extraEnv },
  })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('jx get', () => {
  test('queries JSON, JSONC, YAML, TOML, JSONL and CSV files', () => {
    const dir = temp()
    const jsonFile = join(dir, 'a.json')
    const jsoncFile = join(dir, 'a.jsonc')
    const yamlFile = join(dir, 'a.yaml')
    const tomlFile = join(dir, 'a.toml')
    const jsonlFile = join(dir, 'a.jsonl')
    const csvFile = join(dir, 'a.csv')

    writeFileSync(jsonFile, JSON.stringify({ items: [{ status: 'ok', msg: 'hi' }, { status: 'error', msg: 'boom' }] }))
    writeFileSync(jsoncFile, '{\n  // comment\n  "name": "jx",\n}\n')
    writeFileSync(yamlFile, 'server:\n  port: 8080\n')
    writeFileSync(tomlFile, '[server]\nhost = "127.0.0.1"\n')
    writeFileSync(jsonlFile, '{"level":"info","msg":"up"}\n{"level":"error","msg":"fail"}\n')
    writeFileSync(csvFile, 'name,score\nalice,10\nbob,20\n')

    expect(jx(['get', 'items[?status==error].msg', jsonFile])).toMatchObject({ code: 0, out: '[\n  "boom"\n]\n' })
    expect(jx(['get', '-r', 'items[?status==error].msg', jsonFile])).toMatchObject({ code: 0, out: 'boom\n' })
    expect(jx(['get', '-r', '.name', jsoncFile])).toMatchObject({ code: 0, out: 'jx\n' })
    expect(jx(['get', '.server.port', yamlFile])).toMatchObject({ code: 0, out: '8080\n' })
    expect(jx(['get', '-r', 'server.host', tomlFile])).toMatchObject({ code: 0, out: '127.0.0.1\n' })
    expect(jx(['get', '-r', '[?level==error].msg', jsonlFile])).toMatchObject({ code: 0, out: 'fail\n' })
    expect(jx(['get', '[1].score', csvFile])).toMatchObject({ code: 0, out: '20\n' })
  })

  test('supports default command, --compact, --json, stdin and error exit codes', () => {
    const dir = temp()
    const file = join(dir, 'data.json')

    writeFileSync(file, JSON.stringify({ a: { b: [1, 2] } }))

    expect(jx(['.a.b', '--compact', file])).toMatchObject({ code: 0, out: '[1,2]\n' })
    expect(jx(['get', '--json', '.a', file])).toMatchObject({ code: 0 })
    expect(JSON.parse(jx(['get', '--json', '.a', file]).out)).toEqual({ b: [1, 2] })
    expect(jx(['get', '-r', '.hello'], '{"hello":"world"}\n')).toMatchObject({ code: 0, out: 'world\n' })
    expect(jx(['get', '--format', 'yaml', '-r', '.env'], 'env: staging\n')).toMatchObject({ code: 0, out: 'staging\n' })

    expect(jx(['get', '.nope', file]).code).toBe(1)
    expect(jx(['get', '.', join(dir, 'missing.json')]).code).toBe(1)
    expect(jx(['get']).code).toBe(2)
  })
})

describe('jx shape', () => {
  test('inspects structure, masks secrets by default, and respects --no-mask and --depth', () => {
    const dir = temp()
    const file = join(dir, 'config.json')
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature12345'

    writeFileSync(file, JSON.stringify({
      service: 'api',
      apiKey: 'super-secret-api-key',
      dbPassword: 'hunter2',
      note: `token=${jwt}`,
      deep: { level2: { level3: { leaf: 42 } } },
    }))

    const masked = jx(['shape', file])

    expect(masked.code).toBe(0)
    expect(masked.out).toContain('service: string')
    expect(masked.out).toContain('***')
    expect(masked.out).not.toContain('super-secret-api-key')
    expect(masked.out).not.toContain('hunter2')
    expect(masked.out).not.toContain(jwt)

    const unmasked = jx(['shape', '--no-mask', file])

    expect(unmasked.code).toBe(0)
    expect(unmasked.out).toContain('super-secret-api-key')
    expect(unmasked.out).toContain('hunter2')

    const shallow = jx(['shape', '--depth', '2', '--json', file])

    expect(shallow.code).toBe(0)

    const parsed = JSON.parse(shallow.out) as { format: string, schema: { keys: { deep: { keys: { level2: { truncated?: boolean } } } } } }

    expect(parsed.format).toBe('json')
    expect(parsed.schema.keys.deep.keys.level2.truncated).toBe(true)
  })

  test('summarizes JSONL and CSV with optional keys and distinct counts', () => {
    const jsonl = [
      '{"id":1,"level":"info","extra":"x"}',
      '{"id":2,"level":"error"}',
      '{"id":3,"level":"info","extra":null}',
    ].join('\n')

    const res = jx(['shape', '--json'], jsonl)

    expect(res.code).toBe(0)

    const body = JSON.parse(res.out) as { format: string, count: number, schema: { item: { keys: { extra: { optional: boolean, types: string[] }, level: { distinct: number } } } } }

    expect(body.format).toBe('jsonl')
    expect(body.count).toBe(3)
    expect(body.schema.item.keys.extra.optional).toBe(true)
    expect(body.schema.item.keys.extra.types).toEqual(['string', 'null'])
    expect(body.schema.item.keys.level.distinct).toBe(2)
  })
})

describe('jx diff', () => {
  test('compares across formats ignoring key order, supports --ignore and exit codes', () => {
    const dir = temp()
    const aJson = join(dir, 'a.json')
    const bYaml = join(dir, 'b.yaml')
    const cJson = join(dir, 'c.json')

    writeFileSync(aJson, JSON.stringify({ b: 2, a: 1, meta: { ts: '2025-01-01' } }))
    writeFileSync(bYaml, 'a: 1\nb: 2\nmeta:\n  ts: "2025-01-01"\n')
    writeFileSync(cJson, JSON.stringify({ a: 1, b: 3, added: true, meta: { ts: '2026-01-01' } }))

    expect(jx(['diff', aJson, bYaml])).toMatchObject({ code: 0, out: expect.stringContaining('no differences') })

    const diffed = jx(['diff', aJson, cJson])

    expect(diffed.code).toBe(1)
    expect(diffed.out).toContain('+ $.added: true')
    expect(diffed.out).toContain('~ $.b: 2 -> 3')
    expect(diffed.out).toContain('~ $.meta.ts: "2025-01-01" -> "2026-01-01"')

    const ignored = jx(['diff', '--ignore', 'meta.ts', '--ignore', 'added', '--json', aJson, cJson])

    expect(ignored.code).toBe(1)

    const parsed = JSON.parse(ignored.out) as { equal: boolean, changes: { path: string }[] }

    expect(parsed.equal).toBe(false)
    expect(parsed.changes.map(c => c.path)).toEqual(['$.b'])
  })

  test('supports stdin as one side of diff', () => {
    const dir = temp()
    const file = join(dir, 'a.json')

    writeFileSync(file, '{"x":1}\n')
    expect(jx(['diff', file, '-'], '{"x": 1}').code).toBe(0)
    expect(jx(['diff', '-', '-'], '{}').code).toBe(2)
  })
})

describe('jx set and jx del', () => {
  test('patches JSON, YAML and TOML atomically with --dry-run and --diff', () => {
    const dir = temp()
    const jsonFile = join(dir, 'cfg.json')
    const yamlFile = join(dir, 'cfg.yaml')
    const tomlFile = join(dir, 'cfg.toml')

    writeFileSync(jsonFile, JSON.stringify({ port: 3000, tags: ['a'] }, null, 2))
    writeFileSync(yamlFile, 'debug: false\nport: 3000\n')
    writeFileSync(tomlFile, '[server]\nport = 3000\n')

    const dry = jx(['set', '--dry-run', jsonFile, 'port=8080'])

    expect(dry.code).toBe(0)
    expect(dry.out).toContain('would:')
    expect(JSON.parse(readFileSync(jsonFile, 'utf8'))).toEqual({ port: 3000, tags: ['a'] })

    const diffOnly = jx(['set', '--diff', jsonFile, 'port=8080'])

    expect(diffOnly.code).toBe(0)
    expect(diffOnly.out).toContain('~ $.port: 3000 -> 8080')
    expect(JSON.parse(readFileSync(jsonFile, 'utf8'))).toEqual({ port: 3000, tags: ['a'] })

    expect(jx(['set', jsonFile, 'port=8080', 'nested.enabled=true', 'tags[]=b']).code).toBe(0)
    expect(JSON.parse(readFileSync(jsonFile, 'utf8'))).toEqual({ port: 8080, tags: ['a', 'b'], nested: { enabled: true } })

    expect(jx(['set', '--string', jsonFile, 'pin=0123']).code).toBe(0)
    expect((JSON.parse(readFileSync(jsonFile, 'utf8')) as { pin: string }).pin).toBe('0123')

    expect(jx(['set', yamlFile, 'debug=true', 'host=localhost']).code).toBe(0)
    expect(jx(['get', '-r', 'host', yamlFile]).out).toBe('localhost\n')

    expect(jx(['set', tomlFile, 'server.port=9090']).code).toBe(0)
    expect(jx(['get', 'server.port', tomlFile]).out).toBe('9090\n')

    expect(jx(['del', '--dry-run', jsonFile, 'pin']).code).toBe(0)
    expect((JSON.parse(readFileSync(jsonFile, 'utf8')) as { pin: string }).pin).toBe('0123')

    expect(jx(['del', jsonFile, 'pin', 'tags[0]']).code).toBe(0)
    expect(JSON.parse(readFileSync(jsonFile, 'utf8'))).toEqual({ port: 8080, tags: ['b'], nested: { enabled: true } })

    expect(jx(['del', jsonFile, 'nonexistent']).code).toBe(1)
  })
})

describe('jx set and jx del keep what they do not touch', () => {
  test('JSON and JSONC comments and trailing commas survive set and del', () => {
    const dir = temp()
    const jsoncFile = join(dir, 'a.jsonc')
    const jsonFile = join(dir, 'a.json')
    const source = '{\n  // keep me\n  "port": 3000, /* inline */\n  "drop": 1,\n  "tags": ["a"],\n}\n'

    writeFileSync(jsoncFile, source)
    writeFileSync(jsonFile, source)

    for (const file of [jsoncFile, jsonFile]) {
      expect(jx(['set', file, 'port=8080']).code).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe('{\n  // keep me\n  "port": 8080, /* inline */\n  "drop": 1,\n  "tags": ["a"],\n}\n')
      expect(jx(['del', file, 'drop']).code).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe('{\n  // keep me\n  "port": 8080, /* inline */\n  "tags": ["a"],\n}\n')
    }
  })

  test('YAML comments, anchors, block scalars and CRLF survive set and del', () => {
    const dir = temp()
    const file = join(dir, 'a.yaml')
    const lines = ['# top', '# the base', 'base: &base', '  retries: 3', 'text: |', '  keep', '  this', 'copy: *base', 'port: 3000 # the port', 'drop: 1']

    writeFileSync(file, `${lines.join('\r\n')}\r\n`)

    expect(jx(['set', file, 'port=8080']).code).toBe(0)
    expect(jx(['del', file, 'drop']).code).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(`${lines.slice(0, 8).join('\r\n')}\r\nport: 8080 # the port\r\n`)
  })

  test('TOML refuses set and del while the file has comments, and keeps table order otherwise', () => {
    const dir = temp()
    const commented = join(dir, 'c.toml')
    const plain = join(dir, 'p.toml')
    const source = '# note\n[b]\nx = 1\n\n[a]\ny = "# not a comment"\n'

    writeFileSync(commented, source)
    writeFileSync(plain, '[b]\nx = 1\n\n[a]\ny = "# not a comment"\n')

    for (const args of [['set', commented, 'b.x=2'], ['del', commented, 'b.x']]) {
      const res = jx(args)

      expect(res.code).toBe(1)
      expect(res.err).toContain('comments')
    }

    expect(readFileSync(commented, 'utf8')).toBe(source)
    expect(jx(['set', plain, 'b.x=2']).code).toBe(0)
    expect(readFileSync(plain, 'utf8')).toBe('[b]\nx = 2\n\n[a]\ny = "# not a comment"\n')
  })

  test('set keeps the file mode and writes through a symlink', () => {
    const dir = temp()
    const real = join(dir, 'real.json')
    const link = join(dir, 'link.json')

    writeFileSync(real, '{"a":1}\n')
    chmodSync(real, 0o600)
    symlinkSync(real, link)

    expect(jx(['set', link, 'a=2']).code).toBe(0)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(statSync(real).mode & 0o777).toBe(0o600)
    expect(readFileSync(real, 'utf8')).toBe('{"a":2}\n')
  })

  test('a set that changes nothing says so and leaves the file untouched', () => {
    const dir = temp()
    const file = join(dir, 'a.json')

    writeFileSync(file, '{ "a":1 }')
    utimesSync(file, 1000, 1000)

    const res = jx(['set', file, 'a=1'])

    expect(res.code).toBe(0)
    expect(res.out).toContain('no changes')
    expect(readFileSync(file, 'utf8')).toBe('{ "a":1 }')
    expect(statSync(file).mtimeMs).toBe(1_000_000)
  })

  test('set refuses null in TOML and stores a __proto__ key as data', () => {
    const dir = temp()
    const toml = join(dir, 'a.toml')
    const json = join(dir, 'a.json')

    writeFileSync(toml, 'a = 1\n')
    writeFileSync(json, '{"a":1}\n')

    const refused = jx(['set', toml, 'b=null'])

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('null')
    expect(readFileSync(toml, 'utf8')).toBe('a = 1\n')

    expect(jx(['set', json, '__proto__=5'])).toMatchObject({ code: 0, out: expect.stringContaining('1 change') })
    expect(readFileSync(json, 'utf8')).toContain('"__proto__": 5')
  })
})

describe('jx parses data without losing it', () => {
  test('a .json file with trailing data is a parse error and set leaves it alone', () => {
    const dir = temp()
    const file = join(dir, 'a.json')

    writeFileSync(file, '{"a":1}{"a":2}')

    expect(jx(['get', '.a', file]).code).toBe(1)
    expect(jx(['set', file, 'a=3']).code).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe('{"a":1}{"a":2}')
  })

  test('TOML dates diff, set and shape as dates', () => {
    const dir = temp()
    const a = join(dir, 'a.toml')
    const b = join(dir, 'b.toml')

    writeFileSync(a, 'day = 1979-05-27\nname = "x"\n')
    writeFileSync(b, 'day = 1979-05-28\nname = "x"\n')

    const diffed = jx(['diff', a, b])

    expect(diffed.code).toBe(1)
    expect(diffed.out).toContain('~ $.day: "1979-05-27" -> "1979-05-28"')
    expect(jx(['diff', a, a]).code).toBe(0)
    expect(jx(['set', a, 'name=y']).code).toBe(0)
    expect(readFileSync(a, 'utf8')).toBe('day = 1979-05-27\nname = "y"\n')
    expect(jx(['shape', b]).out).toContain('day: date')
    expect(jx(['get', '-r', 'day', b]).out).toBe('1979-05-28\n')
  })

  test('integers above 2^53 survive get, set on another key and diff', () => {
    const dir = temp()
    const json = join(dir, 'a.json')
    const yaml = join(dir, 'a.yaml')
    const other = join(dir, 'b.json')

    writeFileSync(json, '{"id": 12345678901234567890, "n": 1}\n')
    writeFileSync(yaml, 'id: 12345678901234567890\nn: 1\n')
    writeFileSync(other, '{"id": 12345678901234567891, "n": 1}\n')

    expect(jx(['get', '.id', json]).out).toBe('12345678901234567890\n')
    expect(jx(['get', '--compact', '.', json]).out).toBe('{"id":12345678901234567890,"n":1}\n')
    expect(jx(['get', '.id', yaml]).out).toBe('12345678901234567890\n')
    expect(jx(['set', json, 'n=2']).code).toBe(0)
    expect(readFileSync(json, 'utf8')).toBe('{"id": 12345678901234567890, "n": 2}\n')
    expect(jx(['set', yaml, 'n=2']).code).toBe(0)
    expect(readFileSync(yaml, 'utf8')).toBe('id: 12345678901234567890\nn: 2\n')
    expect(jx(['diff', json, other])).toMatchObject({ code: 1, out: expect.stringContaining('12345678901234567891') })
    expect(jx(['diff', json, yaml]).code).toBe(0)
    expect(jx(['set', json, 'id=12345678901234567891', 'n=1']).code).toBe(0)
    expect(jx(['diff', json, other]).code).toBe(0)
  })
})

describe('jx group and jx stats', () => {
  test('group on a million distinct keys prints the top groups', () => {
    const rows = Array.from({ length: 1_000_000 }, (_, i) => `{"k":"key${i}"}`).join('\n')
    const res = jx(['group', 'k'], rows)

    expect(res.err).toBe('')
    expect(res.code).toBe(0)
    expect(res.out).toContain('key0 ')
    expect(res.out).toContain('999950 more')
  }, 30_000)

  test('groups JSONL from stdin and CSV files with --where and --top', () => {
    const logs = [
      '{"level":"info","route":"/health","latency":10}',
      '{"level":"error","route":"/pay","latency":250}',
      '{"level":"error","route":"/pay","latency":300}',
      '{"level":"error","route":"/login","latency":150}',
      '{"level":"warn","route":"/pay","latency":80}',
    ].join('\n')

    const res = jx(['group', '--json', 'level'], logs)

    expect(res.code).toBe(0)

    const body = JSON.parse(res.out) as { total: number, groups: { key: string, count: number, percent: number }[] }

    expect(body.total).toBe(5)
    expect(body.groups).toEqual([
      { key: 'error', count: 3, percent: 0.6 },
      { key: 'info', count: 1, percent: 0.2 },
      { key: 'warn', count: 1, percent: 0.2 },
    ])

    const filtered = jx(['group', '--where', 'level==error', '--top', '1', 'route'], logs)

    expect(filtered.code).toBe(0)
    expect(filtered.out).toContain('/pay')
    expect(filtered.out).toContain('1 more')
  })

  test('computes stats with percentiles, mean, sum, --where and sparkline', () => {
    const dir = temp()
    const csvFile = join(dir, 'req.csv')

    writeFileSync(csvFile, 'status,ms\n200,10\n200,20\n200,30\n200,40\n200,100\n500,999\n200,bad\n')

    const res = jx(['stats', '--where', 'status==200', '--json', 'ms', csvFile])

    expect(res.code).toBe(0)

    const stats = JSON.parse(res.out) as { count: number, skipped: number, min: number, p50: number, max: number, mean: number, sum: number, histogram: number[] }

    expect(stats.count).toBe(5)
    expect(stats.skipped).toBe(1)
    expect(stats.min).toBe(10)
    expect(stats.p50).toBe(30)
    expect(stats.max).toBe(100)
    expect(stats.mean).toBe(40)
    expect(stats.sum).toBe(200)
    expect(stats.histogram.length).toBeGreaterThan(0)

    const human = jx(['stats', '--where', 'status==200', 'ms', csvFile])

    expect(human.code).toBe(0)
    expect(human.out).toContain('p95')
    expect(human.out).toContain('dist')

    expect(jx(['stats', 'status', join(dir, 'missing.csv')]).code).toBe(1)
    expect(jx(['stats', 'name'], '[{"name":"a"}]').code).toBe(1)
  })
})

describe('jx CLI metadata, completions and exit codes', () => {
  test('answers --help, --help=json, __complete and unknown options', () => {
    const helpJson = jx(['--help'], undefined, { KIT_HELP: 'json' })

    expect(helpJson.code).toBe(0)

    const described = JSON.parse(helpJson.out) as { summary: string, replaces: string, examples: { line: string }[] }

    expect(described.summary).not.toBe('')
    expect(described.replaces).not.toBe('')
    expect(described.examples.length).toBeGreaterThanOrEqual(2)
    expect(described.examples.every(({ line }) => line.includes('jx'))).toBe(true)

    expect(jx(['__complete', ''])).toMatchObject({ code: 0, err: '' })

    for (const cmd of ['get', 'shape', 'diff', 'set', 'del', 'group', 'stats']) {
      expect(jx([cmd, '--help']).code).toBe(0)
      expect(jx([cmd, '--no-such-option']).code).toBe(2)
    }
  })
})
