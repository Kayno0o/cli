export interface RegexMatch {
  match: string
  index: number
  end: number
  groups: (string | null)[]
  named: Record<string, string | null>
}

export interface RegexResult {
  pattern: string
  flags: string
  matched: boolean
  count: number
  matches: RegexMatch[]
}

const FLAG_CHARS = /^[a-z]*$/i

function hasUnescapedSlash(body: string): boolean {
  let escaped = false
  let inClass = false

  for (const ch of body) {
    if (escaped) {
      escaped = false

      continue
    }

    if (ch === '\\') {
      escaped = true

      continue
    }

    if (ch === '[') {
      inClass = true

      continue
    }

    if (ch === ']' && inClass) {
      inClass = false

      continue
    }

    if (ch === '/' && !inClass)
      return true
  }

  return false
}

export function parseRegexInput(rawPattern: string, explicitFlags?: string): { pattern: string, flags: string } {
  if (rawPattern.startsWith('/')) {
    const lastSlash = rawPattern.lastIndexOf('/')

    if (lastSlash > 0) {
      const body = rawPattern.slice(1, lastSlash)
      const literalFlags = rawPattern.slice(lastSlash + 1)

      if (FLAG_CHARS.test(literalFlags) && !hasUnescapedSlash(body)) {
        if (explicitFlags !== undefined && literalFlags !== '')
          throw new Error('pass flags either in /pattern/flags or with --flags, not both')

        return { pattern: body, flags: explicitFlags ?? literalFlags }
      }
    }
  }

  return { pattern: rawPattern, flags: explicitFlags ?? 'g' }
}

function toRegexMatch(execMatch: RegExpExecArray): RegexMatch {
  const groups = execMatch.slice(1).map(value => value ?? null)
  const named: Record<string, string | null> = {}

  if (execMatch.groups !== undefined) {
    for (const [key, value] of Object.entries(execMatch.groups))
      named[key] = value ?? null
  }

  return {
    match: execMatch[0],
    index: execMatch.index,
    end: execMatch.index + execMatch[0].length,
    groups,
    named,
  }
}

export function matchRegex(rawPattern: string, text: string, explicitFlags?: string): RegexResult {
  const { pattern, flags } = parseRegexInput(rawPattern, explicitFlags)
  const regex = new RegExp(pattern, flags)
  const matches: RegexMatch[] = []

  if (regex.global) {
    let execMatch = regex.exec(text)

    while (execMatch !== null) {
      matches.push(toRegexMatch(execMatch))

      if (execMatch[0].length === 0)
        regex.lastIndex++

      execMatch = regex.exec(text)
    }
  }
  else {
    const execMatch = regex.exec(text)

    if (execMatch !== null)
      matches.push(toRegexMatch(execMatch))
  }

  return {
    pattern,
    flags: regex.flags,
    matched: matches.length > 0,
    count: matches.length,
    matches,
  }
}
