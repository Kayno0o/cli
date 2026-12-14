# cli

CLIs for Claude Code sessions and for people at a terminal, each published on its own from `packages/` to npmjs as `@kaynooo/cli-<name>`.

## Install

With a coding agent, paste this into it:

```text
Install the @kaynooo/cli command-line tools for me by following https://raw.githubusercontent.com/Kayno0o/cli/main/llms.txt. Choose the packages from how I work on this machine, and show me the list before installing anything.
```

By hand:

```sh
bun add -g @kaynooo/cli-hub
cli manage
```

`cli manage` opens an interactive checklist of packages (with what each needs on the machine, and the Claude Code hooks plugin among them); off a terminal, name them with `cli add git check hooks` (or `cli add all`). A package whose required tool is missing (`docker` for `dc`, `mkcert` for `wt`) is left out unless `--force`, and `hooks` brings `guard` along. `cli doctor` checks what is installed, `cli doctor --fix` repairs it, and `cli update` updates installed packages, `dl` bins and completions in one run.

One package alone is `bun add -g @kaynooo/cli-<name>`.

`~/.bun/bin` must be on the PATH Claude Code starts with, or the hooks find no `guard`: Claude Code then reports a hook error on each call and lets it through.

## Shell completions & optional git aliases

Every bin completes its commands, options and values in fish, bash and zsh. `cli` writes the scripts for all the installed bins at once.

fish, one file per bin in `~/.cache/fish/kaynooo-cli`:

```fish
cli completions fish --install
set -p fish_complete_path ~/.cache/fish/kaynooo-cli   # in ~/.config/fish/config.fish
```

bash, in `~/.bashrc`:

```sh
source <(cli completions bash)
```

zsh, anywhere in `~/.zshrc`:

```sh
source <(cli completions zsh)
```

`cli doctor` reports a bin installed since without its fish completion, and `cli doctor --fix` writes it, or adds the `source` line to a bash or zsh rc file that lacks it.

If you want the classic short git aliases (`gst`, `gc`, `gb`, `gp`, `gf`, `gm`, `gcl`, `gd`, `gu`, `base`) alongside the unified `g` binary:

```sh
# fish
g aliases fish | source
# bash / zsh
eval "$(g aliases bash)"
```

## Configuration

Every config file, the [theme](docs/config.md#theme) every bin draws with and every environment variable are in [docs/config.md](docs/config.md). `cli config` shows which files this host has and the theme in force.

## Packages

### Git & Forge

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-git`](packages/git) | `g` | unified git CLI: `st` (status/log with `-S`/`-G` pickaxe search), `c` (path-scoped commit with message checks), `b` (branch picker), `d` (diff/commit), `f` (fetch + ff), `p` (push when ahead), `m` (merge, `--rebase` and `--pick` cherry-pick with conflict UI), `cl` (clone), `u` (undo saving patches), `base` / `proof` / `bisect` (temporary worktree runs) and `aliases` (optional short shell aliases) |
| [`@kaynooo/cli-wt`](packages/wt) | `wt` | git worktrees of a compose project (or plain repo), each with its own stack, data and `<task>.<host>` subdomains beside main |
| [`@kaynooo/cli-workspace`](packages/workspace) | `ws` | multi-repo workspace manager: `repos` status, `pull`, `push`, `exec`, disk `sweep` and multi-ecosystem `audit` |
| [`@kaynooo/cli-forge`](packages/ft) | `ft` | unified Forgejo, GitHub and GitLab CLI over direct HTTP — CI runs, logs, PRs/MRs, issues, milestones, claims and unified `release` (including conventional-commit `release notes` and `release undo`) |

### Code & Files

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-code`](packages/code) | `src` | source read by spans, definitions, references, outlines, line-span `blame`, LOC `stats`/`loc`, dependency graphs & dead code (JS/TS, PHP, Python), coupling, TODOs and churn hotspots |
| [`@kaynooo/cli-api`](packages/api) | `api` | the exported TypeScript API of two versions of a package (git refs or published versions) compared, each change classified breaking or not by the compiler, with the release level it calls for |
| [`@kaynooo/cli-edit`](packages/edit) | `sub` | text replaced in files, written only when every replacement matches as often as expected |
| [`@kaynooo/cli-jx`](packages/jx) | `jx` | query (`get`), inspect (`shape`), semantically `diff`, surgically patch (`set`/`del`) and aggregate (`group`/`stats`) JSON, YAML, TOML, JSONL and CSV |
| [`@kaynooo/cli-view`](packages/view) | `view` | markdown files, source files, plain text files or git diffs shown in the colours of the other CLIs, wrapped and paged when long |
| [`@kaynooo/cli-arc`](packages/arc) | `arc` | browse archives (`ls`/`list`, `tree`, `cat`, `grep`), pack into verified `.tar.zst`, unpack without overwriting, extract any common archive |

