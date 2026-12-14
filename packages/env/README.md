# ev and redact

`ev` keeps secrets out of a Claude Code transcript: it lists and edits `.env` files with every secret masked, and `ev redact` masks secrets in any piped output.

```sh
bun install -g @kaynooo/cli-env
```

## ev

| Command | What it does |
| --- | --- |
| `ev list [file]` | every key of the folder's `.env*` files (or one file), secrets masked; `--json` prints `[{file, key, value, secret}]` (as for `get`, `grep` and `show`) |
| `ev get KEY [file]` | one key's masked value, from every file that sets it or from one |
| `ev grep [-i] <regex> [file...]` | the keys matching the regex (matched against the key, never the value), values masked |
| `ev show <rev>:<file>` | an env file as a git revision holds it, values masked |
| `ev run [-f <file>]... [--redact] -- <cmd>` | runs a command with `.env` (or `-f <file>`) loaded, optionally redacting stdout/stderr |
| `ev set KEY [file]` | sets a key in `.env` (or the file), the value read from stdin or `-F <file>` so it never appears in a command line, `--empty` for an empty value |
| `ev unset KEY [file]` | removes a key |
| `ev gen KEY [file]` | generates a cryptographically random secret (`hex`, `base64`, `base64url`, `uuid`, `alnum`) directly into a key without printing it |
| `ev set`/`unset`/`cp`/`mv`/`gen` on a `.json`, `.yaml` or `.toml` file | the key is a dotted path (`database.password`), and only its value changes: comments, order, indentation and quoting stay, a number or boolean keeps its type, and an edit that would change anything else is refused |
| `--quiet` (`-q`) | on set, unset, gen, cp and mv, prints nothing on success |
| `ev cp KEY --from <file> --to <file>` | copies a key's value between dotenv or structured files without printing it, `--as NEWKEY` to rename |
| `ev mv KEY --from <file> --to <file>` | moves a key between dotenv or structured files, `--force` to replace one the target has |
| `ev diff <a> <b>` | names the keys set in one file (or git revision like `HEAD:.env`) and not the other, and those set to different values with both masked, exit 1 when they differ; `--keys` compares the keys only, `--json` prints `{a, b, onlyA, onlyB, differ}` |
| `ev missing [file]` | names the keys of `.env.example` (`--against`) that the file lacks, exit 1 when some are; `--json` prints `{a, b, onlyA, onlyB}` with the reference as `a` |
| `ev template [source] [-o <target>]` | generates or updates `.env.example` from `.env`, keeping comments and non-secret config while stripping secrets and URL passwords |
| `ev sync [target] [--from <example>]` | appends missing keys from `.env.example` into `.env` without overwriting existing keys |
| `ev check [file...]` | validates `.env*` files for duplicate keys, unterminated quotes, cross-parser quoting hazards, and empty secrets |
| `ev audit [dir...]` | lists the `.env` files any account can read or git tracks, and the compose files any account can read that write a secret or URL password out, never printing a value, with the fix for each, exit 1 when it finds one; it looks down to 5 levels, skipping `node_modules`, `vendor`, `.git` and `.example`, `.sample`, `.template` and `.dist` files, and names a folder it cannot read on stderr |
| `ev audit --fix [dir...]` | moves each secret a listed compose file writes out into the `.env` beside it as `${KEY}` (a key the `.env` sets to another value stays put), puts it back when `docker compose config` resolves differently, and shuts other accounts out of both files and of every listed `.env`; exit 1 when something is left |
| `ev audit --staged [dir]` | scans added lines in `git diff --cached` for leaked secrets (tokens, private keys, URL passwords, and non-placeholder sensitive env assignments), reporting `file:line: kind` with values masked; `--json` prints `{findings}`, exit 1 on findings, 2 on usage or git error |
| `ev audit --git [range] [dir]` | scans added lines in git commit history (`HEAD~20..HEAD` by default, or all commits when fewer than 20 exist; accepts a range like `main..HEAD` or a single commit), reporting `commit file:line: kind` with values masked; `--json` prints `{range, findings}`, exit 1 on findings, 2 on usage or git error |

A value is masked when its key is named like a secret (`TOKEN`, `SECRET`, `PASSWORD`, `PASS`, `PWD`, `KEY`, `PRIVATE`, `DSN`, `AUTH`, `SALT`, `COOKIE`, `CREDENTIALS`, the definition `isSecretName` of `@kaynooo/cli-kit` that `db` shares), when it equals a secret value of the folder's `.env*` files whatever its own key, when it is a private key (PEM or PGP, also escaped on one line), or in the password part of any URL (`postgres://user:***@host/db`) and any known token format (GitHub, GitLab, Slack, AWS, npm, Stripe, Google, SendGrid, `sk-`, JWTs, `Authorization` credentials, and a `name=value` or `"name": "value"` pair whose name `isSecretName` calls secret, `PGPASSWORD` or `clientSecret` alike, unless it names a setting such as `TOKEN_TTL` or `PASSWORD_FILE`). A variable printed at the start of a line, as `printenv` does, is masked to the end of the line. A URL is also masked where it carries a token, whatever its key is named: the last segment of a Discord, Slack, Uptime Kuma push or healthchecks.io ping URL, any path segment of 20 or more characters of `A-Za-z0-9_-` mixing lowercase, uppercase and digits, any path segment of 32 or more letters and digits of any case (hex, base32, dashless UUIDs), and the value of a query parameter named `token`, `key`, `apikey`, `secret`, `password`, `sig`, `signature`, `auth` or ending in `_token` or `_secret`; the host and the rest of the URL stay readable. A masked value keeps a few leading characters and its length (`ghp***(40)`) so two values can be told apart. There is no flag that prints a secret unmasked.

Files are parsed and written back preserving comments, order, `export KEY=` prefixes, quoting and multiline values; only the lines a command touches change.

`list`, `get`, `grep`, `show`, `diff` and `missing` also read a JSON (comments allowed), JSON5, YAML or TOML file named on the command line, its keys as dotted paths: `ev get database.password config.yaml`, `servers.0.host` for an array item. Writes stay on dotenv files: `set`, `unset`, `cp` and `mv` refuse those formats with exit 2. A file named with a `.ini` or `.xml` extension, or holding lines but no `KEY=value` one, is refused with exit 2 rather than read as empty; `ev redact < file` masks the secrets of those.

## ev redact

```sh
some-command 2>&1 | ev redact
git diff --cached | ev redact --check
```

`ev redact` copies stdin to stdout line by line, masking:

- known token formats: `ghp_`, `github_pat_`, `glpat-`, `sk-`, `xox?-`, JWTs and the body of PEM private key blocks
- the password and the tokens of any URL (webhook and push URLs, private calendar addresses, opaque path segments, token query parameters)
- the values of secret-looking keys in the `.env*` files of the current folder and the folders below it (whole words only, from 4 characters, also in their percent-encoded and JSON-escaped forms), `--no-env` skips them

`ev redact --check` prints nothing of the input: it lists `<file>:<line>: <kind>` for each secret found and exits 1. On a diff it reads the added lines only and names the new file's line numbers.

## The parser and the guard

`import { parseDotenv, entries } from '@kaynooo/cli-env/dotenv'` gives the dotenv parser ev reads with: quotes, `export` prefixes, comments and multiline values. `src/guard.ts` holds the env file rules the `guard` bin of `@kaynooo/cli-guard` runs, exported to it as `./guard` within the workspace only.
