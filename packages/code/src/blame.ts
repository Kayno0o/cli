import type { ExitRow } from '@kaynooo/cli-kit'
import { statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, formatAge, jsonOption, paint, parse, printJson, role, runCommand, truncate } from '@kaynooo/cli-kit'
import { counted } from '@kaynooo/utils/text'
import { readText, unreadableReason } from './files'

const USAGE = `src blame <file[:from-to]>... [--json]: line-span git blame with short SHA, author, date/age, commit subject and source line

Prints compact git blame for one or more files or line spans (\`file:10-40\`, \`file:10\`, or bare \`file\`) in one call.`
const EXITS: ExitRow[] = [
  [0, 'it blamed the targets'],
  [1, 'a file is missing, unreadable, untracked, or a span starts past the end'],
  [2, 'outside a git repository or a usage error'],
]

const OPTIONS = {
  json: jsonOption('[{path, from, to, lines: [{line, sha, author, date, age, time, summary, text}]}]'),
} as const

const TARGET = /^(.+?):(\d+)(?:-(\d+))?$/
const BLAME_HEADER = /^([0-9a-f]{40}) \d+ (\d+)/
const TRAILING_NEWLINE = /\n$/
const NOT_A_REPO = /not a git repository/i
const UNTRACKED = /no such path|not tracked/i
const AUTHOR_WIDTH = 16
const SUBJECT_WIDTH = 32
const LONGEST_LINE = 300

export interface BlameLine {
  line: number
  sha: string
  author: string
  date: string
  age: string
  time: number
  summary: string
  text: string
}

export interface BlameBlock {
  path: string
  from: number
  to: number
  lines: BlameLine[]
}

interface CommitMeta {
  author: string
  time: number
  summary: string
}

function formatDate(unixSeconds: number): string {
  return unixSeconds <= 0 ? '0000-00-00' : new Date(unixSeconds * 1000).toISOString().slice(0, 10)
}

// Parses `git blame --porcelain` output into structured per-line records, caching commit metadata by full SHA.
export function parseBlamePorcelain(output: string, now = Date.now()): BlameLine[] {
  const lines: BlameLine[] = []
  const commits = new Map<string, CommitMeta>()
  let currentSha = ''
  let currentLine = 0

  for (const row of output.split('\n')) {
    const header = BLAME_HEADER.exec(row)

    if (header !== null) {
      currentSha = header[1]!
      currentLine = Number(header[2])

      if (!commits.has(currentSha))
        commits.set(currentSha, { author: '', time: 0, summary: '' })

      continue
    }

    if (currentSha === '')
      continue

    if (row.startsWith('\t')) {
      const meta = commits.get(currentSha) ?? { author: '', time: 0, summary: '' }
      const time = meta.time

      lines.push({
        line: currentLine,
        sha: currentSha.slice(0, 7),
        author: meta.author,
        date: formatDate(time),
        age: time > 0 ? formatAge(time * 1000, now) : '-',
        time,
        summary: meta.summary,
        text: row.slice(1),
      })

      continue
    }

    const meta = commits.get(currentSha)

    if (meta === undefined)
      continue

    if (row.startsWith('author '))
      meta.author = row.slice('author '.length)
    else if (row.startsWith('author-time '))
      meta.time = Number(row.slice('author-time '.length)) || 0
    else if (row.startsWith('summary '))
      meta.summary = row.slice('summary '.length)
  }

  return lines
}

function parseTarget(raw: string): { path: string, from?: number, to?: number } {
  const match = TARGET.exec(raw)

  if (match === null)
    return { path: raw }

  const path = match[1]!
  const from = Number(match[2])
  const to = Number(match[3] ?? match[2])

  if (from < 1 || to < from)
    badUsage(`${raw}: a span reads <file>:<from>-<to>, from 1 and from <= to`)

  return { path, from, to }
}

