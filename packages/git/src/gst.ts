import type { ExitRow } from '@kaynooo/cli-kit'
import type { Change, Operation, Status } from './status'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, paint, parse, printJson, role, watching, watchOption, wholeNumber, withoutWatch } from '@kaynooo/cli-kit'
import { letter } from './colour'
import { git } from './git'
import { operationOf } from './operation'
import { parseStatus, stashOf, summary } from './status'

const USAGE = `g st [-n N] [--author <who>] [--path <path>] [--since <date>] [--range <a..b>] [-S <text>] [-G <regex>] [dir]: the repository's branch, upstream, changed files and HEAD in one line, then the changed paths by staged, unstaged and untracked

For multiple repositories across a workspace, use \`ws repos\`.`
const EXITS: ExitRow[] = [[0, 'it printed the status'], [1, 'git log failed (e.g. an invalid --range or --pickaxe-regex)'], [2, 'outside a git repository or a usage error']]

const OPTIONS = {
  'limit': { type: 'string', short: 'n', description: 'add the last N commits as <sha7> <title>', conflicts: ['log'] },
  'log': { type: 'string', short: 'l', description: 'the former spelling of --limit', conflicts: ['limit'] },
  'author': { type: 'string', description: 'filter commits by author name or email (implies -n 20 unless -n is given)' },
  'path': { type: 'string', description: 'filter commits touching this path (implies -n 20 unless -n is given)' },
  'since': { type: 'string', description: 'filter commits since this date or duration (e.g. "2 weeks ago")' },
  'range': { type: 'string', description: 'commit range to list (e.g. main..HEAD)' },
  'pickaxe': { type: 'string', short: 'S', description: 'filter commits that change the number of occurrences of this text (implies -n 20 unless -n is given)', conflicts: ['pickaxe-regex'] },
  'pickaxe-regex': { type: 'string', short: 'G', description: 'filter commits whose diff matches this regex (implies -n 20 unless -n is given)', conflicts: ['pickaxe'] },
  'watch': watchOption('the status'),
  'json': jsonOption('{branch, oid, upstream, ahead, behind, head, staged, unstaged, untracked, conflicted, operation, stash, commits}, operation being {kind, step?, total?} while a rebase, merge, cherry-pick, revert or bisect is in progress and null otherwise'),
} as const

type Commit = string[]
interface Extra {
  operation: Operation | null
  stash: number
}

// The status as --json prints it, `commits` left out when none were asked for.
function jsonOf(status: Status, head: { sha: string, title: string } | null, commits?: Commit[], extra?: Extra) {
  return {
    branch: status.branch,
    oid: status.oid,
    upstream: status.upstream,
    ahead: status.aheadBehind?.ahead ?? null,
    behind: status.aheadBehind?.behind ?? null,
    head,
    staged: status.changes.filter(change => change.index !== '.').map(({ index, path, from }) => ({ status: index, path, ...(from === undefined ? {} : { from }) })),
    unstaged: status.changes.filter(change => change.worktree !== '.').map(({ worktree, path }) => ({ status: worktree, path })),
    untracked: status.untracked,
    conflicted: status.conflicted,
    ...extra === undefined ? {} : { operation: extra.operation, stash: extra.stash },
    ...commits === undefined ? {} : { commits: commits.map(([commitSha = '', commitTitle = '']) => ({ sha: commitSha, title: commitTitle })) },
  }
}

function group(title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : [paint(process.stdout).bold(`${title}:`), ...lines.map(line => `  ${line}`)]
}

function staged({ index, from, path }: Change): string {
  return `${letter(index)} ${from === undefined ? '' : `${from} -> `}${path}`
}

