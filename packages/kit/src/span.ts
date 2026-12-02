import { existsSync } from 'node:fs'
import { badUsage } from './args'

export interface FileSpan {
  raw: string
  path: string
  start?: number
  end?: number
}

const FILE_SPAN = /^(.+):(\d+)(?:-(\d*))?$/

// Parses `file:10`, `file:10-40`, or `file:10-` (open-ended), leaving `-` and existing files whose names hold colons intact.
export function parseFileSpan(arg: string, exists: (path: string) => boolean = existsSync): FileSpan {
  if (arg === '-' || exists(arg))
    return { raw: arg, path: arg }

  const match = FILE_SPAN.exec(arg)

  if (match === null)
    return { raw: arg, path: arg }

  const start = Number(match[2])
  let end: number | undefined

  if (match[3] === undefined)
    end = start
  else if (match[3] !== '')
    end = Number(match[3])

  if (start < 1 || (end !== undefined && end < start))
    badUsage(`invalid line range in '${arg}'`)

  return { raw: arg, path: match[1]!, start, ...end === undefined ? {} : { end } }
}
