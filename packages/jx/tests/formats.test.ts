import { describe, expect, test } from 'bun:test'
import { cloneData, detectFormatFromPath, normalizeFormat, parseAutoStdin, parseCsv, parseData } from '../src/formats'

describe('format detection and normalization', () => {
  test('normalizes aliases', () => {
    expect(normalizeFormat('json')).toBe('json')
    expect(normalizeFormat('JSONC')).toBe('jsonc')
    expect(normalizeFormat('yml')).toBe('yaml')
    expect(normalizeFormat('ndjson')).toBe('jsonl')
    expect(normalizeFormat('toml')).toBe('toml')
    expect(normalizeFormat('csv')).toBe('csv')
    expect(normalizeFormat('xml')).toBeUndefined()
  })

  test('detects format from file extension', () => {
    expect(detectFormatFromPath('config.json')).toBe('json')
    expect(detectFormatFromPath('tsconfig.jsonc')).toBe('jsonc')
    expect(detectFormatFromPath('deploy.yml')).toBe('yaml')
    expect(detectFormatFromPath('deploy.yaml')).toBe('yaml')
    expect(detectFormatFromPath('Cargo.toml')).toBe('toml')
    expect(detectFormatFromPath('events.jsonl')).toBe('jsonl')
    expect(detectFormatFromPath('events.ndjson')).toBe('jsonl')
    expect(detectFormatFromPath('users.csv')).toBe('csv')
    expect(detectFormatFromPath('-')).toBeUndefined()
    expect(detectFormatFromPath(undefined)).toBeUndefined()
  })
})

describe('cloneData', () => {
  test('copies tables and arrays, keeps a __proto__ key as data and shares dates', () => {
    const date = (Bun.TOML.parse('d = 1979-05-27') as { d: object }).d
    const source = JSON.parse('{"__proto__": {"x": 1}, "list": [{"y": 2}], "d": null}') as Record<string, unknown>
    const copy = cloneData({ ...source, d: date }) as Record<string, unknown>

    expect(Object.keys(copy)).toEqual(['__proto__', 'list', 'd'])
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype)
    expect(copy.d).toBe(date)
    expect(copy.list).not.toBe(source.list)
    expect(copy.list).toEqual([{ y: 2 }])
  })
})

describe('parseData across formats', () => {
  test('parses JSON and JSONC with comments and trailing commas', () => {
    const jsonc = `{
      // line comment
      "name": "jx",
      /* block comment */
      "ports": [80, 443,],
    }`

    expect(parseData('jsonc', jsonc)).toEqual({ name: 'jx', ports: [80, 443] })
    expect(parseData('json', '{"ok":true}')).toEqual({ ok: true })
  })

  test('parses YAML and TOML', () => {
    expect(parseData('yaml', 'service:\n  name: api\n  replicas: 3\n')).toEqual({ service: { name: 'api', replicas: 3 } })
    expect(parseData('toml', '[server]\nhost = "localhost"\nport = 8080\n')).toEqual({ server: { host: 'localhost', port: 8080 } })
  })

  test('parses JSONL skipping blank lines and reporting line numbers on error', () => {
    expect(parseData('jsonl', '{"a":1}\n\n{"a":2}\r\n')).toEqual([{ a: 1 }, { a: 2 }])
    expect(() => parseData('jsonl', '{"a":1}\n{bad}\n')).toThrow(/line 2/)
  })

  test('parses RFC 4180 CSV with quotes, escapes, newlines and safe type coercion', () => {
    const csv = '\uFEFFname,age,active,zip,snowflake,note\r\n"Alice, A.",30,true,01234,12345678901234567890,"says ""hi""\nline2"\r\nBob,,false,"42",100,\r\n'

    expect(parseCsv(csv)).toEqual([
      {
        name: 'Alice, A.',
        age: 30,
        active: true,
        zip: '01234',
        snowflake: '12345678901234567890',
        note: 'says "hi"\nline2',
      },
      {
        name: 'Bob',
        age: null,
        active: false,
        zip: '42',
        snowflake: 100,
        note: null,
      },
    ])
  })

  test('auto-detects JSON vs JSONL on stdin', () => {
    expect(parseAutoStdin('{"a": 1}')).toEqual({ format: 'json', data: { a: 1 } })
    expect(parseAutoStdin('{"a": 1}\n{"a": 2}\n')).toEqual({ format: 'jsonl', data: [{ a: 1 }, { a: 2 }] })
    expect(() => parseAutoStdin('{broken')).toThrow()
  })

  test('keeps comment markers and brackets inside JSONC strings and rejects data after the first value', () => {
    expect(parseData('jsonc', '{"url": "http://x/*y*/", "s": ",]", "a": [1, /* c */ 2,]} // end')).toEqual({ url: 'http://x/*y*/', s: ',]', a: [1, 2] })
    expect(parseData('jsonc', '{"q": "say \\"//\\" now" // note\n}')).toEqual({ q: 'say "//" now' })
    expect(parseData('jsonc', '\uFEFF{"a": 1 /* c */}')).toEqual({ a: 1 })
    expect(() => parseData('json', '{"a":1}{"a":2}')).toThrow()
    expect(() => parseData('jsonc', '{"a":1} /* c */ {"a":2}')).toThrow()
    expect(() => parseData('jsonc', '{"a":1} /* open')).toThrow()
  })

  test('reads integers a double cannot hold as bigints in JSON, JSONL and YAML only', () => {
    expect(parseData('json', '{"a":9007199254740993,"b":9007199254740991,"c":1e21,"d":1.5}')).toEqual({ a: 9007199254740993n, b: 9007199254740991, c: 1e21, d: 1.5 })
    expect(parseData('jsonl', '{"a":-12345678901234567890}\n')).toEqual([{ a: -12345678901234567890n }])
    expect(parseData('yaml', 'a: 9007199254740993\nb: 3\nc: [12345678901234567890]\n')).toEqual({ a: 9007199254740993n, b: 3, c: [12345678901234567890n] })
  })
})
