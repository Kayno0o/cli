import type { HeldSignals, Ran } from '@kaynooo/cli-kit'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { fail, holdSignals, linkedWorktreeEntries, linkWorktreeEntries, role, runCommand, writeErr } from '@kaynooo/cli-kit'

export interface Checkout {
  root: string
  prefix: string
}

async function git(args: string[], cwd: string): Promise<Ran> {
  return runCommand(['git', ...args], { cwd })
}

export async function gitCheckout(cwd: string): Promise<Checkout> {
  const ran = await git(['rev-parse', '--show-toplevel', '--show-prefix'], cwd)

  if (ran.code !== 0)
    fail('not inside a git repository')

  const [root = '', prefix = ''] = ran.stdout.trim().split('\n')

  return { root, prefix }
}

export async function resolveGitRef(root: string, ref: string): Promise<string> {
  const ran = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], root)

  if (ran.code !== 0)
    fail(`no commit ${ref} in this repository`)

  return ran.stdout.trim()
}

function makeWritable(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })

  if (stat?.isDirectory() !== true)
    return

  chmodSync(path, stat.mode | 0o700)

  for (const entry of readdirSync(path))
    makeWritable(join(path, entry))
}

function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  }
  catch {
    try {
      makeWritable(path)
      rmSync(path, { recursive: true, force: true })
    }
    catch (error) {
      writeErr(`${role('warn', process.stderr)('bench:')} could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export interface TempWorktree {
  dir: string
  runDir: string
  cleanup: () => Promise<void>
}

export async function createWorktree(root: string, prefix: string, sha: string, ref: string, link: boolean): Promise<TempWorktree> {
  const parent = mkdtempSync(join(tmpdir(), 'bench-'))
  const dir = join(parent, basename(root))
  const added = await git(['worktree', 'add', '--detach', dir, sha], root)

  if (added.code !== 0) {
    removeTree(parent)
    fail(`git worktree add failed:\n${added.text.trim()}`)
  }

  let links: string[] = []

  const cleanup = async () => {
    for (const target of links) {
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true)
        unlinkSync(target)
    }

    await git(['worktree', 'remove', '--force', dir], root)
    removeTree(parent)
    await git(['worktree', 'prune'], root)
  }

  try {
    links = link ? linkWorktreeEntries(root, dir, await linkedWorktreeEntries(root)) : []

    const runDir = join(dir, prefix)

    if (!existsSync(runDir)) {
      await cleanup()
      fail(`${prefix} does not exist at ${ref}`)
    }

    return { dir, runDir, cleanup }
  }
  catch (error) {
    await cleanup()

    throw error
  }
}

export async function withWorktrees<T>(
  specs: { root: string, prefix: string, sha: string, ref: string, link: boolean }[],
  body: (runDirs: string[], signals: HeldSignals) => Promise<T>,
): Promise<T> {
  const signals = holdSignals()
  const created: TempWorktree[] = []

  try {
    for (const spec of specs)
      created.push(await createWorktree(spec.root, spec.prefix, spec.sha, spec.ref, spec.link))

    return await body(created.map(wt => wt.runDir), signals)
  }
  finally {
    for (const wt of created.reverse())
      await wt.cleanup()

    signals.release()
  }
}
