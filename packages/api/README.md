# @kaynooo/cli-api

`api` compares the exported TypeScript API of two versions of a package and tells which changes break code written against the older one.

```sh
bun add -g @kaynooo/cli-api
```

| Command | What it does |
| --- | --- |
| `api diff <folder>` | a package folder at two git refs: `--from` defaults to its last `<folder>-v*` tag (else the last tag), `--to` to the working tree |
| `api diff <name>` | a published package at two versions: `--from` defaults to the version installed for the current folder, `--to` to `latest` |

- `--used` keeps only the entry points and exports the current folder imports from the package, read from its `.ts`, `.js`, `.vue`, `.svelte` and `.astro` files.
- `--json` prints `{name, from, to, level, breaking, changes}`, each change `{entry, name, kind, breaking, before, after, reasons}`.
- Exit codes: 0 no breaking change, 1 breaking changes found, 2 a comparison that could not run or a usage error.

`ft release --dry-run` and `pkg bump` / `pkg add` run it when it is installed and skip it otherwise.

## How a change is judged

Every check is a small file the TypeScript compiler type-checks, so a change is breaking exactly when code written against the old version would stop compiling:

- a removed export or entry point breaks;
- a function breaks when it no longer accepts the arguments it took or returns something its callers do not expect; accepting more (an optional parameter, a wider type) is an addition;
- a type the package hands back (a return, a field read) is checked for code reading it, so a union member added breaks and a field added is an addition; a type code passes in (an options object) is checked for code building it, so a required field added breaks and a union member added is an addition; a type met in no signature is checked both ways;
- a class breaks on a removed public member, a constructor taking other arguments or an abstract member added; an enum on a member removed, a value changed or, when the package returns it, a member added.

The suggested level is major for a break (minor below 1.0, where minor is the breaking level), minor for an addition and patch otherwise.

A published version other than the installed one is installed alone into a temporary folder with `bun install --ignore-scripts`, using the project's `.npmrc` and `bunfig.toml`. A folder at an older ref is unpacked with `git archive` and resolves its imports through the checkout's `node_modules`.

Behaviour behind an unchanged signature (a default, an error code) is out of its reach, and so are members keyed by a symbol.
