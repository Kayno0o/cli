import { describe, expect, test } from 'bun:test'
import { detectFormatFromPath, normalizeFormat, parseAutoStdin, parseCsv, parseData, stringifyData } from '../src/formats'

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

  test('round-trips JSON, YAML and TOML via stringifyData', () => {
    const doc = {
      title: 'demo',
      server: { host: '127.0.0.1', port: 3000, tls: true },
      nodes: [{ name: 'n1', weight: 1 }, { name: 'n2', weight: 2 }],
    }

    expect(parseData('json', stringifyData('json', doc))).toEqual(doc)
    expect(parseData('yaml', stringifyData('yaml', doc))).toEqual(doc)
    expect(parseData('toml', stringifyData('toml', doc))).toEqual(doc)
  })
})
