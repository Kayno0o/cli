import type { ExitRow } from '@kaynooo/cli-kit'
import type { Hunk } from './conflicts'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'
import { badUsage, fail, formatAge, isInteractive, jsonOption, marked, paint, parse, pool, printJson, role, table } from '@kaynooo/cli-kit'
import { pick } from '@kaynooo/cli-kit/picker'
import { branchCandidates, load } from './branch'
import { conflictHunks } from './conflicts'
import { fileLine, parseNameStatus } from './diff-helpers'
import { git } from './git'
import { operationOf } from './operation'

const USAGE = `g m [branch]: merges the branch into the current one with git merge --no-edit, saying what came in
g m --rebase <branch>: rebases the current branch onto <branch>, using the same conflict reporting and --continue / --abort
g m --pick <sha>...: cherry-picks one or more commits onto the current branch, using the same conflict reporting and --continue / --abort

Without a branch, on a terminal, picks one with a preview of what merging it would do (enter merges, ctrl-s squashes); without a terminal it lists the branches with that verdict. A merge, rebase or cherry-pick in progress is refused here: \`g m --continue\` or \`g m --abort\`.
Staged changes are refused, and so are unstaged ones in files the merge changes; other unstaged edits stay as they are.
On a conflict every conflicted file is listed with its conflict regions and the exit is 1.`
const EXITS: ExitRow[] = [[0, 'it merged, rebased or cherry-picked, the branch was already up to date, or --dry-run found no conflict'], [1, 'a conflict, a dirty tree, an unknown branch or commit, a refused step or git failed'], [2, 'outside a git repository or a usage error']]

const OPTIONS = {
  'abort': { type: 'boolean', description: 'give up the merge, rebase, cherry-pick, or conflicted squash in progress', conflicts: ['continue', 'dry-run', 'rebase', 'pick'] },
  'continue': { type: 'boolean', description: 'finish the merge, rebase or cherry-pick in progress once no conflict marker is left', conflicts: ['abort', 'dry-run', 'rebase', 'pick'] },
  'squash': { type: 'boolean', short: 's', description: 'stage the branch\'s changes without committing or recording a merge', conflicts: ['abort', 'continue', 'dry-run', 'rebase', 'pick'] },
  'rebase': { type: 'boolean', short: 'r', description: 'rebase the current branch onto the target branch instead of merging', conflicts: ['abort', 'continue', 'squash', 'dry-run', 'pick'] },
  'pick': { type: 'boolean', short: 'p', description: 'cherry-pick one or more commits onto the current branch', conflicts: ['abort', 'continue', 'squash', 'rebase', 'dry-run'] },
  'dry-run': { type: 'boolean', short: 'n', description: 'say whether the merge would conflict, and where, without touching the tree', conflicts: ['abort', 'continue', 'rebase', 'pick'] },
  'json': jsonOption('{outcome, branch?, picked?, into, sha?, commits?, files?: [{status, path, from?}], conflicts?: [{path, hunks: [{from, to, lines: [{line, text}]}]}]}, outcome being fast-forward, merge, squashed, rebased, picked, up-to-date, conflict, clean (dry run), aborted or refused; with no branch an array of {name, remote, ahead, behind, outcome, conflicts: [path], when, subject}'),
} as const

