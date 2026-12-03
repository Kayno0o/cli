import { describe, expect, test } from 'bun:test'
import { applySet, hasTomlComment, parseAssignment, renderPatched } from '../src/patch'

describe('hasTomlComment', () => {
  test('finds a # only outside strings', () => {
    expect(hasTomlComment('a = 1 # note\n')).toBe(true)
    expect(hasTomlComment('# top\na = 1\n')).toBe(true)
    expect(hasTomlComment('a = "x # y"\nb = \'z # w\'\n')).toBe(false)
    expect(hasTomlComment('a = "x\\" # no"\n')).toBe(false)
    expect(hasTomlComment('a = """\n# not a comment\n"""\n')).toBe(false)
    expect(hasTomlComment('a = \'\'\'\n# not a comment\n\'\'\'\nb = 2 # real\n')).toBe(true)
  })
})

describe('renderPatched', () => {
  test('keeps the flow style of a YAML file, padded or not', () => {
    const patch = (text: string, expr: string) => {
      const data = Bun.YAML.parse(text)

      return renderPatched('yaml', text, data, applySet(data, [parseAssignment(expr, false)]), false)
    }

    expect(patch('a: [1, 2]\nb: 1\n', 'b=2')).toBe('a: [1, 2]\nb: 2\n')
    expect(patch('a: { x: 1 }\nb: 1\n', 'b=2')).toBe('a: { x: 1 }\nb: 2\n')
  })

  test('rewrites JSON on one line with --compact instead of patching in place', () => {
    const text = '{\n  "a": 1, // note\n  "b": 2\n}\n'
    const data = JSON.parse(text.replace(' // note', ''))

    expect(renderPatched('json', text, data, applySet(data, [parseAssignment('b=3', false)]), true)).toBe('{"a":1,"b":3}\n')
  })
})