export async function gst(argv: string[]): Promise<number> {
  const parsed = parse(argv, USAGE, OPTIONS, {
    exits: EXITS,
    positionals: ['[dir]'],
    replaces: 'git status --short and git log --oneline',
    examples: ['g st', ['g st -n 5', 'with the last five commits'], ['g st --path src/api.ts --author alice', 'filtered commit history'], ['g st -S "legacyToken"', 'commits that added or removed legacyToken']],
  })

  if (parsed.positionals.length > 1)
    fail(`g st takes at most one directory (use \`ws repos\` for multiple repositories)\n\n${USAGE}`)

  let targetDir: string | undefined

  if (parsed.positionals.length === 1) {
    targetDir = resolve(parsed.positionals[0]!)

    if (statSync(targetDir, { throwIfNoEntry: false })?.isDirectory() !== true)
      fail(`${parsed.positionals[0]} is not a directory`)
  }

  if (parsed.values.watch !== undefined)
    return watching(parsed.values.watch, async () => gst(withoutWatch(argv)))

  if (parsed.values.range?.startsWith('-') === true)
    badUsage(`--range takes a commit range, not ${parsed.values.range}`)

  if (parsed.values.pickaxe === '')
    badUsage('--pickaxe takes a non-empty search string')

  if (parsed.values['pickaxe-regex'] === '')
    badUsage('--pickaxe-regex takes a non-empty regex')

  const inDir = targetDir === undefined ? [] : ['-C', targetDir]
  const hasLogFilter = parsed.values.author !== undefined || parsed.values.path !== undefined || parsed.values.since !== undefined || parsed.values.range !== undefined || parsed.values.pickaxe !== undefined || parsed.values['pickaxe-regex'] !== undefined
  const asked = parsed.values.limit ?? parsed.values.log
  const defaultCount = hasLogFilter ? 20 : 0
  const count = asked === undefined ? defaultCount : wholeNumber(asked, 'limit', 1)
  const logArgs = count === 0
    ? undefined
    : [
      ...inDir,
      'log',
      `-${count}`,
      '--format=%h%x00%s',
      ...(parsed.values.author === undefined ? [] : [`--author=${parsed.values.author}`]),
      ...(parsed.values.since === undefined ? [] : [`--since=${parsed.values.since}`]),
      ...(parsed.values.pickaxe === undefined ? [] : [`-S${parsed.values.pickaxe}`]),
      ...(parsed.values['pickaxe-regex'] === undefined ? [] : [`-G${parsed.values['pickaxe-regex']}`]),
      ...(parsed.values.range === undefined ? [] : ['--end-of-options', parsed.values.range]),
      ...(parsed.values.path === undefined ? [] : ['--', parsed.values.path]),
    ]
  const [read, head, log, gitDir] = await Promise.all([
    git([...inDir, 'status', '--porcelain=v2', '--branch', '--show-stash']),
    git([...inDir, 'log', '-1', '--format=%h%x00%s']),
    logArgs === undefined ? undefined : git(logArgs),
    git([...inDir, 'rev-parse', '--absolute-git-dir']),
  ])
  const status = read.code === 0 ? parseStatus(read.stdout) : null

  if (status === null)
    fail(read.stderr.trim() || 'not inside a git repository')

  if (log !== undefined && log.code !== 0 && (parsed.values.range !== undefined || parsed.values['pickaxe-regex'] !== undefined || status.oid !== '(initial)'))
    fail(log.stderr.trim() || 'git log failed', 1)

  const extra = { operation: gitDir.code === 0 ? operationOf(gitDir.stdout.trim()) : null, stash: stashOf(read.stdout) }
  const commits = log?.code === 0 ? log.stdout.trimEnd().split('\n').filter(Boolean).map(line => line.split('\0')) : []

  if (parsed.values.json === true) {
    const [sha, title] = head.code === 0 && head.stdout.trim() !== '' ? head.stdout.trim().split('\0') : []

    printJson(jsonOf(status, sha === undefined ? null : { sha, title: title ?? '' }, commits, extra))

    return 0
  }

  const lines = [
    summary(status, head.code === 0 ? head.stdout : '', extra),
    ...group('staged', status.changes.filter(change => change.index !== '.').map(staged)),
    ...group('unstaged', status.changes.filter(change => change.worktree !== '.').map(change => `${letter(change.worktree)} ${change.path}`)),
    ...group('untracked', status.untracked.map(file => paint(process.stdout).dim(file))),
    ...group('conflicted', status.conflicted.map(file => paint(process.stdout).red(file))),
    ...group('commits', commits.map(([commitSha = '', commitTitle = '']) => `${role('id', process.stdout)(commitSha)} ${commitTitle}`)),
  ]

  console.log(lines.join('\n'))

  return 0
}
