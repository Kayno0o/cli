import type { Command, ExitRow } from '@kaynooo/cli-kit'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, formatAge, formatSize, jsonOption, paint, parse, printJson, role, table } from '@kaynooo/cli-kit'
import { showDiff } from './diff-helpers'
import { git } from './git'

const DISCARD_USAGE = `g u <path>...: discards unstaged changes to the paths given, saving them as a patch in .git/gu/
g u --staged <path>...: unstages the paths, leaving the working tree untouched
g u --commit: undoes the last commit, leaving its changes staged (refused when pushed or a merge)

Without a path it is a usage error, never "everything"; a path with no change is refused with nothing done.
A file added with git add -N leaves the index and the disk.
Put a saved patch back with \`g u pop\`, or \`git apply --3way <patch>\` when the file has moved on (stages the restored change; on overlap it leaves conflict markers in the file and keeps the patch).`

const EXITS: ExitRow[] = [[0, 'it undid what was asked'], [1, 'a path has no change, the commit is pushed, a patch cannot apply or git refused'], [2, 'a usage error or outside a git repository']]

const DISCARD_OPTIONS = {
  staged: { type: 'boolean', short: 's', description: 'unstage the paths, the working tree untouched', conflicts: ['commit'] },
  commit: { type: 'boolean', short: 'c', description: 'undo the last commit, keeping its changes staged', conflicts: ['staged'] },
  json: jsonOption('{action, paths?, saved?, commit?} of what was undone, saved being the patch of a discard'),
} as const

const LITERAL = { ...process.env, GIT_LITERAL_PATHSPECS: '1' }
// A patch `git apply` takes whatever the config says: no external diff tool or textconv view, no colour, the a/ and b/ prefixes, paths from the top.
const PLAIN_PATCH = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/']
const NOT_A_REPOSITORY = /not a git repository/i
const GIT_PREFIX = /^[ab]\//
const DIGITS = /^\d+$/
const MAX_SAVED_PATCHES = 50
const MAX_PATCH_AGE_MS = 30 * 24 * 60 * 60 * 1000

interface SavedPatch {
  id: string
  path: string
  mtimeMs: number
  size: number
  files: string[]
}

// Runs git, failing with its message and with what stands by then: nothing undone, unless a step past the first says otherwise.
async function checked(args: string[], standing = 'nothing undone'): Promise<string> {
  const { code, stdout, stderr } = await git(args, LITERAL)
  const command = args[0] === '-C' ? args[2] : args[0]

  if (code !== 0)
    fail(`git ${command} failed, ${standing}:\n${stderr.trim()}`, NOT_A_REPOSITORY.test(stderr) ? 2 : 1)

  return stdout
}

async function guFolder(): Promise<string> {
  return join(resolve((await checked(['rev-parse', '--git-dir'])).trim()), 'gu')
}

function patchFiles(text: string): string[] {
  const names = Bun.diff.parsePatch(text)
    .map(patch => ((patch.newFileName !== '/dev/null' ? patch.newFileName : patch.oldFileName) ?? '').replace(GIT_PREFIX, ''))
    .filter(name => name !== '' && name !== '/dev/null')

  return [...new Set(names)]
}

async function listPatches(): Promise<SavedPatch[]> {
  const folder = await guFolder()

  if (!existsSync(folder))
    return []

  const patches: SavedPatch[] = []

  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.patch'))
      continue

    const path = join(folder, name)

    try {
      const info = statSync(path, { throwIfNoEntry: false })

      if (info === undefined)
        continue

      const files = patchFiles(readFileSync(path, 'utf8'))

      patches.push({ id: name.slice(0, -'.patch'.length), path, mtimeMs: info.mtimeMs, size: info.size, files })
    }
    catch {
      // Skip unreadable patches.
    }
  }

  return patches.toSorted((a, b) => b.mtimeMs - a.mtimeMs || b.id.localeCompare(a.id))
}

