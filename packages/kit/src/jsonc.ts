interface JsoncProperty {
  key: string
  keyStart: number
  value: JsoncNode
  commaPos: number | undefined
}

interface JsoncObject {
  kind: 'object'
  start: number
  end: number
  properties: JsoncProperty[]
}

interface JsoncOther {
  kind: 'other'
  start: number
  end: number
}

type JsoncNode = JsoncObject | JsoncOther

interface Edit {
  start: number
  end: number
  text: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasValue(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined
}

function skipTrivia(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text[pos]

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      pos++
    }
    else if (ch === '/' && text[pos + 1] === '/') {
      const nl = text.indexOf('\n', pos + 2)

      pos = nl === -1 ? text.length : nl + 1
    }
    else if (ch === '/' && text[pos + 1] === '*') {
      const close = text.indexOf('*/', pos + 2)

      pos = close === -1 ? text.length : close + 2
    }
    else {
      break
    }
  }

  return pos
}

function readString(text: string, start: number): { value: string, end: number } | undefined {
  if (text[start] !== '"')
    return undefined

  let pos = start + 1

  while (pos < text.length) {
    const ch = text[pos]

    if (ch === '\\') {
      pos += 2
    }
    else if (ch === '"') {
      const end = pos + 1

      try {
        return { value: JSON.parse(text.slice(start, end)) as string, end }
      }
      catch {
        return undefined
      }
    }
    else {
      pos++
    }
  }

  return undefined
}

function readArray(text: string, start: number): JsoncOther | undefined {
  let pos = skipTrivia(text, start + 1)

  while (pos < text.length && text[pos] !== ']') {
    const item = readValue(text, pos)

    if (item === undefined)
      return undefined

    pos = skipTrivia(text, item.end)

    if (text[pos] === ',')
      pos = skipTrivia(text, pos + 1)
    else if (text[pos] !== ']')
      return undefined
  }

  return text[pos] === ']' ? { kind: 'other', start, end: pos + 1 } : undefined
}

function readObject(text: string, start: number): JsoncObject | undefined {
  const properties: JsoncProperty[] = []
  let pos = skipTrivia(text, start + 1)

  while (pos < text.length && text[pos] !== '}') {
    const keyStart = pos
    const key = readString(text, pos)

    if (key === undefined)
      return undefined

    pos = skipTrivia(text, key.end)

    if (text[pos] !== ':')
      return undefined

    pos = skipTrivia(text, pos + 1)

    const value = readValue(text, pos)

    if (value === undefined)
      return undefined

    pos = skipTrivia(text, value.end)

    let commaPos: number | undefined

    if (text[pos] === ',') {
      commaPos = pos
      pos = skipTrivia(text, pos + 1)
    }
    else if (text[pos] !== '}') {
      return undefined
    }

    properties.push({ key: key.value, keyStart, value, commaPos })
  }

  return text[pos] === '}' ? { kind: 'object', start, end: pos + 1, properties } : undefined
}

function readValue(text: string, start: number): JsoncNode | undefined {
  const pos = skipTrivia(text, start)
  const ch = text[pos]

  if (ch === '{')
    return readObject(text, pos)

  if (ch === '[')
    return readArray(text, pos)

  if (ch === '"') {
    const str = readString(text, pos)

    return str === undefined ? undefined : { kind: 'other', start: pos, end: str.end }
  }

  let end = pos

  while (end < text.length && !' \t\r\n,}]/'.includes(text[end]!))
    end++

  return end > pos ? { kind: 'other', start: pos, end } : undefined
}

const INDENT = /^[ \t]*/
const LINE_WS = /^[ \t]*$/

function lineStartOf(text: string, pos: number): number {
  const nl = text.lastIndexOf('\n', pos - 1)

  return nl === -1 ? 0 : nl + 1
}

function lineIndentAt(text: string, pos: number): string {
  return INDENT.exec(text.slice(lineStartOf(text, pos), pos))?.[0] ?? ''
}

// A JSON.stringify replacer: the call throws on a bigint, so it goes out as a raw number that keeps every digit.
export function rawBigint(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON(String(value)) : value
}

function formatValue(value: unknown, indent: string): string {
  return JSON.stringify(value, rawBigint, 2).replaceAll('\n', `\n${indent}`)
}

function childIndentOf(text: string, node: JsoncObject): string {
  const first = node.properties[0]

  if (first !== undefined) {
    const start = lineStartOf(text, first.keyStart)

    if (LINE_WS.test(text.slice(start, first.keyStart)))
      return text.slice(start, first.keyStart)
  }

  return `${lineIndentAt(text, node.start)}  `
}

function removalSpan(source: string, prop: JsoncProperty, floor: number): { start: number, end: number } {
  const rawEnd = prop.commaPos === undefined ? prop.value.end : prop.commaPos + 1
  const lineStart = lineStartOf(source, prop.keyStart)
  const nlAfter = source.indexOf('\n', rawEnd)
  const lineEnd = nlAfter === -1 ? source.length : nlAfter + 1
  const beforeOnLine = source.slice(lineStart, prop.keyStart)
  const afterOnLine = source.slice(rawEnd, nlAfter === -1 ? source.length : nlAfter)

  if (lineStart >= floor && LINE_WS.test(beforeOnLine) && LINE_WS.test(afterOnLine))
    return { start: lineStart, end: lineEnd }

  let end = rawEnd

  if (prop.commaPos !== undefined && source[end] === ' ')
    end++

  return { start: Math.max(floor, prop.keyStart), end }
}

