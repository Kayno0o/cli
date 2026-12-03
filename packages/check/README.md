# check

`check` runs a repo's validation and `check --fix` its fixers, both showing only what failed, so a Claude Code session spends no tokens on passing output.

```sh
bun install -g @kaynooo/cli-check
check            # run every step found
check --list     # print the steps and the commands that run them
check --only lint,test
check --timeout 5m   # end a step still running after 5 minutes, exit 2
check --no-slot  # run the steps at once; by default each queues behind the machine-wide slots of `slot` (@kaynooo/cli-wait) when it is installed
check --in app   # run every step in this compose service, whatever is detected
check --failed   # run again only the steps that failed in this folder's last run
check --flaky 5  # run each step 5 times to detect flaky steps and report min/median/max durations
check --coverage # run tests with coverage and list only files below 80% (or pass a threshold, e.g. --coverage 90)
check --quiet    # print only the failing steps, nothing when all pass
check --fix      # run the fixers and formatters instead
check --host     # run on the host even when a compose service mounts the folder
check --json     # [{name, command, in?, ok, ms, log, failed?}] once every step ran
```

## Steps

`check`, `typecheck`, `lint`, `fmt` and `test`, run in that order, from the first source that has each one (`fmt` runs a `fmt:check` or `format:check` script, or a `fmt-check` or `format-check` recipe or target), but for a Justfile or Makefile `check`, which wins over a script of that name: a task runner's check is the repo's whole validation and usually wraps the script, as `check: bun run check -p tsconfig.json` does.

| Source | Command |
| --- | --- |
| `package.json` scripts | `bun run <script>` |
| `composer.json` scripts | `composer run <script>` |
| `Justfile` recipes that need no argument (read from `just --dump --dump-format json`, private ones left out) | `just <recipe>` |
| `GNUmakefile`, `makefile` or `Makefile` targets, in the order make reads them | `make <target>` |
| `phpstan.neon`, `phpstan.neon.dist` or `phpstan.dist.neon`, when no source above has a `typecheck` | `vendor/bin/phpstan analyse --no-progress --memory-limit=1G` |
| `.php-cs-fixer.php` or `.php-cs-fixer.dist.php`, when no source above has a `lint` | `vendor/bin/php-cs-fixer fix --dry-run -v` (the fixers each file needs are named) |
| `phpunit.xml`, `phpunit.xml.dist` or `phpunit.dist.xml`, when no source above has a `test` | `vendor/bin/phpunit` |

Scripts always go through `bun run`, so a `check` script of `$npm_execpath check` runs Bun's type checker, and a script that calls this bin by name is skipped.

A folder with no step of its own but subfolders that have some (a root with `api/` and `client/`) runs each subfolder's steps, in alphabetical order, each line naming it: `api/lint`, `client/test`. `--only lint` picks `lint` in every one, and each step runs in its own subfolder. Only the folder's direct children are looked at, without hidden ones, `node_modules`, `vendor`, `dist`, `build`, `var`, `tmp` and `coverage`, plus the names in the `ignore` array of `~/.config/kaynooo-cli/config.json`.

## In the compose service

In a repo that runs its tools in a container, `check` and `check --fix` run a step inside the docker compose service that bind-mounts its folder, instead of on the host. The project is the nearest `compose.yaml`, `compose.yml`, `docker-compose.yaml` or `docker-compose.yml` from the step's folder up to the repository root (the folder holding `.git`), with its `compose.override.*` merged in. A service qualifies when one of its bind mounts (`.:/app`, `./api:/var/www/html`, the long `type: bind` syntax, `${VAR:-default}` interpolated with the environment and the project's `.env`) holds the folder, a mount of a parent folder included; named volumes are ignored. The step runs `docker compose exec -T -w <path of the folder in the container> <service> sh -c '<command>'` from the project's folder, with `NO_COLOR=1 FORCE_COLOR=0` set, and the container path is the mount's target plus the folder's path under its source.