function prunePatches(folder: string): void {
  if (!existsSync(folder))
    return

  const cutoff = Date.now() - MAX_PATCH_AGE_MS
  const entries = readdirSync(folder)
    .filter(name => name.endsWith('.patch'))
    .map((name) => {
      const path = join(folder, name)

      return { path, mtimeMs: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }
    })
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs)

  for (const [index, entry] of entries.entries()) {
    if (index >= MAX_SAVED_PATCHES || entry.mtimeMs < cutoff)
      rmSync(entry.path, { force: true })
  }
}

function pickPatch(patches: SavedPatch[], selector: string | undefined): SavedPatch {
  if (patches.length === 0)
    fail('no saved patches in .git/gu/', 1)

  if (selector === undefined)
    return patches[0]!

  if (DIGITS.test(selector)) {
    const at = Number(selector)
    const hit = patches[at]

    if (hit !== undefined)
      return hit
  }

  const clean = selector.endsWith('.patch') ? selector.slice(0, -'.patch'.length) : selector
  const exact = patches.find(patch => patch.id === clean)

  if (exact !== undefined)
    return exact

  const matching = patches.filter(patch => patch.id.includes(clean))

  if (matching.length === 1)
    return matching[0]!

  if (matching.length > 1)
    fail(`${selector} matches ${matching.length} patches: ${matching.map(patch => patch.id).join(', ')}`, 1)

  return fail(`no saved patch matching ${selector}`, 1)
}

async function guLs(argv: string[]): Promise<number> {
  const { values } = parse(argv, 'g u ls [--json]: lists saved discard patches in .git/gu/', {
    json: jsonOption('[{index, id, path, size, mtime, files}]'),
  }, { positionals: [], exits: EXITS })

  const patches = await listPatches()

  if (values.json === true) {
    printJson(patches.map((patch, index) => ({ index, id: patch.id, path: patch.path, size: patch.size, mtime: new Date(patch.mtimeMs).toISOString(), files: patch.files })))

    return 0
  }

  if (patches.length === 0) {
    console.log(paint(process.stdout).dim('no saved patches'))

    return 0
  }

  const { dim } = paint(process.stdout)

  console.log(table(patches.map((patch, index) => [dim(String(index)), role('id', process.stdout)(patch.id), dim(formatAge(patch.mtimeMs)), dim(formatSize(patch.size)), patch.files.join(', ')])))

  return 0
}

async function guShow(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, 'g u show [id] [--json]: shows a saved patch (newest by default)', {
    json: jsonOption('{id, path, files, patch}'),
  }, { positionals: ['[id]'], exits: EXITS })

  const patch = pickPatch(await listPatches(), positionals[0])
  const text = readFileSync(patch.path, 'utf8')

  if (values.json === true) {
    printJson({ id: patch.id, path: patch.path, files: patch.files, patch: text })

    return 0
  }

  await showDiff(text)

  return 0
}

async function guPop(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, 'g u pop [id] [--json]: applies and removes a saved patch (newest by default)', {
    json: jsonOption('{action: "pop", id, paths}'),
  }, { positionals: ['[id]'], exits: EXITS })

  const patch = pickPatch(await listPatches(), positionals[0])
  const top = (await checked(['rev-parse', '--show-toplevel'])).trim()
  const check = await git(['-C', top, 'apply', '--check', '--whitespace=nowarn', patch.path])

  if (check.code !== 0)
    fail(`patch ${patch.id} does not apply cleanly, kept in ${patch.path} (try git apply --3way ${patch.path}; it stages the change and leaves conflict markers on overlap):\n${check.stderr.trim()}`, 1)

  await checked(['-C', top, 'apply', '--whitespace=nowarn', patch.path], `patch kept in ${patch.path}`)
  rmSync(patch.path, { force: true })

  if (values.json === true)
    printJson({ action: 'pop', id: patch.id, paths: patch.files })
  else
    console.log(`restored ${patch.files.join(', ') || patch.id} from ${patch.id}`)

  return 0
}