export async function blameTarget(raw: string, cwd: string, now = Date.now()): Promise<BlameBlock> {
  const { path, from, to } = parseTarget(raw)
  const abs = resolve(cwd, path)
  const rel = relative(cwd, abs)

  if (rel === '..' || rel.startsWith('../'))
    badUsage(`path outside workspace: ${path}`)

  const stat = statSync(abs, { throwIfNoEntry: false })

  if (stat === undefined || !stat.isFile())
    fail(`cannot blame ${path} (${await unreadableReason(abs)})`, 1)

  const text = await readText(abs)

  if (text === undefined)
    fail(`cannot blame ${path} (${await unreadableReason(abs)})`, 1)

  const totalLines = text === '' ? 0 : text.replace(TRAILING_NEWLINE, '').split('\n').length

  if (from !== undefined && from > totalLines)
    fail(`${path} has ${counted(totalLines, 'line')}, ${raw} starts past the end`, 1)

  const start = from ?? 1
  const end = to === undefined ? totalLines : Math.min(to, totalLines)

  const argv = ['git', 'blame', '--porcelain']

  if (from !== undefined && totalLines > 0)
    argv.push('-L', `${start},${end}`)

  argv.push('--', path)

  const ran = await runCommand(argv, { cwd })

  if (ran.code !== 0) {
    const msg = ran.text.trim()

    if (NOT_A_REPO.test(msg))
      fail('not a git repository', 2)

    if (UNTRACKED.test(msg))
      fail(`${path} is untracked or not in HEAD`, 1)

    fail(`git blame failed on ${path}: ${msg}`, 1)
  }

  const lines = parseBlamePorcelain(ran.stdout, now)

  return {
    path,
    from: lines[0]?.line ?? start,
    to: lines.at(-1)?.line ?? end,
    lines,
  }
}

function formatBlock(block: BlameBlock): string {
  const colors = paint(process.stdout)
  const p = role('path', process.stdout)
  const id = role('id', process.stdout)
  const header = block.lines.length === 0 ? p(block.path) : p(`${block.path}:${block.from}-${block.to}`)

  if (block.lines.length === 0)
    return `${header}\n  (empty file)`

  const lineWidth = String(block.lines.at(-1)?.line ?? 0).length
  const rows = block.lines.map(entry => ({
    line: String(entry.line).padStart(lineWidth),
    sha: entry.sha,
    author: truncate(entry.author || '-', AUTHOR_WIDTH),
    when: `${entry.date} (${entry.age})`,
    summary: truncate(entry.summary || '-', SUBJECT_WIDTH),
    text: entry.text.length > LONGEST_LINE ? `${entry.text.slice(0, LONGEST_LINE - 1)}…` : entry.text,
  }))
  const authorWidth = Math.max(...rows.map(row => row.author.length))
  const whenWidth = Math.max(...rows.map(row => row.when.length))
  const summaryWidth = Math.max(...rows.map(row => row.summary.length))

  const formatted = rows.map(row =>
    `${colors.dim(row.line)}  ${id(row.sha)}  ${row.author.padEnd(authorWidth)}  ${colors.dim(row.when.padEnd(whenWidth))}  ${colors.dim(row.summary.padEnd(summaryWidth))}  ${colors.dim('│')} ${row.text}`,
  )

  return [header, ...formatted].join('\n')
}

export async function blame(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    exits: EXITS,
    positionals: ['<file[:from-to]>...'],
    replaces: 'git blame -L and git show per commit',
    examples: [
      ['src blame src/cli.ts:1-20', 'line-by-line blame with commit subject for lines 1-20'],
      ['src blame src/a.ts:10-25 src/b.ts:5', 'blame multiple spans in one call'],
    ],
  })

  if (positionals.length === 0)
    badUsage('give one or more files or file:from-to spans')

  const cwd = process.cwd()
  const inside = await runCommand(['git', 'rev-parse', '--show-toplevel'], { cwd })

  if (inside.code !== 0)
    fail('not a git repository', 2)

  const blocks = await Promise.all(positionals.map(async target => blameTarget(target, cwd)))

  if (values.json === true) {
    printJson(blocks)

    return 0
  }

  console.log(blocks.map(formatBlock).join('\n\n'))

  return 0
}
