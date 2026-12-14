# ft

Forgejo, GitHub and GitLab from the terminal: CI runs and their failures, pull requests, releases, issue checklists and issue claims between Claude Code sessions.

```sh
bun install -g @kaynooo/cli-forge
```

ft calls the forge's HTTP API itself and finds the forge and the repository from origin. Run it from the repository, or pass `--repo owner/name` to the commands that take it. It has no login of its own and borrows a token: on Forgejo `FORGEJO_TOKEN` or `GITEA_TOKEN`, else the matching login in tea's `~/.config/tea/config.yml`; on GitHub `GITHUB_TOKEN`, `GH_TOKEN` or gh's login; on GitLab `GITLAB_TOKEN`, `GL_TOKEN` or glab's login.

## Commands

| Command | What it does |
| --- | --- |
| `ft runs` | recent runs with workflow, ref, duration and age (`-n`, `--sha`, `-w test.yml`, `--json`) |
| `ft ci [ref]` | waits for the push runs covering a commit on the default branch and prints each failed test's output; `--json` prints `{status, runs, failedJobs, url}`, `--quiet` only the announcement, the failures and the result |
| `ft watch` | waits for the runs in progress, or `--after <id>` those newer than a run; `--json` and `--quiet` as `ft ci` |
| `ft dispatch <workflow>` | starts a run of a workflow declaring `on: workflow_dispatch` on the default branch, or `--ref <branch, tag or sha>`, with `-i key=value` inputs, and prints its id and link; `--wait` follows it to its end (`--json` and `--quiet` as `ft ci`) |
| `ft logs <run>` | what the failed jobs of a run say went wrong, `-j <name or id>` picks a job, `--full` for whole logs, `--json` for the run, its jobs and the failed ones with their excerpts |
| `ft release <level>` | waits for the runs on HEAD, pushing it first when origin lacks it or has no branch yet, then `bun pm version`, one atomic push of branch and tag, and waits for the runs and the registry; `-p <folder>` releases one workspace package as `<folder>-v<version>`, `-p a,b` or `--all` several in one push and one test run; `--json` prints `{released, tag, package, version, status, runs, failedJobs, url}` (an array with several packages) |
| `ft board` | open issues: available, taken by a live session, or claimed with no live session here, each claim with its boxes left and a stale one with its latest note (`--query <regex>` on titles, `--state available\|taken\|away`, `-L`, `-m <milestone>`, `--json`) |
| `ft digest` | one screen for a session starting cold: the issues this session holds with their boxes left, claims no live session answers to, red or running CI on the default branch, unpushed commits, dirty files and TODO comments naming a closed issue (needs `todo-scan` on the PATH; empty sections left out, `--json`) |
| `ft take <n>...` / `ft drop <n>...` | claims or gives back issues for the calling Claude Code session, `--lane` as `lane-<s>-<n>` |
| `ft issue [<n>...]` | an issue's state, claim and description, its checklist boxes numbered in place, the issues this session holds when no number is given (`-c` comments, `-t` only the boxes left, `-b` only the raw description to edit, `--json`) |
| `ft new -t <title>` | creates an issue and prints its number and url; `-F <file>` (`-F -` for stdin) is the description, `-L a,b` the labels and `-m <milestone>` the milestone, refused before anything is created when the repository lacks one |
| `ft edit <n>` | replaces the title (`-t`) and/or the description (`-F <file>`, `-F -` for stdin); `--append` adds the `-F` text after the description instead, `--add-box <text>` (repeatable) an unticked box after the last one, `-m <milestone>` moves it to a milestone and `-m ''` takes it out |
| `ft tick [<n>] <box>...` | ticks boxes by number or text (a text must match exactly one box, else exit 2), without `<n>` the one open issue this session holds (exit 2 when it holds none or several, saying which it used; a first argument that is a number is always the issue), `--undo` unticks, `-m <text>` or `-F <file>` comments too; `--closed` ticks instead every `- [ ] #<n>` line of a release plan whose issue is closed |
| `ft comment [<n>] [text]` | comments on an issue, from `-F <file>` or stdin when no text is given, so a heredoc needs no escaping |
| `ft fixed [<n>] [sha]...` | comments `Fixed in <a>, <b> and <c>: <subject>` and closes; with no sha it takes the commits on origin's default branch naming `#<n>` and says which; refuses while boxes are left, as a partly done issue stays open, unless `--tick` ticks them first; without `<n>` it takes the one open issue this session holds, the message defaults to the first commit's subject and falls back to HEAD when no commit names the issue; then ticks its `- [ ] #<n>` line in every open issue listing it, and names those |
| `ft close <n>... [-m reason]` | closes issues no commit fixed (a duplicate, one dropped), posting the reason first; `ft reopen` reopens them the same way |
| `ft label <n> [+]a -b` | adds the labels named bare or with `+`, removes those named with `-`, refusing one the repository lacks, and prints the issue's labels |
| `ft plan add <plan> <n>...` / `ft plan carry <from> <to>` | adds `- [ ] #<n> <title>` lines to a release plan's checklist, or copies one plan's unticked `#<n>` lines into the next, both under `--section "Bugs:"` (created when missing) and skipping issues already listed |
| `ft milestones` | lists the milestones (`--state open\|closed\|all`, `--json`, `--issues` for each one's issues by title) with the issues open and closed in each, the progress and the due date |
| `ft milestone <title\|id>` | shows a milestone's open issues as `ft board` does (available, taken, claimed by one gone); `ft milestone new <title> [-d text] [--due YYYY-MM-DD]` creates one through the API, sending no `due_on` unless `--due` is given, never a zero date; `ft milestone close <m>` refuses while issues are open in it, naming them, unless `--force` |
| `ft remote [--fix]` | switches an origin using an ssh alias (`forgejo:owner/repo`) to `git@<host>:owner/repo.git`, which tea matches; the host comes from `--host` or `remoteHost` in `~/.config/kaynooo-cli/ft.json` (`{"remoteHost": "git.example.com"}`; the older `~/.config/ft/config.json` is read while the new file is missing), and with neither it checks nothing |

`concurrency` (a positive whole number) in the same `ft.json` sets how many forge calls run at once when `ft` reads comments (8 by default) and milestone issues (4 by default).

`ft <command> --help` lists each command's options. Waiting commands show one line per run with how long it has been waiting or running (`● running for 1m 12s`), redrawn in place on a terminal and left at its last status with the time it took (`✓ success in 3m 2s`), and a line per status change in a log or a pipe; they exit 0 when the runs pass, 1 when one fails, 2 on a timeout, a stalled queue or bad usage; the other commands exit 0 when done, 1 when Forgejo refuses or a check fails, 2 on a usage error.

## CI

`ft ci` follows every workflow a push starts. A run that was cancelled leaves the commit to the next push's runs, and so does one whose `--job` was skipped, as a workflow skipping its tests when a newer push is queued does; a tagged release commit whose tests were skipped passes, its tag's workflow testing it.

```sh
ft ci --workflow test.yml --job test   # kayjs: the test job is skipped when a newer push supersedes it
```

With an admin login, a queued run is checked against the runners: a job whose `runs-on` labels no online runner carries fails at once, and a queue no runner works on for 3 minutes fails with the reason.

## JSON output

`--json` on `ft ci`, `ft watch`, `ft logs` and `ft release` prints `{status, runs, failedJobs, url}`: `status` is the worst status among the runs (`success`, `failure`, `cancelled`, `skipped`, or the running one's) and `none` when no run was followed; a `runs` item is `{id, workflow, status, ref, sha, url}` and a `failedJobs` item `{name, run, workflow, excerpt}`.
`ft logs --json` adds `jobs`, one `{name, id, status, excerpt}` per picked job, and `ft release --json` adds `released`, `tag`, `package` (null without a name) and `version`, an array of those with several packages.
`gl` prints the same shape with its statuses renamed (`failed` is `failure`, `canceled` is `cancelled`) and its own item keys, listed in its README.

## Releases

`ft release patch|minor|major` releases from the default branch. It first pushes any commits origin lacks and waits for their runs, so failing tests stop it before a tag exists that would never publish; a push starting no run within 3 minutes lets it go on. A refused push drops the bump commit and tag. A repo with its own bump script runs it, then `ft release --tagged`, which releases the version commit already tagged at HEAD; the runs waited for first are then those of the commit below it, and the commit and tag stay yours when a push is refused. In a monorepo, `ft release patch -p ft` bumps `packages/ft` alone, refreshes `bun.lock`, and commits and tags it `ft-v<version>`, so each package releases on its own. `-p` takes several folders separated by commas, each optionally with its own level after a colon (`-p ft:minor,db` bumps ft by minor and db by the level given), and `--all` every published package of the workspace: each gets its own bump commit and tag, one atomic push sends the branch with every tag, so the tests run once for all of them, and the registry is then waited for package by package, stopping at the first one it does not serve. `--dry-run` makes the same checks, then prints the bump (`1.0.0 -> 1.1.0`), the tag, whether HEAD is pushed first, the pushes and the runs and registry it would wait for, and changes nothing. When the `api` bin is installed (`bun install -g @kaynooo/cli-api`), it also checks each package against its last `<folder>-v*` tag and prints, under the `would release` line, one `  breaking: <name> <reason>` line per breaking change, then a count of the others (`  3 added, 1 changed`), and `  warning: @kaynooo/cli-kit asks patch, its API changes suggest minor` when the level asked is below the one the changes call for; a package with no tag yet is skipped, a package the bin cannot check gets a warning line, and without the bin one hint line says so. With `--json` the result goes on stdout and the progress on stderr, and `--dry-run` is refused. Once released, an open milestone titled like the version (`1.2.0`, `v1.2.0` or the tag) has its closed issues listed and is closed; a failure there only warns.

## Issue claims

Sessions claim an issue with a `Taken by session <name>.` comment and give it back with `Released by session <name>.`. `ft board` checks each claim against the Claude Code sessions running on this machine (`~/.claude/sessions` and `~/.claude-accounts/*/sessions`, pid and start time). A lane's claim (`lane-<n>-<issue>`) is held while the session named `*-<n>` runs: `ft take 12 13 --lane` from session `kayjs-60` claims them as `lane-60-12` and `lane-60-13`, and a session can pass its own claim to one of its lanes. A claim no session here answers to may come from another machine, so `ft take` only takes it over with `--take-stale`. When two sessions take an issue at the same moment, the first claim posted stands: the other session posts `Withdrawn by session <name>.`, which cancels its claim, and fails.
