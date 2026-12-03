import { describe, expect, test } from 'bun:test'
import { maskUrl, parseEnvText, redactHeader, redactJson, redactText } from '../src/env'
import { diffJson, diffText, filterHeaders, formatShape, pickPath, shapeOf, validateExpect } from '../src/inspect'

describe('parseEnvText', () => {
  test('parses bare, quoted, exported and multiline values without mutating process.env', () => {
    const parsed = parseEnvText([
      '# comment',
      'API_TOKEN=plain-value # inline comment',
      'export BASIC_USER="alice"',
      'BASIC_PASS=\'p@ss\\$word\'',
      'MULTI="line1\\nline2"',
      'MULTILINE="first',
      'second"',
    ].join('\n'))

    expect(parsed).toEqual({
      API_TOKEN: 'plain-value',
      BASIC_USER: 'alice',
      BASIC_PASS: 'p@ss$word',
      MULTI: 'line1\nline2',
      MULTILINE: 'first\nsecond',
    })
  })
})

describe('secret redaction', () => {
  test('masks known token shapes, secret JSON keys, sensitive headers and URL credentials', () => {
    expect(redactText('Bearer supersecrettoken1234567890')).toBe('***')
    expect(redactText('echoed short-tok here', ['short-tok'])).toBe('echoed *** here')
    expect(redactHeader('set-cookie', 'sid=abc123; HttpOnly')).toBe('***')
    expect(redactHeader('content-type', 'application/json')).toBe('application/json')

    expect(redactJson({
      user: 'alice',
      api_key: 'live-123',
      nested: { password: 'secret', note: 'hello' },
      items: ['ok', 'ghp_1234567890abcdef123456'],
    })).toEqual({
      user: 'alice',
      api_key: '***',
      nested: { password: '***', note: 'hello' },
      items: ['ok', '***'],
    })

    expect(maskUrl('https://user:pass123@api.example.com/v1?api_key=xyz&page=2')).toBe('https://user:***@api.example.com/v1?api_key=***&page=2')
  })

  test('filterHeaders keeps notable headers by default and all headers with all=true', () => {
    const raw = {
      'content-type': 'application/json',
      'set-cookie': 'session=secret',
      'x-custom': 'value',
    }

    expect(filterHeaders(raw, false)).toEqual({
      'content-type': 'application/json',
      'set-cookie': '***',
    })
    expect(filterHeaders(raw, true)).toEqual({
      'content-type': 'application/json',
      'set-cookie': '***',
      'x-custom': 'value',
    })
  })
})

describe('pickPath', () => {
  const sample = {
    data: {
      items: [
        { 'id': 42, 'first.name': 'Ada' },
        { id: 99 },
      ],
    },
  }

  test('extracts nested dot, bracket and leading-$ paths', () => {
    expect(pickPath(sample, 'data.items[0].id')).toEqual({ found: true, value: 42 })
    expect(pickPath(sample, '$.data.items[0]["first.name"]')).toEqual({ found: true, value: 'Ada' })
    expect(pickPath(sample, 'data.items[1].id')).toEqual({ found: true, value: 99 })
    expect(pickPath([10, 20], '[1]')).toEqual({ found: true, value: 20 })
  })

  test('reports missing paths cleanly', () => {
    expect(pickPath(sample, 'data.items[5].id')).toEqual({ found: false })
    expect(pickPath(sample, 'data.missing')).toEqual({ found: false })
  })
})

describe('shapeOf', () => {
  test('summarises large arrays, optional keys and masks secret sample strings', () => {
    const big = {
      total: 100,
      api_token: 'my-secret-value',
      items: Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        name: `Item ${index + 1}`,
        ...(index === 0 ? { badge: 'featured' } : {}),
      })),
    }

    const shape = shapeOf(big)
    const rendered = formatShape(shape)

    expect(rendered).toContain('total: number (100)')
    expect(rendered).toContain('api_token: string ("***")')
    expect(rendered).toContain('items: array[100] of {')
    expect(rendered).toContain('badge?: string ("featured")')
    expect(rendered).not.toContain('my-secret-value')
    expect(rendered).not.toContain('Item 50')
  })
})

describe('diffJson and diffText', () => {
  test('ignores object key order and reports exact $.path differences', () => {
    expect(diffJson({ b: 2, a: 1 }, { a: 1, b: 2 })).toEqual([])

    expect(diffJson(
      { user: { name: 'Ada', role: 'user' }, tags: ['a', 'b'], legacy: true },
      { user: { name: 'Ada', role: 'admin' }, tags: ['a', 'b', 'c'], extra: 1 },
    )).toEqual([
      { path: '$.extra', kind: 'add', after: 1 },
      { path: '$.legacy', kind: 'remove', before: true },
      { path: '$.tags[2]', kind: 'add', after: 'c' },
      { path: '$.user.role', kind: 'change', before: 'user', after: 'admin' },
    ])
  })

  test('diffs plain text lines', () => {
    const lines = diffText('alpha\nbeta\ngamma', 'alpha\nBETA\ngamma\ndelta')

    expect(lines.filter(entry => entry.kind !== 'same')).toEqual([
      { kind: 'remove', line: 'beta' },
      { kind: 'add', line: 'BETA' },
      { kind: 'add', line: 'delta' },
    ])
  })
})

describe('validateExpect', () => {
  test('matches exact codes, classes, ranges and comma lists', () => {
    expect(validateExpect('200')(200)).toBe(true)
    expect(validateExpect('200')(201)).toBe(false)
    expect(validateExpect('2xx')(204)).toBe(true)
    expect(validateExpect('2xx')(404)).toBe(false)
    expect(validateExpect('200-204,304')(304)).toBe(true)
    expect(validateExpect('200-204,304')(205)).toBe(false)
  })
})
