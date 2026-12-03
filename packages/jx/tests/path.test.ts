import { describe, expect, test } from 'bun:test'
import { evalPredicate, formatPath, parsePath, parsePredicate, parseWritePath, queryPath } from '../src/path'

const DATA = {
  app: { 'name': 'billing', 'meta.env': 'prod' },
  items: [
    { id: 1, status: 'ok', code: 200, msg: 'created', tags: ['a', 'b'] },
    { id: 2, status: 'error', code: 500, msg: 'db down', tags: ['c'] },
    { id: 3, status: 'error', code: 404, msg: 'not found', tags: [] },
  ],
}

describe('path parsing and querying', () => {
  test('queries root, dot paths, bracket keys and indices', () => {
    expect(queryPath(DATA, parsePath('.'))).toEqual({ found: true, value: DATA })
    expect(queryPath(DATA, parsePath('$'))).toEqual({ found: true, value: DATA })
    expect(queryPath(DATA, parsePath('.app.name'))).toEqual({ found: true, value: 'billing' })
    expect(queryPath(DATA, parsePath('app["meta.env"]'))).toEqual({ found: true, value: 'prod' })
    expect(queryPath(DATA, parsePath('items[0].msg'))).toEqual({ found: true, value: 'created' })
    expect(queryPath(DATA, parsePath('items[-1].id'))).toEqual({ found: true, value: 3 })
    expect(queryPath(DATA, parsePath('items[99]'))).toEqual({ found: false, value: undefined })
    expect(queryPath(DATA, parsePath('app.missing'))).toEqual({ found: false, value: undefined })
  })

  test('supports wildcards and slices', () => {
    expect(queryPath(DATA, parsePath('items[*].id'))).toEqual({ found: true, value: [1, 2, 3] })
    expect(queryPath(DATA, parsePath('items[].tags[*]'))).toEqual({ found: true, value: ['a', 'b', 'c'] })
    expect(queryPath(DATA, parsePath('items[0:2].id'))).toEqual({ found: true, value: [1, 2] })
    expect(queryPath({ a: { v: 1 }, b: { v: 2 } }, parsePath('*.v'))).toEqual({ found: true, value: [1, 2] })
  })

  test('supports filter expressions with unquoted strings, comparisons, regex and boolean logic', () => {
    expect(queryPath(DATA, parsePath('items[?status==error].msg'))).toEqual({ found: true, value: ['db down', 'not found'] })
    expect(queryPath(DATA, parsePath('items[?status==error && code>=500].msg'))).toEqual({ found: true, value: ['db down'] })
    expect(queryPath(DATA, parsePath('items[?code==200 || code==404].id'))).toEqual({ found: true, value: [1, 3] })
    expect(queryPath(DATA, parsePath('items[?msg~=^db].id'))).toEqual({ found: true, value: [2] })
  })

  test('evaluates standalone predicates for --where', () => {
    const rec = { env: 'prod', latency: 120, error: null }

    expect(evalPredicate(rec, parsePredicate('env==prod && latency>100'))).toBe(true)
    expect(evalPredicate(rec, parsePredicate('error!=null'))).toBe(false)
    expect(evalPredicate({ env: 'prod' }, parsePredicate('error!=null'))).toBe(false)
    expect(evalPredicate(rec, parsePredicate('!error'))).toBe(true)
  })

  test('validates write paths and formats canonical paths', () => {
    expect(parseWritePath('a.b[0].c')).toEqual([
      { kind: 'key', key: 'a' },
      { kind: 'key', key: 'b' },
      { kind: 'index', index: 0 },
      { kind: 'key', key: 'c' },
    ])
    expect(parseWritePath('items[]')).toEqual([
      { kind: 'key', key: 'items' },
      { kind: 'append' },
    ])
    expect(() => parseWritePath('items[*].name')).toThrow()
    expect(() => parseWritePath('.')).toThrow()
    expect(formatPath(['app', 'meta.env', 0, 'name'])).toBe('$.app["meta.env"][0].name')
  })
})