const NOT_A_REPOSITORY = /not a git repository/i
const CONCURRENCY = 8
const HEADS_PREFIX = /^refs\/heads\//
const EDITOR_OFF = { ...process.env, GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' }

interface Conflict {
  path: string
  hunks: Hunk[]
  // Git wrote its markers into the file, both sides being there and text, and the file is no longer either side as it stood, so a file left with none is resolved.
  isMarked: boolean
}

// git's own test for a binary file: a NUL byte in its first 8000.
const BINARY_PROBE = 8000
const SYMLINK_MODE = '120000'

async function ran(args: string[], env?: Record<string, string | undefined>): Promise<string> {
  const { code, stdout, stderr } = await git(args, env)

  if (code !== 0)
    fail(`git ${args[0]} failed:\n${(stderr || stdout).trim()}`, NOT_A_REPOSITORY.test(stderr) ? 2 : 1)

  return stdout
}

async function succeeds(args: string[]): Promise<boolean> {
  return (await git(args)).code === 0
}

async function currentBranch(): Promise<string> {
  const name = (await ran(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()

  return name === 'HEAD' ? 'HEAD (detached)' : name
}

async function gitDirPath(): Promise<string> {
  return (await ran(['rev-parse', '--absolute-git-dir'])).trim()
}

async function activeOperation(): Promise<'merge' | 'rebase' | 'cherry-pick' | null> {
  const kind = operationOf(await gitDirPath())?.kind

  return kind === 'merge' || kind === 'rebase' || kind === 'cherry-pick' ? kind : null
}

async function rebaseDir(): Promise<string | undefined> {
  const dir = await gitDirPath()

  for (const name of ['rebase-merge', 'rebase-apply']) {
    const candidate = join(dir, name)

    if (existsSync(candidate))
      return candidate
  }

  return undefined
}

function readTrimmed(path: string): string | undefined {
  try {
    const text = readFileSync(path, 'utf8').trim()

    return text === '' ? undefined : text
  }
  catch {
    return undefined
  }
}

// Reads the actual onto target and original branch name from git's rebase state directory (not REBASE_HEAD, which is the commit being replayed).
async function rebaseTarget(fallbackBranch: string): Promise<{ onto: string, branch: string }> {
  const dir = await rebaseDir()

  if (dir === undefined)
    return { onto: 'onto', branch: fallbackBranch }

  const headName = readTrimmed(join(dir, 'head-name'))
  const branch = headName === undefined ? fallbackBranch : headName.replace(HEADS_PREFIX, '')
  const ontoSha = readTrimmed(join(dir, 'onto'))

  if (ontoSha === undefined)
    return { onto: 'onto', branch }

  const named = await git(['for-each-ref', '--points-at', ontoSha, '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])
  const firstRef = named.code === 0 ? named.stdout.split('\n').map(line => line.trim()).find(line => line !== '' && !line.endsWith('/HEAD')) : undefined

  return { onto: firstRef ?? ontoSha.slice(0, 7), branch }
}

async function squashConflicted(): Promise<boolean> {
  const dir = await gitDirPath()

  return existsSync(join(dir, 'SQUASH_MSG')) && (await unmergedStages()).size > 0
}

interface Stage { mode: string, blob: string }

// The index stages of each unmerged path, by its path from the top: 2 for ours and 3 for theirs.
async function unmergedStages(): Promise<Map<string, Map<string, Stage>>> {
  const stages = new Map<string, Map<string, Stage>>()

  for (const entry of (await ran(['ls-files', '-u', '-z', '--full-name', '--', ':/'])).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    const [mode = '', blob = '', stage = ''] = entry.slice(0, tab).split(' ')

    stages.set(path, (stages.get(path) ?? new Map<string, Stage>()).set(stage, { mode, blob }))
  }

  return stages
}

// Whether git could have marked a conflict: both sides are text files, and the file is neither of them as it stood, which is what git leaves where it declines to merge (a `merge=binary` or `-merge` attribute, a file over its size limit).
async function isMarkable(path: string, bytes: Buffer, stages: Map<string, Stage>): Promise<boolean> {
  const ours = stages.get('2')
  const theirs = stages.get('3')

  if (bytes.subarray(0, BINARY_PROBE).includes(0) || ours === undefined || theirs === undefined || ours.mode === SYMLINK_MODE || theirs.mode === SYMLINK_MODE)
    return false

  const blob = (await ran(['hash-object', '--', path])).trim()

  return blob !== ours.blob && blob !== theirs.blob
}

// Every conflicted file of the repository, wherever gm runs from, its path relative to the current folder.
async function conflicted(): Promise<Conflict[]> {
  const top = (await ran(['rev-parse', '--show-toplevel'])).trim()

  return Promise.all([...await unmergedStages()].map(async ([fromTop, stages]) => {
    const path = relative(process.cwd(), join(top, fromTop))
    let bytes: Buffer

    try {
      bytes = readFileSync(path)
    }
    catch {
      return { path, hunks: [], isMarked: false }
    }

    const isText = !bytes.subarray(0, BINARY_PROBE).includes(0)

    return { path, hunks: isText ? conflictHunks(bytes.toString('utf8')) : [], isMarked: await isMarkable(path, bytes, stages) }
  }))
}

function conflictLines(conflicts: Conflict[]): string[] {
  return conflicts.flatMap(({ path, hunks }) => hunks.length === 0
    ? [`${role('path', process.stdout)(path)}: conflicted, no markers to show (deleted on a side, binary or a mode change)`]
    : hunks.flatMap(hunk => [role('path', process.stdout)(`${path}:${hunk.from}-${hunk.to}`), ...hunk.lines.map(({ line, text }) => `${line}  ${text}`), '']))
}

// Reports a merge, squash, rebase, or cherry-pick that left conflicts, exit 1.
function conflictReport(branch: string, into: string, conflicts: Conflict[], json: boolean, kind: 'merge' | 'squash' | 'rebase' | 'cherry-pick' = 'merge'): number {
  if (json) {
    printJson({ outcome: 'conflict', branch, into, conflicts: conflicts.map(({ path, hunks }) => ({ path, hunks })) })

    return 1
  }

  let verb = `merging ${branch} into ${into}`

  if (kind === 'rebase')
    verb = `rebasing ${into} onto ${branch}`
  else if (kind === 'cherry-pick')
    verb = `cherry-picking ${branch} onto ${into}`

  console.log([marked('problem', `${verb} left ${conflicts.length} conflicted ${conflicts.length === 1 ? 'file' : 'files'}`, process.stdout), ...conflictLines(conflicts)].join('\n').trimEnd())
  console.log(kind === 'squash' ? '\nresolve the files and commit them with g c --staged, or g m --abort to give up' : '\nresolve the files, then g m --continue, or g m --abort')

  return 1
}

// Reports a finished merge from the commit it started at.
async function mergedReport(before: string, branch: string, into: string, json: boolean): Promise<number> {
  const sha = (await ran(['rev-parse', 'HEAD'])).trim()
  const parents = (await ran(['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').length - 1
  const outcome = parents > 1 ? 'merge' : 'fast-forward'
  const commits = Number((await ran(['rev-list', '--count', `${before}..HEAD`])).trim()) - (parents > 1 ? 1 : 0)
  const changed = await ran(['diff', '--name-status', '-M', before, 'HEAD'])

  if (json) {
    printJson({ outcome, branch, into, sha, commits, files: parseNameStatus(changed) })

    return 0
  }

  const count = `${commits} ${commits === 1 ? 'commit' : 'commits'}`
  const how = outcome === 'merge' ? `merge commit ${sha.slice(0, 7)}` : 'fast-forward'
  const list = changed.split('\n').filter(Boolean)

  console.log([marked('ok', `${into} <- ${branch}, ${how}, ${count}, ${list.length} ${list.length === 1 ? 'file' : 'files'} changed`, process.stdout), ...list.map(fileLine)].join('\n'))

  return 0
}

async function rebasedReport(branch: string, into: string, json: boolean): Promise<number> {
  const sha = (await ran(['rev-parse', 'HEAD'])).trim()
  const commits = Number((await ran(['rev-list', '--count', `${branch}..HEAD`])).trim())
  const changed = await ran(['diff', '--name-status', '-M', branch, 'HEAD'])

  if (json) {
    printJson({ outcome: 'rebased', branch, into, sha, commits, files: parseNameStatus(changed) })

    return 0
  }

  const count = `${commits} ${commits === 1 ? 'commit' : 'commits'}`
  const list = changed.split('\n').filter(Boolean)

  console.log([marked('ok', `rebased ${into} onto ${branch} (${sha.slice(0, 7)}, ${count}, ${list.length} ${list.length === 1 ? 'file' : 'files'} changed)`, process.stdout), ...list.map(fileLine)].join('\n'))

  return 0
}

async function pickedReport(before: string, picked: readonly string[], into: string, json: boolean): Promise<number> {
  const sha = (await ran(['rev-parse', 'HEAD'])).trim()
  const commits = Number((await ran(['rev-list', '--count', `${before}..HEAD`])).trim())
  const changed = await ran(['diff', '--name-status', '-M', before, 'HEAD'])

  if (json) {
    printJson({ outcome: 'picked', picked, into, sha, commits, files: parseNameStatus(changed) })

    return 0
  }

  const count = `${commits} ${commits === 1 ? 'commit' : 'commits'}`
  const list = changed.split('\n').filter(Boolean)

  console.log([marked('ok', `picked ${count} onto ${into} (${sha.slice(0, 7)}, ${list.length} ${list.length === 1 ? 'file' : 'files'} changed)`, process.stdout), ...list.map(fileLine)].join('\n'))

  return 0
}

interface Verdict {
  outcome: 'clean' | 'conflict' | 'up-to-date'
  conflicts: string[]
}

// What merging the branch into HEAD would do, from git merge-tree: nothing is written to the tree or the index.
async function verdictOf(branch: string): Promise<Verdict> {
  if (await succeeds(['merge-base', '--is-ancestor', branch, 'HEAD']))
    return { outcome: 'up-to-date', conflicts: [] }

  const { code, stdout, stderr } = await git(['merge-tree', '--write-tree', '--name-only', 'HEAD', branch])

  if (code > 1)
    fail(`git merge-tree failed:\n${(stderr || stdout).trim()}`)

  const [, ...rest] = stdout.split('\n')

  return { outcome: code === 0 ? 'clean' : 'conflict', conflicts: [...new Set(rest.slice(0, Math.max(0, rest.indexOf(''))))] }
}

function verdictText(verdict: Verdict, tint = paint(process.stdout)): string {
  if (verdict.outcome === 'up-to-date')
    return tint.dim('merged already')

  return verdict.outcome === 'clean' ? tint.green('clean') : tint.red(`conflicts: ${verdict.conflicts.join(', ')}`)
}

// Reports a squash merge, whose changes wait in the index for a commit.
async function squashedReport(before: string, branch: string, into: string, json: boolean): Promise<number> {
  const commits = Number((await ran(['rev-list', '--count', `${before}..${branch}`])).trim())
  const changed = await ran(['diff', '--cached', '--name-status', '-M'])

  if (json) {
    printJson({ outcome: 'squashed', branch, into, commits, files: parseNameStatus(changed) })

    return 0
  }

  const list = changed.split('\n').filter(Boolean)

  console.log([marked('ok', `${branch} squashed into the index of ${into}: ${commits} ${commits === 1 ? 'commit' : 'commits'}, ${list.length} ${list.length === 1 ? 'file' : 'files'}, commit them with g c --staged`, process.stdout), ...list.map(fileLine)].join('\n'))

  return 0
}

async function dryRun(branch: string, into: string, json: boolean): Promise<number> {
  const verdict = await verdictOf(branch)
  const code = verdict.outcome === 'conflict' ? 1 : 0

  if (json) {
    printJson({ outcome: verdict.outcome, branch, into, conflicts: verdict.conflicts.map(path => ({ path, hunks: [] })) })

    return code
  }

  if (verdict.outcome === 'up-to-date')
    console.log(`${branch} is already merged into ${into}`)
  else if (verdict.outcome === 'clean')
    console.log(marked('ok', `merging ${branch} into ${into} would not conflict`, process.stdout))
  else
    console.log([marked('problem', `merging ${branch} into ${into} would conflict in ${verdict.conflicts.length} ${verdict.conflicts.length === 1 ? 'file' : 'files'}`, process.stdout), ...verdict.conflicts.map(path => `  ${path}`)].join('\n'))

  return code
}

interface Candidate {
  name: string
  remote: boolean
  // Commits the branch has that the current one lacks, and the other way round.
  ahead: number
  behind: number
  when: string
  subject: string
}

// The branches to merge, the current one left out, each with how it stands against it.
async function candidates(): Promise<Candidate[]> {
  return pool(load().all, CONCURRENCY, async (branch) => {
    const [behind = '0', ahead = '0'] = (await ran(['rev-list', '--left-right', '--count', `HEAD...${branch.name}`])).trim().split('\t')

    return { name: branch.name, remote: branch.remote, ahead: Number(ahead), behind: Number(behind), when: formatAge(branch.date * 1000), subject: branch.subject }
  })
}

const PREVIEW_COMMITS = 30

// The dry run of one branch: the commits that would come in, the files they touch and the verdict.
async function preview(branch: string): Promise<string> {
  const tint = paint({ isTTY: true })
  const [log, changedFiles, verdict] = await Promise.all([ran(['log', '--format=%h %s', `-${PREVIEW_COMMITS}`, `HEAD..${branch}`]), ran(['diff', '--name-status', '-M', `HEAD...${branch}`]), verdictOf(branch)])

  return [verdictText(verdict, tint), '', tint.bold('commits coming in'), log.trim() || tint.dim('none'), '', tint.bold('files'), changedFiles.trim() || tint.dim('none')].join('\n')
}

async function listing(json: boolean): Promise<number> {
  const found = await candidates()
  const verdicts = await pool(found, CONCURRENCY, async candidate => candidate.ahead === 0 ? { outcome: 'up-to-date', conflicts: [] } satisfies Verdict : verdictOf(candidate.name))

  if (json) {
    printJson(found.map((candidate, at) => ({ ...candidate, outcome: verdicts[at]?.outcome, conflicts: verdicts[at]?.conflicts })))

    return 0
  }

  console.log(table(found.map((candidate, at) => [candidate.name, `${candidate.ahead} ahead, ${candidate.behind} behind`, verdictText(verdicts[at] as Verdict)])))

  return 0
}

async function choose(into: string): Promise<{ branch: string, squash: boolean } | undefined> {
  const tint = paint({ isTTY: true })
  const rows = (await candidates()).map(candidate => ({ hidden: [candidate.name], cells: [candidate.name, tint.green(`${candidate.ahead} ahead`), tint.red(`${candidate.behind} behind`), tint.dim(candidate.when), tint.dim(candidate.subject)] }))
  const picked = await pick(rows, { prompt: 'gm> ', header: `merge into ${tint.bold(into)}\nenter merge, ctrl-s merge --squash`, expect: ['ctrl-s'], searched: 1, preview: async hidden => preview(hidden[0] ?? '') })

  return picked === undefined || picked.hidden[0] === undefined ? undefined : { branch: picked.hidden[0], squash: picked.key === 'ctrl-s' }
}

// Staged changes would go into the merge commit, and an abort could not give back an unstaged edit in a file the merge changes; other unstaged edits stay as they are.
async function refuseUnsafeChanges(branch: string, mode: 'merge' | 'rebase' | 'cherry-pick' = 'merge'): Promise<void> {
  const paths = async (args: string[]) => (await ran([...args, '--name-only', '-z'])).split('\0').filter(path => path !== '')
  const staged = await paths(['diff', '--cached'])

  if (staged.length > 0) {
    let reason = 'would go into the merge'

    if (mode === 'rebase')
      reason = 'prevent rebasing'
    else if (mode === 'cherry-pick')
      reason = 'prevent cherry-picking'

    fail(`staged changes ${reason} (${staged.join(', ')}): commit them first (g c), or unstage them (g u --staged)`, 1)
  }

  const dirty = await paths(['diff'])

  if (dirty.length === 0)
    return

  if (mode === 'rebase' || mode === 'cherry-pick')
    fail(`uncommitted changes prevent ${mode === 'rebase' ? 'rebasing' : 'cherry-picking'} (${dirty.join(', ')}): commit them first (g c), or set them aside as a patch (g u)`, 1)

  const touched = new Set(await paths(['diff', '--no-renames', `HEAD...${branch}`]))
  const overlap = dirty.filter(path => touched.has(path))

  if (overlap.length > 0)
    fail(`uncommitted changes in files the merge changes (${overlap.join(', ')}): commit them first (g c), or set them aside as a patch (g u)`, 1)
}

function checkUnresolved(conflicts: Conflict[], into: string, json: boolean): number | undefined {
  const left = conflicts.filter(conflict => conflict.hunks.length > 0)
  // A binary file or one deleted on a side holds no markers to remove: only the user can pick its side.
  const unpicked = conflicts.filter(conflict => conflict.hunks.length === 0 && !conflict.isMarked)

  if (left.length === 0 && unpicked.length === 0)
    return undefined

  const problems = [
    left.length > 0 ? `conflict markers remain in ${left.map(conflict => conflict.path).join(', ')}` : undefined,
    unpicked.length > 0 ? `no side is picked yet in ${unpicked.map(conflict => conflict.path).join(', ')}: keep one and git add it, or git rm it` : undefined,
  ].filter(problem => problem !== undefined)

  if (json)
    printJson({ outcome: 'refused', into, conflicts: [...left, ...unpicked].map(({ path, hunks }) => ({ path, hunks })) })
  else
    console.log([...problems.map(problem => marked('problem', problem, process.stdout)), ...conflictLines([...left, ...unpicked])].join('\n').trimEnd())

  return 1
}

export async function gm(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, USAGE, OPTIONS, {
    positionals: ['[branch...]'],
    candidates: { '[branch...]': () => branchCandidates(true) },
    exits: EXITS,
    replaces: 'git merge, git rebase, git cherry-pick and reading each conflicted file for markers',
    examples: ['g m feature', ['g m --rebase main', 'rebase onto main with conflict UI'], ['g m --pick a1b2c3d', 'cherry-pick a commit with conflict UI'], ['g m --dry-run feature', 'whether it would conflict, and where'], ['g m --continue', 'finish once conflicts are resolved'], ['g m --abort', 'give up the merge, rebase, cherry-pick, or conflicted squash']],
  })
  const json = values.json === true
  const into = await currentBranch()

  if (values.abort === true || values.continue === true) {
    if (positionals.length > 0)
      badUsage('--abort and --continue take no branch or commit')

    const op = await activeOperation()
    const isMerging = op === 'merge'
    const isRebasing = op === 'rebase'
    const isCherryPicking = op === 'cherry-pick'
    const isSquashConflict = op === null && await squashConflicted()

    if (!isMerging && !isRebasing && !isCherryPicking && !isSquashConflict)
      fail('no merge, rebase or cherry-pick in progress', 1)

    if (values.abort === true) {
      if (isMerging) {
        await ran(['merge', '--abort'])
      }
      else if (isRebasing) {
        await ran(['rebase', '--abort'])
      }
      else if (isCherryPicking) {
        await ran(['cherry-pick', '--abort'])
      }
      else {
        await ran(['reset', '--merge'])
        rmSync(join(await gitDirPath(), 'SQUASH_MSG'), { force: true })
      }

      let kind = 'merge'

      if (isRebasing)
        kind = 'rebase'
      else if (isCherryPicking)
        kind = 'cherry-pick'
      else if (isSquashConflict)
        kind = 'squash merge'

      if (json)
        printJson({ outcome: 'aborted', into })
      else
        console.log(`${kind} ${isCherryPicking ? 'onto' : 'into'} ${into} aborted`)

      return 0
    }

    if (isSquashConflict)
      fail('a squash merge is not committed with g m --continue: resolve the files, then commit with g c --staged (or g m --abort to give up)', 1)

    const conflicts = await conflicted()
    const refused = checkUnresolved(conflicts, into, json)

    if (refused !== undefined)
      return refused

    if (conflicts.length > 0)
      await ran(['add', '-A', '--', ...conflicts.map(conflict => conflict.path)])

    if (isRebasing) {
      const { onto, branch: rebasedBranch } = await rebaseTarget(into)
      const cont = await git(['rebase', '--continue'], EDITOR_OFF)

      if (cont.code !== 0) {
        const nextConflicts = await conflicted()

        if (nextConflicts.length > 0)
          return conflictReport(onto, rebasedBranch, nextConflicts, json, 'rebase')

        fail(`git rebase --continue failed:\n${(cont.stderr || cont.stdout).trim()}`, 1)
      }

      const sha = (await ran(['rev-parse', 'HEAD'])).trim()
      const finalBranch = await currentBranch()

      if (json)
        printJson({ outcome: 'rebased', into: finalBranch, sha })
      else
        console.log(marked('ok', `rebased ${finalBranch} (${sha.slice(0, 7)})`, process.stdout))

      return 0
    }

    if (isCherryPicking) {
      const cont = await git(['cherry-pick', '--continue'], EDITOR_OFF)

      if (cont.code !== 0) {
        const nextConflicts = await conflicted()

        if (nextConflicts.length > 0) {
          const picking = (await ran(['rev-parse', '--short', 'CHERRY_PICK_HEAD'])).trim()

          return conflictReport(picking, into, nextConflicts, json, 'cherry-pick')
        }

        fail(`git cherry-pick --continue failed:\n${(cont.stderr || cont.stdout).trim()}`, 1)
      }

      const sha = (await ran(['rev-parse', 'HEAD'])).trim()

      if (json)
        printJson({ outcome: 'picked', into, sha })
      else
        console.log(marked('ok', `cherry-picked onto ${into} (${sha.slice(0, 7)})`, process.stdout))

      return 0
    }

    const before = (await ran(['rev-parse', 'HEAD'])).trim()
    const incoming = (await ran(['rev-parse', 'MERGE_HEAD'])).trim()

    await ran(['commit', '--no-edit'], EDITOR_OFF)

    return mergedReport(before, incoming.slice(0, 7), into, json)
  }

  if (values.pick === true) {
    if (positionals.length === 0)
      badUsage('--pick needs at least one commit')

    for (const commit of positionals) {
      if (commit.startsWith('-'))
        badUsage(`${commit} is no commit`)

      if (!await succeeds(['rev-parse', '--verify', '-q', `${commit}^{commit}`]))
        fail(`no branch or commit named ${commit}`, 1)
    }

    if (await activeOperation() !== null)
      fail('a merge, rebase or cherry-pick is already in progress: g m --continue once the conflicts are resolved, or g m --abort', 1)

    await refuseUnsafeChanges(positionals[0]!, 'cherry-pick')

    const before = (await ran(['rev-parse', 'HEAD'])).trim()
    const picked = await git(['cherry-pick', ...positionals], EDITOR_OFF)

    if (picked.code === 0)
      return pickedReport(before, positionals, into, json)

    if (await activeOperation() === 'cherry-pick') {
      const picking = (await ran(['rev-parse', '--short', 'CHERRY_PICK_HEAD'])).trim()

      return conflictReport(picking, into, await conflicted(), json, 'cherry-pick')
    }

    return fail(`git cherry-pick failed:\n${(picked.stderr || picked.stdout).trim()}`, NOT_A_REPOSITORY.test(picked.stderr) ? 2 : 1)
  }

  const [named, ...extra] = positionals

  if (extra.length > 0)
    badUsage(`give one branch to ${values.rebase === true ? 'rebase onto' : 'merge'}\n\n${USAGE}`)

  if (named === undefined && (values['dry-run'] === true || values.rebase === true))
    badUsage(`${values.rebase === true ? '--rebase' : '--dry-run'} needs the target branch`)

  let branch = named
  let squash = values.squash === true

  if (branch === undefined) {
    if (await activeOperation() !== null)
      fail('a merge, rebase or cherry-pick is in progress: g m --continue once the conflicts are resolved, or g m --abort', 1)

    if (!isInteractive() || json)
      return listing(json)

    const chosen = await choose(into)

    if (chosen === undefined) {
      return 1
    }

    ({ branch, squash } = chosen)
  }

  if (branch.startsWith('-'))
    badUsage(`${branch} is no branch name`)

  if (!await succeeds(['rev-parse', '--verify', '-q', `${branch}^{commit}`]))
    fail(`no branch or commit named ${branch}`, 1)

  if (values['dry-run'] === true)
    return dryRun(branch, into, json)

  if (await activeOperation() !== null)
    fail('a merge, rebase or cherry-pick is already in progress: g m --continue once the conflicts are resolved, or g m --abort', 1)

  const isRebase = values.rebase === true

  await refuseUnsafeChanges(branch, isRebase ? 'rebase' : 'merge')

  if (await succeeds(['merge-base', '--is-ancestor', branch, 'HEAD'])) {
    if (json)
      printJson({ outcome: 'up-to-date', branch, into })
    else
      console.log(`${into} already contains ${branch}`)

    return 0
  }

  if (isRebase) {
    const rebased = await git(['rebase', branch], EDITOR_OFF)

    if (rebased.code === 0)
      return rebasedReport(branch, into, json)

    if (await activeOperation() === 'rebase')
      return conflictReport(branch, into, await conflicted(), json, 'rebase')

    return fail(`git rebase failed:\n${(rebased.stderr || rebased.stdout).trim()}`, NOT_A_REPOSITORY.test(rebased.stderr) ? 2 : 1)
  }

  const before = (await ran(['rev-parse', 'HEAD'])).trim()
  const merged = await git(squash ? ['merge', '--squash', branch] : ['merge', '--no-edit', branch], EDITOR_OFF)

  if (merged.code === 0)
    return squash ? squashedReport(before, branch, into, json) : mergedReport(before, branch, into, json)

  if (squash) {
    const conflicts = await conflicted()

    if (conflicts.length > 0)
      return conflictReport(branch, into, conflicts, json, 'squash')
  }
  else if (await activeOperation() === 'merge') {
    return conflictReport(branch, into, await conflicted(), json, 'merge')
  }

  return fail(`git merge failed:\n${(merged.stderr || merged.stdout).trim()}`, NOT_A_REPOSITORY.test(merged.stderr) ? 2 : 1)
}
