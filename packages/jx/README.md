# @kaynooo/cli-jx

`jx` queries, inspects the shape of, semantically diffs, surgically patches and aggregates structured data across JSON, JSONC, YAML, TOML, JSONL/NDJSON and CSV.

```sh
bun add -g @kaynooo/cli-jx
```

| Command | What it does |
| --- | --- |
| `jx get <path> [file]` | query values with dot/bracket paths (`.a.b`, `a.b[0].c`), wildcards (`items[*].name`), slices (`items[0:3]`) and filters (`items[?status==error].msg`); also the default command (`jx .version package.json`) |
| `jx shape [file]` | compact structural schema showing keys, inferred types, optionality, array lengths, distinct counts and short sample values (secret-named keys masked by default, `--no-mask` to show them) |
| `jx diff <fileA> <fileB>` | semantic diff between two files (even across formats like JSON vs YAML), ignoring key order and whitespace; repeatable `--ignore <path>`; exits 0 when equal, 1 when different |
| `jx set <file> <path>=<value>...` | atomically set one or more paths in a JSON, YAML or TOML file; parses JSON literals (`true`, `42`, `["a"]`) unless `--string`, with `--dry-run` and `--diff` preview modes |
| `jx del <file> <path>...` | atomically delete one or more paths from a JSON, YAML or TOML file, with `--dry-run` and `--diff` preview modes |
| `jx group <field> [file]` | count and rank occurrences by field across JSON arrays, JSONL streams or CSV files, with percentages, horizontal bars, `--top <n>` and `--where <expr>` |
| `jx stats <field> [file]` | numeric statistics (`count`, `min`, `p50`, `p95`, `p99`, `max`, `mean`, `sum`) and distribution sparkline for JSON arrays, JSONL streams or CSV files, with `--where <expr>` |

`--json` prints the structured result of every command. Formats are auto-detected from file extensions (`.json`, `.jsonc`, `.yaml`, `.yml`, `.toml`, `.jsonl`, `.ndjson`, `.csv`) or overridden with `--format <fmt>`. Stdin defaults to JSON/JSONC and falls back to JSONL when multi-line JSON records are piped.

Fish completes it through the bin itself: `jx __complete`, installed for every bin by `cli completions fish --install`.

## Path and filter syntax

- Root: `.` or `$`
- Object keys: `.a.b`, `a.b`, `a["key.with.dots"]`, `a['key with spaces']`
- Array indices and slices: `items[0]`, `items[-1]`, `items[0:5]`, `items[]` (append in `jx set`)
- Wildcards: `items[*].name`, `*.enabled`
- Filters and `--where`: `status==error`, `code>=500 && env==prod`, `name~=^api-`, `level==error || level==warn`, `!archived`

## Notes

- `jx set` and `jx del` write atomically via a temporary file in the target directory followed by `rename`, so the original file is never truncated on failure. The file keeps its mode, and a symlink is written through.
- They patch in place: comments, trailing commas and indentation survive in JSON and JSONC, and comments, anchors, block scalars and line endings in YAML. A TOML file is rewritten, so one with comments is refused. A `set` that changes nothing leaves the file untouched.
- Integers above 2^53 are read as bigints in JSON, JSONL and YAML (TOML refuses them), and TOML dates stay dates.
- `jx shape` masks sample values of secret-named keys (tokens, passwords, keys, credentials, DSNs) and inline secret patterns by default; pass `--no-mask` to inspect them unmasked.
- Exit codes: 0 success / equal, 1 input read/parse error, path not found, no numeric values or diff found, 2 a usage error.
