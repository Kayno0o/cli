const TOKEN = /\(|\)|[^\s()]+/g
const KEYWORDS = new Set(['AND', 'OR', 'WITH'])
const COPYLEFT_TERM = /^(?:A?L?GPL|MPL|EPL|EUPL|CDDL|CPL|SSPL|OSL|CPAL|CC-BY-SA)(?:[-.\d]|$)/i

const MIT_NAME = /^MIT(?: License)?(?: \(MIT\))?$/i
const ISC_NAME = /^ISC(?: License)?(?: \(ISCL\))?$/i
const APACHE_NAME = /^Apache\b(?!.*\s1\.[01]\b)/i
const MOZILLA_NAME = /^Mozilla Public License,?\s*(?:v|version\s*)?(\d(?:\.\d)?)/i
const GNU_FAMILY = /affero|\bAGPL|lesser|library|\bLGPL|general public|\bGPL\s*v?\d/i
const GNU_AFFERO = /affero|\bAGPL/i
const GNU_LESSER = /lesser|library|\bLGPL/i
const GNU_VERSION = /(?:\bv|version\s*|GPL\s*v?)(\d(?:\.\d)?)/i
const GNU_LATER = /or later|or any later|\+|-or-later/i

// A node is a licence id, or an AND/OR over nodes: AND binds tighter than OR.
export type SpdxNode = string | { op: 'and' | 'or', terms: SpdxNode[] }

function gnuFamily(name: string): 'AGPL' | 'LGPL' | 'GPL' {
  if (GNU_AFFERO.test(name))
    return 'AGPL'

  return GNU_LESSER.test(name) ? 'LGPL' : 'GPL'
}

// Maps the free-text names PyPI and others use (`GPLv3`, `MIT License`) to an SPDX id; undefined when it is not a known name or already an id.
export function spdxFromName(text: string): string | undefined {
  const name = text.trim()

  if (MIT_NAME.test(name))
    return 'MIT'

  if (ISC_NAME.test(name))
    return 'ISC'

  if (APACHE_NAME.test(name))
    return 'Apache-2.0'

  const mozilla = MOZILLA_NAME.exec(name)

  if (mozilla?.[1] !== undefined)
    return `MPL-${mozilla[1].includes('.') ? mozilla[1] : `${mozilla[1]}.0`}`

  if (!GNU_FAMILY.test(name))
    return undefined

  const version = GNU_VERSION.exec(name)?.[1]

  if (version === undefined)
    return undefined

  return `${gnuFamily(name)}-${version.includes('.') ? version : `${version}.0`}-${GNU_LATER.test(name) ? 'or-later' : 'only'}`
}

// The licence id behind a leaf: its SPDX name when it is free text, else itself.
function canonical(leaf: string): string {
  return spdxFromName(leaf) ?? leaf
}

// Parses an SPDX expression (parentheses, AND over OR, WITH exceptions which are dropped); undefined when it is not well formed.
function parseSpdx(expression: string): SpdxNode | undefined {
  const tokens = expression.match(TOKEN) ?? []
  let position = 0

  const peekKeyword = (): string | undefined => {
    const upper = tokens[position]?.toUpperCase()

    return upper !== undefined && KEYWORDS.has(upper) ? upper : undefined
  }

  const parseChain = (op: 'and' | 'or', parseTerm: () => SpdxNode | undefined): SpdxNode | undefined => {
    const first = parseTerm()

    if (first === undefined)
      return undefined

    const terms = [first]

    while (peekKeyword() === op.toUpperCase()) {
      position++

      const next = parseTerm()

      if (next === undefined)
        return undefined

      terms.push(next)
    }

    return terms.length === 1 ? first : { op, terms }
  }

  const parsePrimary = (parseGroup: () => SpdxNode | undefined): SpdxNode | undefined => {
    const token = tokens[position++]

    if (token === undefined || token === ')' || KEYWORDS.has(token.toUpperCase()))
      return undefined

    if (token === '(') {
      const inner = parseGroup()

      return tokens[position++] === ')' ? inner : undefined
    }

    if (peekKeyword() === 'WITH') {
      position++

      const exception = tokens[position++]

      if (exception === undefined || exception === '(' || exception === ')' || KEYWORDS.has(exception.toUpperCase()))
        return undefined
    }

    return token
  }

  const parseOr = (): SpdxNode | undefined => parseChain('or', () => parseChain('and', () => parsePrimary(parseOr)))
  const tree = parseOr()

  return position === tokens.length ? tree : undefined
}

// What does not parse is a free-text name when one matches, else one raw term rather than a guess.
function resolve(expression: string): SpdxNode {
  const text = expression.trim()

  return parseSpdx(text) ?? spdxFromName(text) ?? text
}

// One quantifier per operator: `orAcceptsAny` picks whether OR is satisfied by any term (and AND by all), or the reverse.
function evaluate(node: SpdxNode, leaf: (id: string) => boolean, orAcceptsAny: boolean): boolean {
  if (typeof node === 'string')
    return leaf(canonical(node))

  const results = node.terms.map(term => evaluate(term, leaf, orAcceptsAny))

  return (node.op === 'or') === orAcceptsAny ? results.some(Boolean) : results.every(Boolean)
}

// Whether an expression is covered by the allowlist: one alternative of an OR must be, and every term of an AND.
export function isLicenseAllowed(expression: string, allowed: string[]): boolean {
  const known = new Set(allowed.map(each => each.toLowerCase()))

  return evaluate(resolve(expression), id => known.has(id.toLowerCase()), true)
}

// Whether an expression forces a copyleft licence: every alternative of an OR must include one, so a dual `MIT OR GPL-3.0-only` is not forced.
export function isCopyleft(expression: string): boolean {
  return evaluate(resolve(expression), id => COPYLEFT_TERM.test(id), false)
}