async function guDrop(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, 'g u drop [id | --all] [--json]: removes a saved patch (or all of them)', {
    all: { type: 'boolean', short: 'a', description: 'remove all saved patches' },
    json: jsonOption('{action: "drop", id} or {action: "drop", dropped: [...]}'),
  }, { positionals: ['[id]'], exits: EXITS })

  const patches = await listPatches()

  if (values.all === true) {
    if (positionals.length > 0)
      badUsage('g u drop --all takes no patch id')

    for (const patch of patches)
      rmSync(patch.path, { force: true })

    if (values.json === true)
      printJson({ action: 'drop', dropped: patches.map(patch => patch.id) })
    else
      console.log(`dropped ${patches.length} saved ${patches.length === 1 ? 'patch' : 'patches'}`)

    return 0
  }

  const patch = pickPatch(patches, positionals[0])

  rmSync(patch.path, { force: true })

  if (values.json === true)
    printJson({ action: 'drop', id: patch.id })
  else
    console.log(`dropped ${patch.id}`)

  return 0
}

async function guRevert(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, 'g u revert <sha> [--json]: reverts a commit with git revert --no-edit', {
    json: jsonOption('{action: "revert", target, commit: {sha, title}}'),
  }, { positionals: ['<sha>'], exits: EXITS })

  const sha = positionals[0]

  if (sha.startsWith('-'))
    badUsage(`${sha} is not a commit sha`)

  const resolved = (await checked(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])).trim()
  const reverted = await git(['revert', '--no-edit', resolved], { ...process.env, GIT_EDITOR: 'true' })

  if (reverted.code !== 0)
    fail(`git revert failed:\n${(reverted.stderr || reverted.stdout).trim()}`, 1)

  const created = (await checked(['log', '-1', '--format=%h%x00%s'])).trim().split('\0')

  if (values.json === true)
    printJson({ action: 'revert', target: resolved, commit: { sha: created[0] ?? '', title: created[1] ?? '' } })
  else
    console.log(`reverted ${resolved.slice(0, 7)} as ${created[0] ?? ''} ${created[1] ?? ''}`)

  return 0
}

// The tracked paths among the given ones that differ, from the index (or from HEAD with `cached`).
async function changed(paths: string[], cached: boolean): Promise<string[]> {
  const out = await checked(['diff', ...cached ? ['--cached'] : [], '--name-only', '--no-relative', '-z', '--', ...paths])

  return out.split('\0').filter(Boolean)
}

