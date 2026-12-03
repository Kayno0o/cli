import type { PathSegment } from './path'
import process from 'node:process'
import { marked, rawBigint, role, takesControlCodes, truncate } from '@kaynooo/cli-kit'
import { dateKey, isDateValue, isPlainObject } from './formats'
import { formatPath, parsePath } from './path'

export type DiffKind = 'add' | 'remove' | 'change'

export interface DiffChange {
  kind: DiffKind
  path: string
  before?: unknown
  after?: unknown
}

export interface DiffOptions {
  ignore?: string[]
}

function matchesIgnore(parts: readonly (string | number)[], pattern: readonly PathSegment[]): boolean {
  if (pattern.length === 0)
    return true

  if (parts.length < pattern.length)
    return false

  for (let i = 0; i < pattern.length; i++) {
    const seg = pattern[i]!
    const part = parts[i]!

    if (seg.kind === 'wildcard')
      continue

    if (seg.kind === 'key') {
      if (typeof part !== 'string' || part !== seg.key)
        return false
    }
    else if (seg.kind === 'index') {
      if (typeof part !== 'number' || part !== seg.index)
        return false
    }
    else {
      return false
    }
  }

  return true
}

function isSameScalar(a: unknown, b: unknown): boolean {
  if (a === b)
    return true

  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b))
    return true

  return isDateValue(a) && isDateValue(b) && dateKey(a) === dateKey(b)
}

export function semanticDiff(left: unknown, right: unknown, { ignore = [] }: DiffOptions = {}): DiffChange[] {
  const ignorePatterns = ignore.map(expr => parsePath(expr))
  const changes: DiffChange[] = []

  function isIgnored(parts: readonly (string | number)[]): boolean {
    return ignorePatterns.some(pattern => matchesIgnore(parts, pattern))
  }

  function walk(a: unknown, b: unknown, parts: (string | number)[]): void {
    if (parts.length > 0 && isIgnored(parts))
      return

    if (isSameScalar(a, b))
      return

    if (Array.isArray(a) && Array.isArray(b)) {
      const maxLen = Math.max(a.length, b.length)

      for (let i = 0; i < maxLen; i++) {
        const nextParts = [...parts, i]

        if (isIgnored(nextParts))
          continue

        if (i >= a.length)
          changes.push({ kind: 'add', path: formatPath(nextParts), after: b[i] })
        else if (i >= b.length)
          changes.push({ kind: 'remove', path: formatPath(nextParts), before: a[i] })
        else
          walk(a[i], b[i], nextParts)
      }

      return
    }

    if (isPlainObject(a) && isPlainObject(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()

      for (const key of keys) {
        const nextParts = [...parts, key]

        if (isIgnored(nextParts))
          continue

        const inA = Object.hasOwn(a, key)
        const inB = Object.hasOwn(b, key)

        if (!inA && inB)
          changes.push({ kind: 'add', path: formatPath(nextParts), after: b[key] })
        else if (inA && !inB)
          changes.push({ kind: 'remove', path: formatPath(nextParts), before: a[key] })
        else
          walk(a[key], b[key], nextParts)
      }

      return
    }

    changes.push({ kind: 'change', path: formatPath(parts), before: a, after: b })
  }

  walk(left, right, [])

  return changes
}

export function formatValuePreview(value: unknown, maxLen = 80): string {
  if (value === undefined)
    return 'undefined'

  if (value instanceof Date)
    return JSON.stringify(value.toISOString())

  return truncate(JSON.stringify(value, rawBigint) ?? String(value), maxLen)
}

export function renderDiff(changes: readonly DiffChange[], stream: { isTTY?: boolean } = process.stdout): string {
  if (changes.length === 0)
    return marked('ok', 'no differences', stream)

  const styled = takesControlCodes(stream)
  const okTint = role('ok', stream)
  const problemTint = role('problem', stream)
  const warnTint = role('warn', stream)
  const muted = styled ? role('label', stream) : (text: string) => text

  return changes.map((change) => {
    if (change.kind === 'add')
      return `${okTint('+')} ${change.path}: ${formatValuePreview(change.after)}`

    if (change.kind === 'remove')
      return `${problemTint('-')} ${change.path}: ${formatValuePreview(change.before)}`

    return `${warnTint('~')} ${change.path}: ${muted(formatValuePreview(change.before))} -> ${formatValuePreview(change.after)}`
  }).join('\n')
}
