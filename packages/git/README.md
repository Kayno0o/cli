# g (`@kaynooo/cli-git`)

Unified git CLI for coding agents and terminal workflows: one `g` hub covering status, path-scoped commits with message validation, branch picking, diffs, fetch/pull, push, merge/rebase, cloning, patch-saving undo, temporary worktree runs (`base`, `proof`, `bisect`) and optional short shell aliases.

```sh
bun install -g @kaynooo/cli-git
g                                                    # status (same as `g st`)
g st -n 5                                            # status + last 5 commits
g c 'fix(api): retry fetch' -- src/api.ts            # commit exact paths with message check
g b                                                  # pick or switch branch
g d src/api.ts                                       # diff stats or file patch
g f                                                  # fetch with prune + fast-forward
g p                                                  # push when ahead of upstream
g m feature                                          # merge, --rebase or --pick with conflict UI
g cl kaynooo/cli                                     # clone over ssh first
g u src/api.ts                                       # discard, saving a patch (`g u pop` or `git apply --3way`)
g base -- bun test tests/api.test.ts                 # run at HEAD in a temporary worktree
g proof -- bun test tests/new.test.ts                # prove a test fails before and passes now
g bisect --good v1.0.0 -- bun test                   # non-destructive binary search
```

## Optional short shell aliases

If you prefer the classic short commands (`gst`, `gc`, `gb`, `gp`, `gf`, `gm`, `gcl`, `gd`, `gu`, `base`) in interactive shells:

```sh
# fish
g aliases fish | source

# bash / zsh
eval "$(g aliases bash)"
```

## Commands

| Command | Aliases | What it does |
| --- | --- | --- |
| `g st [dir]` | `status` (default bare `g`) | branch, upstream, changed files, HEAD, staged/unstaged/untracked/conflicted paths and filtered commit log (`-n`, `--author`, `--path`, `--since`, `--range`, `-S`/`--pickaxe`, `-G`/`--pickaxe-regex`, `--watch`, `--json`) |
| `g c <title> -- <path>...` | `commit` | stages and commits only the paths given after checking Conventional Commit rules (`-m`, `--ticket`, `--staged`, `--amend`, `-q`, `--json`) |
| `g b [branch]` | `branch` | interactive branch picker, switch (`g b -`), create (`-c`), delete (`-d`/`-D`) or rename (`-m`) |
| `g d [path]...` | `diff` | tracked file stats or patches (`--staged`, `--ref`, `--commit`, `-p`, `--stat`, `--json`) |
| `g f [-b <branch>] [dir]...` | `fetch`, `pull` | `git fetch --prune` and fast-forward onto upstream (`--no-pull`, `--json`) |
| `g p [-b <branch>] [dir]...` | `push` | push ahead branches (or with `-u` when no upstream yet), passing flags after `--` (`--dry-run`, `--json`) |
| `g m [branch]` | `merge` | merge (`--no-edit`), `--squash`, `--rebase` or `--pick` (`-p`, cherry-pick), with conflict regions, `--dry-run`, `--continue` and `--abort` |
| `g cl <repo> [dir]` | `clone` | clone a URL, `owner/name`, `gh:`/`gl:`/`fj:` shorthand or scp-with-port address (`--depth`, `-b`, `--json`) |
| `g u <path>...` | `undo` | discard unstaged changes after saving a patch in `.git/gu/` (restore with `g u pop`, or `git apply --3way <patch>` when the file has moved on — stages the change and leaves conflict markers on overlap, keeping the patch), unstage (`--staged`), undo last commit (`--commit`), `ls`/`list`, `show`, `pop`, `drop`, `revert` |
| `g base -- <cmd>...` | - | run a command at HEAD or `--ref` in a temporary worktree linking `node_modules`/env files (`--keep`, `--no-link`) |
| `g proof -- <cmd>...` | - | prove a test fails before a change (HEAD or merge-base) and passes now (`--ref`, `--runs`, `--keep`, `--keep-new`, `--timeout`, `--json`) |
| `g bisect -- <cmd>...` | - | non-destructive binary search for the first commit where a command fails (`--good`, `--bad`, `--keep`, `--timeout`, `--json`) |
| `g aliases [fish\|bash\|zsh]` | - | print optional shell aliases for `gst`, `gc`, `gb`, `gp`, `gf`, `gm`, `gcl`, `gd`, `gu`, `base` |

For multi-repo operations across a workspace, use `ws` (`@kaynooo/cli-workspace`: `ws repos`, `ws pull`, `ws push`).