async function undoCommit(): Promise<{ sha: string, title: string }> {
  const read = await git(['log', '-1', '--format=%h%x00%P%x00%s'], LITERAL)

  if (read.code !== 0)
    fail(NOT_A_REPOSITORY.test(read.stderr) ? 'not inside a git repository' : 'there is no commit to undo', NOT_A_REPOSITORY.test(read.stderr) ? 2 : 1)

  const [sha = '', parents = '', title = ''] = read.stdout.trim().split('\0')
  const count = parents.split(' ').filter(Boolean).length

  // A commit the upstream holds is shared: undoing it would leave the branch to be force-pushed.
  if ((await git(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'])).code === 0)
    fail(`${sha} is already on the upstream, undo it with g u revert ${sha} instead`, 1)

  if (count !== 1)
    fail(count === 0 ? `${sha} is the first commit, there is nothing before it to go back to` : `${sha} is a merge, g u does not undo those`, 1)

  await checked(['reset', '--soft', 'HEAD~1'])

  return { sha, title }
}

async function guDiscard(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv, DISCARD_USAGE, DISCARD_OPTIONS, {
    positionals: ['[path]...'],
    exits: EXITS,
    replaces: 'git restore, git restore --staged, git stash, git revert and git reset --soft HEAD~1 typed blind',
    examples: [
      ['g u src/a.ts', 'discard its unstaged changes, saved as a patch'],
      ['g u --staged src/a.ts', 'unstage it'],
      ['g u --commit', 'undo the last commit, changes staged'],
    ],
  })

  if (values.commit === true) {
    if (positionals.length > 0)
      badUsage('--commit undoes the whole last commit: it takes no path')

    const undone = await undoCommit()

    if (values.json === true)
      printJson({ action: 'commit', commit: undone })
    else
      console.log(`undid ${undone.sha} ${undone.title}, its changes are staged (git reflog keeps the commit)`)

    return 0
  }

  if (positionals.length === 0)
    badUsage('g u needs the paths to undo: g u src/a.ts (--commit undoes the last commit, g u ls lists saved patches)')

  const staged = values.staged === true
  // Every path must have a change, so a typo next to a real path discards nothing.
  const each = await Promise.all(positionals.map(async path => changed([path], staged)))
  const unchanged = positionals.filter((_, at) => each[at]?.length === 0)

  if (unchanged.length > 0)
    fail(`no ${staged ? 'staged' : 'unstaged'} change in ${unchanged.join(', ')}, nothing undone`, 1)

  const paths = [...new Set(each.flat())]

  if (staged) {
    // Before the first commit there is no HEAD to restore from, so the paths just leave the index.
    const hasHead = (await git(['rev-parse', '--verify', '-q', 'HEAD'], LITERAL)).code === 0

    await checked(hasHead ? ['restore', '--staged', '--', ...positionals] : ['rm', '--cached', '-r', '--quiet', '--', ...positionals])

    if (values.json === true)
      printJson({ action: 'unstage', paths })
    else
      console.log(`unstaged ${paths.join(', ')}`)

    return 0
  }

  const patch = await checked(['diff', ...PLAIN_PATCH, '--', ...positionals])
  const folder = await guFolder()
  const saved = join(folder, `${new Date().toISOString().replaceAll(':', '-')}.patch`)
  const top = (await checked(['rev-parse', '--show-toplevel'])).trim()

  mkdirSync(folder, { recursive: true })
  writeFileSync(saved, patch)
  prunePatches(folder)

  // Taking the patch back out of the working tree as it stands proves it holds the change before anything is lost.
  const reverts = await git(['-C', top, 'apply', '--check', '--reverse', '--whitespace=nowarn', saved])

  if (reverts.code !== 0)
    fail(`the patch saved to ${saved} would not put the change back, nothing discarded:\n${reverts.stderr.trim()}`, 1)

  // A path added with `git add -N` would be emptied by restore and kept in the index, where `git apply` refuses to create it again: it leaves the index and the disk instead.
  const intended = (await checked(['diff', '--name-only', '--no-relative', '--diff-filter=A', '-z', '--', ...positionals])).split('\0').filter(Boolean)
  const tracked = paths.filter(path => !intended.includes(path))

  const standing = `the change is saved to ${saved}`

  if (intended.length > 0) {
    await checked(['-C', top, 'rm', '--cached', '--quiet', '--', ...intended], standing)

    for (const path of intended)
      rmSync(join(top, path), { force: true })
  }

  if (tracked.length > 0)
    await checked(['-C', top, 'restore', '--', ...tracked], standing)

  if (values.json === true)
    printJson({ action: 'discard', paths, saved })
  else
    console.log(`discarded ${paths.join(', ')}, saved to ${saved} (g u pop or git apply --3way puts it back; --3way stages the change and leaves conflict markers on overlap, keeping the patch)`)

  return 0
}

export const gu: Command = {
  summary: 'undo changes saving patches (ls/list, show, pop, drop, --staged, --commit, revert)',
  defaultCommand: 'discard',
  commands: {
    discard: { run: guDiscard, summary: 'discard unstaged changes (saved as a patch; restore with g u pop or git apply --3way), unstage (--staged) or undo last commit (--commit)' },
    ls: { run: guLs, summary: 'list saved discard patches in .git/gu/' },
    show: { run: guShow, summary: 'show a saved patch (newest by default)' },
    pop: { run: guPop, summary: 'apply and remove a saved patch (newest by default; use git apply --3way when the file has moved on)' },
    drop: { run: guDrop, summary: 'remove a saved patch (or --all of them)' },
    revert: { run: guRevert, summary: 'revert a commit with git revert --no-edit' },
  },
  aliases: { list: 'ls' },
  examples: [
    ['g u src/a.ts', 'discard its unstaged changes, saved as a patch'],
    ['g u ls', 'list saved discard patches'],
    ['g u pop', 'restore the newest saved patch'],
    ['g u --staged src/a.ts', 'unstage it'],
    ['g u --commit', 'undo the last commit, changes staged'],
    ['g u revert abc1234', 'revert a commit cleanly'],
  ],
}
