#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { aliases } from './aliases'
import { base } from './base/base'
import { bisect } from './base/bisect'
import { proof } from './base/proof'
import { gb } from './branch'
import { gc } from './gc'
import { gcl } from './gcl'
import { gd } from './gd'
import { gf } from './gf'
import { gm } from './gm'
import { gp } from './gp'
import { gst } from './gst'
import { gu } from './gu'

export async function runGit(): Promise<number> {
  return runCli({
    name: 'g',
    about: 'unified git CLI: status, commit, branch, diff, fetch, push, merge/rebase, clone, undo, worktree base/proof/bisect and shell aliases',
    replaces: 'git status, add, commit, switch, diff, fetch, pull, push, merge, rebase, clone, restore, stash and bisect',
    examples: [
      ['g', 'status of the repository (same as g st)'],
      ['g c "fix(api): retry fetch" -- src/api.ts', 'commit exact paths with message check'],
      ['g b', 'pick or switch branches'],
      ['g d src/api.ts', 'show diff stats or file patch'],
      ['g f', 'fetch with prune and fast-forward'],
      ['g p', 'push when ahead of upstream'],
      ['g base -- bun test', 'run a command at HEAD in a temporary worktree'],
      ['g proof -- bun test tests/new.test.ts', 'prove a test fails before and passes now'],
    ],
    defaultCommand: 'st',
    runBare: true,
    commands: {
      st: { run: gst, summary: 'repository state, changed paths and filtered commit log', group: 'Inspect' },
      d: { run: gd, summary: 'changed files with line counts, patches and single-commit inspection', group: 'Inspect' },
      c: { run: gc, summary: 'commit exact paths (or --staged / --amend) with message validation', group: 'Write' },
      u: { run: gu, summary: 'undo changes saving patches (ls/list, show, pop, drop, --staged, --commit, revert)', group: 'Write' },
      b: { run: gb, summary: 'pick, switch, create (-c), delete (-d/-D) or rename (-m) a branch', group: 'Branch and sync' },
      f: { run: gf, summary: 'fetch with prune and fast-forward onto upstream', group: 'Branch and sync' },
      p: { run: gp, summary: 'push current (or -b) branch when ahead of upstream', group: 'Branch and sync' },
      m: { run: gm, summary: 'merge or --rebase a branch with conflict reporting (--dry-run, --continue, --abort)', group: 'Branch and sync' },
      cl: { run: gcl, summary: 'clone a repository into the current folder (ssh first, shorthand support)', group: 'Branch and sync' },
      base: { run: base, summary: 'run a command at HEAD or --ref in a temporary linked worktree', group: 'Worktree and verify' },
      proof: { run: proof, summary: 'prove a test fails before a change and passes now', group: 'Worktree and verify' },
      bisect: { run: bisect, summary: 'non-destructive binary search for the first commit where a command fails', group: 'Worktree and verify' },
      aliases: { run: async args => Promise.resolve(aliases(args)), summary: 'print optional shell aliases (gst, gc, gb, gp, gf, gm, gcl, gd, gu, base) for fish/bash/zsh', group: 'Shell' },
    },
    aliases: {
      status: 'st',
      diff: 'd',
      commit: 'c',
      undo: 'u',
      branch: 'b',
      fetch: 'f',
      pull: 'f',
      push: 'p',
      merge: 'm',
      clone: 'cl',
    },
  })
}

if (import.meta.main)
  process.exitCode = await runGit()