### Run, Check & Concurrency

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-check`](packages/check) | `check`, `j` | `check`: run a repo's typecheck, lint, fmt and test steps (`--fix`, `--flaky`, `--coverage`), inside its compose service when mounted; `j`: pick and run recipes, scripts, tasks and Symfony `bin/console` commands (`j sf`) |
| [`@kaynooo/cli-bench`](packages/bench) | `bench` | command and HTTP benchmarking (`run`, `compare --base <ref>` in temporary worktrees, `http` load testing, baseline `diff`) with statistical significance |
| [`@kaynooo/cli-out`](packages/out) | `out` | fold noisy command output saving the full log (`out logs`/`ls`/`list`, `show`, `grep`, `stats`), and extract `file:line:col` diagnostics with `out errs` |
| [`@kaynooo/cli-wait`](packages/wait) | `waitfor`, `slot` | `waitfor`: wait on a log line, idle file, listening or free port, URL, Docker service, process or command; `slot`: FIFO machine-wide execution slots and named locks (`slot ls`/`list`) |

### Infra, Runtime & Data

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-docker`](packages/docker) | `dc` | unified Docker Compose CLI — service picker/listing, `health` & error summary, redacted `logs`, masked `env`, `stats`, `shell`/`exec`, deterministic `port`/`ports`, and compose passthrough |
| [`@kaynooo/cli-db`](packages/db) | `db` | read-only SQL against Postgres, MySQL, MariaDB and SQLite with credentials never shown, `schema`/`describe`/`indexes`/`sample`/`explain`/`export`/`erd`/`slow`/`bloat`, writes only on `*_test` |
| [`@kaynooo/cli-env`](packages/env) | `ev` | `.env` files listed (`list`/`ls`), run, synced, diffed and edited with secrets masked, `ev redact` for piped output, and `ev audit --staged`/`--git` secret scanning |
| [`@kaynooo/cli-proc`](packages/proc) | `proc` | inspect, search (`ls`/`list`), tree, rank and safely clean Linux processes and listening ports (including Docker-published ports) from `/proc` |
| [`@kaynooo/cli-svc`](packages/svc) | `svc` | Linux systemd (`--user`/`--system`) & journald companion: service listing, `health` & error summary, `status`, redacted `logs`, `timers` and lifecycle control |
| [`@kaynooo/cli-probe`](packages/probe) | `probe` | HTTP, DNS, CORS, TLS, TCP and public IP diagnostics in one call |
| [`@kaynooo/cli-req`](packages/req) | `req` | secret-safe HTTP/API, SSE and WebSocket client with `.env`/env-var auth injection, `--pick`, `--shape`, `--expect`, `diff` and bounded streaming |