- The stack is only read: `docker compose ps --services --status running` is asked once per project, and a service that is down is never started. The step fails, naming the service and where its project lives, and the other steps go on; start the stack yourself, or pass `--host`.
- `make`, `just`, `task` and `mise` run on the host, mount or not: their recipes start the stack and exec into it themselves (`make up`, `make patch`), so only `--in <service>` sends one into a container.
- Several services mounting the folder (php and a worker): the one whose name, image or build names the step's tool wins (`bun` and `node` look for `bun` or `node`, `composer`, `php`, `phpunit`, `phpstan` and `vendor/bin/*` for `php`). When none or several stand out the call fails listing them and asks for `--in <service>`.
- `--in <service>` runs in that service, failing when it does not exist or does not mount the folder. `--host` runs on the host. Both together are a usage error.
- `check --list` has a column saying where each step runs, `host` or the service; `--json` adds `in` with the service name to a step that runs in one (`--list --json` as well).
- `COMPOSE_FILE` (in the environment or the project's `.env`) replaces the search for `compose.yaml`: the files it names, separated by `:` (`COMPOSE_PATH_SEPARATOR` if set) and read relative to the project folder, are merged in order. A file it names that does not exist fails the call, as `docker compose` would.
- No `docker` on the PATH (a devcontainer, CI): there is no container to reach, so the step runs on the host and stderr says `host, docker not found` once per project; `--in <service>` fails instead.
- A compose file that does not parse fails the call naming the file and the parse error, and points at `--host`; it never falls back to the host silently, even without docker.
- The slot queue (the default when `slot` is installed; `--slot` warns on stderr and runs unqueued without it, while `--lock` refuses) holds the whole docker command. `--timeout` ends the `docker compose exec` client, which does not always end what it started inside the container.
- `check --changed` (`-c`) narrows `lint` to the changed source files (staged, unstaged and untracked, against HEAD) when its script is a bare `keslint`, `eslint` or `oxlint`, and `test` to the changed test files and the tests next to changed sources (same folder, `tests/`, `../tests/`) when its script is a bare `bun test`. Every other step runs in full and its line says so, a test step finding no test for the diff included. The typecheck is never narrowed.
- `check --fix` runs the project's scripts and `php-cs-fixer` in the service, and keeps its own formatters (`justfile`, `go`, `rust`, `python`, `makefile`) on the host. The recursion guard variable is passed into the container.

## Output

A passing step is one line: `ok    lint  1.0s  <log path>`. A failing step prints `FAIL`, its command and log path, then only what failed, recognised from the output: `bun test` (failed tests with their own output), `bun check`, tsc, tsgo and vue-tsc (plain and pretty), eslint and keslint (stylish), Vitest, Playwright, PHP CS Fixer (its dry-run listing without the diffs), PHPStan, PHPUnit, ParaTest (a crashed worker included) and Pest. Any other format shows the last 30 lines, and an excerpt is capped at 100 lines. Each step's full output is saved to `<run folder>/<step>.log`, for grep: one folder per run under `$XDG_RUNTIME_DIR/kaynooo-cli/check` (`~/.cache/kaynooo-cli/check` without it), only the user can enter it, files are mode 0600, and runs older than three days are removed. `--only` naming no step fails instead of passing silently.

SIGINT, SIGTERM and SIGHUP go to the running step's whole process group and `check` stops there. `--timeout` (`-t`, `30s`, `5m`) ends a step and everything it started.

Exit code 0 when every step passed, 1 when one failed, 2 on bad usage, when no step is found or when a step timed out.

`--json` prints `[{name, command, in?, ok, ms, log, failed?}]` once every step ran, `in` naming the compose service the step ran in; `--list --json` prints `[{name, command, source, in?}]`, `--fix --json` `{fixers: [{name, command, in?, ok, ms, log, failed?} or {name, command, skipped}], changed}` (`changed` being null outside a git repository), `--flaky <n> --json` `{runs, ok, steps}`, and `--coverage [threshold] --json` `{threshold, ok, steps}`.

`--failed` reads the last finished run's folder of logs, where each run leaves a `results.json` of its steps' names and results, and runs the steps that failed there again. When that run had none, or there was no run, it says so and exits 2. The re-run leaves its own `results.json`.

`--flaky <n>` runs each selected step `<n>` times (`>= 2`), classifies it as `stable`, `FLAKY`, or `failing`, and reports pass counts plus min, median, and max durations. Exits 1 if any run failed, 0 if all runs passed.

`--coverage [threshold]` runs the `test` step with coverage (appending `--coverage` for `bun test`, `vitest`, or `jest`, or `--cov` for `pytest` when not already set), parses bun test, Vitest/V8/Istanbul, and pytest-cov coverage tables, and prints only files below the threshold (default `80%`) or the overall summary when all pass. Exits 1 if tests fail or overall or any file is below threshold.

## check --fix

`--only` then names fixers, and `--changed`, `--failed`, `--flaky`, `--coverage`, `--slot`, `--no-slot` and `--parallel` are refused.

```sh
check --fix              # run every fixer that applies to this folder
check --fix --list       # print them and their commands
check --fix --only lint:fix,justfile
check --fix --in app     # run the scripts in this compose service; --host forces the host
check --fix --json       # {fixers, changed}, a skipped fixer as {name, command, skipped}
```

The project's own `fix` script, recipe or target when it has one, else its lint fixer (`lint:fix`, `lint-fix`, `fix:lint`, `eslint:fix`...) and formatter (`fmt`, `format`, `format:fix`, `prettier`, `biome`...), found in the same sources as `check`'s steps; a `package.json` with none of those names takes the scripts running `prettier --write`, `biome check --write` or `eslint --fix`. Then the formatters the folder's files call for:

| Fixer | When | Runs |
| --- | --- | --- |
| `php-cs-fixer` | `.php-cs-fixer.php` or `.php-cs-fixer.dist.php`, and no fixer script in `composer.json` | `vendor/bin/php-cs-fixer fix` |
| `makefile` | a Makefile | declares every command target `.PHONY` in one sorted line (a continued `.PHONY` line replaced whole, targets that are files or depend on files left out), collapses blank lines, writes only when the content changes |
| `justfile` | a Justfile | `just --justfile <file> --fmt` |
| `go` | `go.mod` | `go fmt ./... && go mod tidy` |
| `rust` | `Cargo.toml` | `cargo fmt` |
| `python` | `ruff.toml`, `.ruff.toml` or a `[tool.ruff]` section | `ruff check --fix . && ruff format .` |

It looks at the folder itself only, so each package of a monorepo gets its own run. A fixer whose binary is missing is skipped with a `skip` line. Lines and logs read like `check`'s, then the files the run changed are listed, leaving out those already dirty before it, when the folder is in a git repository. A script calling `check` is skipped, and one reaching `check --fix` again some other way fails instead of recursing.

Exit code 0 when every fixer ran, 1 when one failed, 2 on bad usage or when nothing applies.

## j

`j` picks a recipe, script, task or Symfony `bin/console` command of the repo and runs it.

```sh
j                  # pick one; the ones run last come first, per folder
j test             # run it without the picker
j sf               # pick or run a Symfony bin/console command (or `j sf:cache:clear`)
j api/test --watch # a child folder's, the words after the name are its arguments
j just:check       # the one of a runner, when several share the name
j -                # the last one again, with the same arguments
j --json           # list what can run: [{id, key, runner, dir, name, doc, parameters}]
```

It reads a `justfile`, a `Makefile` (a `## doc` comment above a target or after it documents it), the scripts of a `package.json` (run through the package manager its `packageManager` field or lockfile names), `composer.json` scripts, `deno.json` tasks, a `Taskfile`, mise tasks, a `pyproject.toml` (poe tasks and `[project.scripts]`) and Symfony `bin/console` (`j sf [command]` / `j sf:<command>`). The folder's own manifests are looked up the parents as far as the repository root; child folders and workspace packages only count the files they hold, their entries being named `api/test` and run with `env -C api`.

A name several entries share opens the picker on those alone, unless it comes qualified by its runner (`just:check`, `bun:api/test`). A required parameter of a recipe not given after the name is asked for. Without a terminal, `j` lists what can run instead.

A script runs in the compose service that bind-mounts its folder, as a `check` step does (see above); a Justfile, Makefile, Taskfile or mise task runs on the host, its recipes being the ones that start the stack and exec into it. `--in <service>` and `--host` override either.

Hidden flags for the shell and the tmux integration: `--list` prints the rows term shows as JSON (`label`, `hint`, `typed`, `preview`, `editsTyped`), `--names` the names with a description for the completions (`name<TAB>description`, a qualified form on its own line for a name several runners share), `--show <kind> <dir> <name>` the preview of one, `--record <id> [args...]` notes a run, and `--emit [name] [args...]` prints what tmux_pick reads: `run`, the words typed back, the id to record, then one line per word of the command, `=fixed`, `+given` or `?name` for a parameter to ask.
