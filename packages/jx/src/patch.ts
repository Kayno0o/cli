import type { DiffChange } from './diff'
import type { ConcreteSegment } from './path'
import { randomBytes } from 'node:crypto'
import { renameSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { isPlainObject } from './formats'
import { formatConcretePath, parseWritePath } from './path'

export interface Assignment {
  rawPath: string
  segments: ConcreteSegment[]
  value: unknown
}

export function parseValueLiteral(raw: string, asString: boolean): unknown {
  if (asString)
    return raw

  const trimmed = raw.trim()

  if (trimmed === '')
    return ''

  try {
    return JSON.parse(trimmed)
  }
  catch {
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"'))
      throw new Error(`invalid JSON literal: ${raw} (use --string to store as plain text)`)

    return raw
  }
}

export function parseAssignment(expr: string, asString: boolean): Assignment {
  const eq = expr.indexOf('=')

  if (eq <= 0)
    throw new Error(`expected <path>=<value>, got ${expr}`)

  const rawPath = expr.slice(0, eq).trim()
  const rawValue = expr.slice(eq + 1)

  return {
    rawPath,
    segments: parseWritePath(rawPath),
    value: parseValueLiteral(rawValue, asString),
  }
}

function resolveIndex(length: number, index: number, allowEnd: boolean): number {
  const resolved = index < 0 ? length + index : index
  const upper = allowEnd ? length : length - 1

  if (resolved < 0 || resolved > upper)
    throw new Error(`array index ${index} out of bounds (length ${length})`)

  return resolved
}

export function applySet(root: unknown, assignments: readonly Assignment[]): { next: unknown, changes: DiffChange[] } {
  const next = structuredClone(root)
  const changes: DiffChange[] = []

  for (const { segments, value } of assignments) {
    let current: unknown = next

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!
      const peek = segments[i + 1]!

      if (seg.kind === 'append')
        throw new Error('append [] is only allowed at the end of a path')

      if (seg.kind === 'key') {
        if (!isPlainObject(current))
          throw new Error(`cannot traverse property '${seg.key}' on non-object at ${formatConcretePath(segments.slice(0, i))}`)

        if (!Object.hasOwn(current, seg.key) || current[seg.key] === undefined || current[seg.key] === null)
          current[seg.key] = peek.kind === 'index' || peek.kind === 'append' ? [] : {}

        current = current[seg.key]
      }
      else {
        if (!Array.isArray(current))
          throw new TypeError(`cannot index non-array at ${formatConcretePath(segments.slice(0, i))}`)

        const idx = resolveIndex(current.length, seg.index, false)

        current = current[idx]
      }
    }

    const last = segments.at(-1)!
    const path = formatConcretePath(segments)

    if (last.kind === 'key') {
      if (!isPlainObject(current))
        throw new Error(`cannot set property '${last.key}' on non-object at ${formatConcretePath(segments.slice(0, -1))}`)

      const existed = Object.hasOwn(current, last.key)
      const before = current[last.key]

      current[last.key] = value
      changes.push(existed ? { kind: 'change', path, before, after: value } : { kind: 'add', path, after: value })
    }
    else if (last.kind === 'append') {
      if (!Array.isArray(current))
        throw new TypeError(`cannot append to non-array at ${formatConcretePath(segments.slice(0, -1))}`)

      const appendedIndex = current.length

      current.push(value)
      changes.push({
        kind: 'add',
        path: formatConcretePath([...segments.slice(0, -1), { kind: 'index', index: appendedIndex }]),
        after: value,
      })
    }
    else {
      if (!Array.isArray(current))
        throw new TypeError(`cannot index non-array at ${formatConcretePath(segments.slice(0, -1))}`)

      const idx = resolveIndex(current.length, last.index, true)
      const existed = idx < current.length
      const before = current[idx]

      current[idx] = value
      changes.push(existed ? { kind: 'change', path, before, after: value } : { kind: 'add', path, after: value })
    }
  }

  return { next, changes }
}

export function applyDel(root: unknown, rawPaths: readonly string[]): { next: unknown, changes: DiffChange[] } {
  const next = structuredClone(root)
  const changes: DiffChange[] = []

  for (const rawPath of rawPaths) {
    const segments = parseWritePath(rawPath)
    let current: unknown = next

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!

      if (seg.kind === 'append')
        throw new Error(`cannot delete append path: ${rawPath}`)

      if (seg.kind === 'key') {
        if (!isPlainObject(current) || !Object.hasOwn(current, seg.key))
          throw new Error(`path not found: ${rawPath}`)

        current = current[seg.key]
      }
      else {
        if (!Array.isArray(current))
          throw new TypeError(`path not found: ${rawPath}`)

        const idx = resolveIndex(current.length, seg.index, false)

        current = current[idx]
      }
    }

    const last = segments.at(-1)!
    const path = formatConcretePath(segments)

    if (last.kind === 'append')
      throw new Error(`cannot delete append path: ${rawPath}`)

    if (last.kind === 'key') {
      if (!isPlainObject(current) || !Object.hasOwn(current, last.key))
        throw new Error(`path not found: ${rawPath}`)

      const before = current[last.key]

      delete current[last.key]
      changes.push({ kind: 'remove', path, before })
    }
    else {
      if (!Array.isArray(current))
        throw new TypeError(`path not found: ${rawPath}`)

      const idx = resolveIndex(current.length, last.index, false)
      const before = current[idx]

      current.splice(idx, 1)
      changes.push({ kind: 'remove', path, before })
    }
  }

  return { next, changes }
}

export async function writeAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  const name = basename(filePath)
  const suffix = randomBytes(6).toString('hex')
  const tmpPath = join(dir, `.${name}.${process.pid}.${suffix}.tmp`)

  try {
    await Bun.write(tmpPath, content)
    renameSync(tmpPath, filePath)
  }
  catch (error) {
    try {
      unlinkSync(tmpPath)
    }
    catch {}

    throw error
  }
}