function diffObject(source: string, node: JsoncObject, before: Record<string, unknown>, after: Record<string, unknown>, edits: Edit[]): boolean {
  const seen = new Set<string>()

  for (const prop of node.properties) {
    if (seen.has(prop.key))
      return false

    seen.add(prop.key)
  }

  const kept: JsoncProperty[] = []
  const removed: { prop: JsoncProperty, index: number }[] = []

  for (const [index, prop] of node.properties.entries()) {
    if (hasValue(after, prop.key))
      kept.push(prop)
    else
      removed.push({ prop, index })
  }

  const added = Object.keys(after).filter(key => !hasValue(before, key) && hasValue(after, key))

  for (const prop of kept) {
    const prev = before[prop.key]
    const next = after[prop.key]

    if (Bun.deepEquals(prev, next, true))
      continue

    if (isRecord(prev) && isRecord(next) && prop.value.kind === 'object') {
      if (!diffObject(source, prop.value, prev, next, edits))
        return false
    }
    else {
      const indent = lineIndentAt(source, prop.keyStart)

      edits.push({ start: prop.value.start, end: prop.value.end, text: formatValue(next, indent) })
    }
  }

  const lastKept = kept.at(-1)
  const origLast = node.properties.at(-1)

  if (added.length === 0 && lastKept !== undefined && lastKept !== origLast && lastKept.commaPos !== undefined)
    edits.push({ start: lastKept.commaPos, end: lastKept.commaPos + 1, text: '' })

  for (const { prop, index } of removed) {
    const prev = index > 0 ? node.properties[index - 1] : undefined
    const prevEnd = prev?.commaPos === undefined ? prev?.value.end : prev.commaPos + 1
    const floor = prevEnd ?? node.start + 1
    const span = removalSpan(source, prop, floor)

    edits.push({ start: span.start, end: span.end, text: '' })
  }

  if (added.length > 0) {
    const closePos = node.end - 1
    const multiline = source.slice(node.start, node.end).includes('\n')
    const objIndent = lineIndentAt(source, node.start)
    const childIndent = childIndentOf(source, node)

    if (multiline) {
      if (lastKept !== undefined && lastKept.commaPos === undefined)
        edits.push({ start: lastKept.value.end, end: lastKept.value.end, text: ',' })

      const closeLineStart = lineStartOf(source, closePos)
      const closeOwnLine = LINE_WS.test(source.slice(closeLineStart, closePos))
      const entries = added.map(key => `${childIndent}${JSON.stringify(key)}: ${formatValue(after[key], childIndent)}`).join(',\n')

      if (closeOwnLine)
        edits.push({ start: closeLineStart, end: closeLineStart, text: `${entries}\n` })
      else
        edits.push({ start: closePos, end: closePos, text: `\n${entries}\n${objIndent}` })
    }
    else {
      const entries = added.map(key => `${JSON.stringify(key)}: ${formatValue(after[key], '')}`).join(', ')
      const trailingSpace = closePos > node.start + 1 && source[closePos - 1] === ' '

      if (lastKept !== undefined && lastKept.commaPos === undefined) {
        if (closePos === lastKept.value.end) {
          edits.push({ start: closePos, end: closePos, text: `, ${entries}` })
        }
        else {
          edits.push({ start: lastKept.value.end, end: lastKept.value.end, text: ',' })
          edits.push({ start: closePos, end: closePos, text: trailingSpace ? `${entries} ` : ` ${entries}` })
        }
      }
      else {
        const prefix = lastKept === undefined || trailingSpace ? '' : ' '
        const suffix = trailingSpace ? ' ' : ''

        edits.push({ start: closePos, end: closePos, text: `${prefix}${entries}${suffix}` })
      }
    }
  }

  return true
}

// Applies object mutations onto existing JSONC text while preserving user `//` and `/* */` comments and formatting.
// Falls back to pretty-printed JSON if the patched output ever diverges from `after`.
export function patchJsonc(source: string, before: Record<string, unknown>, after: Record<string, unknown>): string {
  const root = readValue(source, 0)

  if (root?.kind !== 'object')
    return `${JSON.stringify(after, rawBigint, 2)}\n`

  const edits: Edit[] = []

  if (!diffObject(source, root, before, after, edits))
    return `${JSON.stringify(after, rawBigint, 2)}\n`

  if (edits.length === 0)
    return source

  edits.sort((a, b) => b.start - a.start || b.end - a.end)

  let patched = source

  for (const edit of edits)
    patched = `${patched.slice(0, edit.start)}${edit.text}${patched.slice(edit.end)}`

  try {
    const canonical: unknown = JSON.parse(JSON.stringify(after, rawBigint))
    const reparsed: unknown = Bun.JSONC.parse(patched)

    if (Bun.deepEquals(reparsed, canonical, true))
      return patched
  }
  catch {}

  return `${JSON.stringify(after, rawBigint, 2)}\n`
}