### Packages, Dev & Frontend

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-pkg`](packages/pkg) | `pkg` | check, add, audit, update, bump, trace (`why`), audit `licenses` and find `unused` packages safely across bun, pnpm, yarn, npm, composer, cargo and uv |
| [`@kaynooo/cli-dl`](packages/dl) | `dl` | download into a folder of its own, verify sha256/checksums, extract, install to `~/.local/bin` or run once pinned, with ledger (`ls`/`list`, `rm`, `outdated`, `update`) |
| [`@kaynooo/cli-dev`](packages/dev) | `dev` | offline developer utilities: passwords/bcrypt, JWT (decode/verify/sign), timestamps, UUID/ULID/hex IDs, encodings, URLs, file hashes, HMAC, PEM certs, CIDR, regex, cron, colors & WCAG contrast, semver, JSON/YAML/TOML conversion and `dev explain` |
| [`@kaynooo/cli-pick`](packages/pick) | `pick` | themed fuzzy selector, lines on stdin and chosen line(s) on stdout |
| [`@kaynooo/cli-page`](packages/page) | `page` | shoot HTML files or URLs at desktop/mobile widths in local Chromium, report layout/a11y/asset/perf defects one line each, diff mockups and export `pdf` |
| [`@kaynooo/cli-icons`](packages/icons) | `icons` | find icons from the project's iconify sets by name, synonym, typo or prefix |

### Suite, Safety & Shared Kit

| Package | Bin | What it does |
| --- | --- | --- |
| [`@kaynooo/cli-hub`](packages/hub) | `cli` | the hub for `@kaynooo/cli-*`: discover (`list`/`ls`, `find`), install (`add`, `remove`/`rm`, `manage`), `update`, `config`, `completions`, `stats`, `theme` and `doctor` |
| [`@kaynooo/cli-guard`](packages/guard) | `guard` | safety rules a Claude Code Bash/file call is held to (remote, git, destructive, commit, sql, env, edit, package-manager, pkg), each refusal naming the route, plus redacted `log` and `stats` |
| [`@kaynooo/cli-kit`](packages/kit) | - | shared CLI kit: arg parsing with `--help`, command dispatcher, prompts, progress, config, theme, error parsers, compose detection and shell parser |

Every bin and command is described in [docs/bins.md](docs/bins.md). [llms.txt](llms.txt) is the entry point for agents.

## Claude Code

Two ways wire the bins into Claude Code, never both on one host:

- **The `cli-hooks` plugin** in this repo, for any host: `guard hook` answers each event, refusing a Bash call that breaks a rule (with the command to run instead, the pinned package manager included), an install `pkg` refuses and a Read, Edit or Write of an env file, letting `git push` / `g p` through only when the latest prompt asked for one, and listing the installed bins at session start. A hook cannot swap the command Claude runs without approving it too, so nothing runs through `out` here.
- **The `cli` mod** in the user's dotfiles (`zshrc/dotfiles/claude/mods/cli`): the same rules through `guard check`, plus the install rewritten to the pinned manager and noisy runs through `out`.

`cli add hooks` installs the plugin from the GitHub marketplace; in a session, `/plugin marketplace add https://github.com/Kayno0o/cli.git` then `/plugin install cli-hooks@kaynooo-cli` does the same. Claude Code caches a plugin by its version, so a change under `plugin/` bumps `plugin/.claude-plugin/plugin.json` to reach the hosts.

## Development

```sh
bun install
bun run check && bun run lint && bun run test
```

`bun run test` starts the slowest files first, as `tests/timings.json` lists them; refresh it with `bun run test:timings` after adding a slow test file.

## Releasing

Each CLI releases on its own: `just release <folder> <patch|minor|major>` bumps `packages/<folder>`, tags it `<folder>-v<version>`, and the tag's workflow builds that folder (`bun run build`, a Bun bundle per bin with `packages/kit` inlined) and publishes it. Kit is published like the CLIs (`just release kit minor`) for the libs outside this repo; the CLIs here take it as `workspace:*` and inline it, so a kit change reaches one of them with its next release.

The same workflow then publishes the package to npmjs (`@kaynooo` org) with the `NPM_STAGE_TOKEN` secret, a granular staged-publish token on `@kaynooo`, through `npm stage publish` since `bun publish` finds no auth for npmjs. The version is staged, not live: approve it with `npm stage approve <stage-id>` (`npm stage list` shows the pending ones). npm ends direct publishing for bypass-2FA tokens around January 2027, and the CI has no OIDC for trusted publishing or `--provenance`, so staged publishing is the fallback.
