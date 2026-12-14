# @kaynooo/cli-api

`api` compares the exported TypeScript API of two versions of a package and tells which changes break code written against the older one.

```sh
bun add -g @kaynooo/cli-api
```

| Command | What it does |
| --- | --- |
| `api diff <path>` | a package folder (`.`, `./lib`, `packages/kit`) at two git refs: `--from` defaults to its last `<folder>-v*` tag (else the last tag), `--to` to the working tree |
| `api diff <name>` | a published package (`zod`, `@scope/lib`) at two versions: `--from` defaults to the version installed for the current folder, `--to` to `latest` |

- `--used` keeps only the entry points and exports the current folder imports from the package, read from its `.ts`, `.js`, `.vue`, `.svelte` and `.astro` files.
- `--json` prints `{name, from, to, level, breaking, untyped, changes}`, each change `{entry, name, kind, breaking, unchecked, before, after, reasons}`; `untyped` and `unchecked` appear only when true.
- Exit codes: 0 no breaking change, 1 breaking changes found, 2 a comparison that could not run or a usage error.

`ft release --dry-run` and `pkg bump` / `pkg add` run it when it is installed and skip it otherwise.

## How a change is judged

Every check is a small file the TypeScript compiler type-checks against both versions, so a break is code written against the old version that stops compiling:

- a removed export or entry point breaks;
- a function breaks when it no longer accepts the arguments it took or returns something its callers do not expect; accepting more (an optional parameter, a wider type, an overload) is an addition;
- a type the package hands back (a return, a field read) is checked for code reading it, so a union member added breaks and a field added is an addition; a type code passes in (an options object) is checked for code building it, so a required field added breaks and a union member added is an addition; a type met in no signature is checked both ways;
- a class breaks on a removed public member, a constructor that no longer takes the old arguments, an abstract member added or the class turning abstract; an enum on a member removed, a value changed or, when the package returns it, a member added;
- a constant whose literal value moved (`VERSION = '1.0.1'`) is a change, not a break.

The suggested level is major for a break (minor below 1.0, where minor is the breaking level), minor for an addition and patch otherwise.

An export declared with the same text in both versions, naming only other exports, its own type parameters and types from outside the package, is not checked again. The rest is checked in a separate process capped at 30 seconds and, on Linux, 3 GB of memory. When that run hits its cap, each export is checked on its own, and one that is still too large (two copies of zod's `ZodType` are) is listed as `unknown`.

## Limits

- An interface code implements is judged by where the package's signatures use it: one it only returns gains a required member as an addition, though a class implementing it would have to add it.
- Two copies of a class with private members never match, so such a class is judged by its public members one by one. A function returning it is not flagged for the class's own changes.
- Members keyed by a symbol, the members of a namespace and a generic function's type parameters are not compared one by one. A change there shows through the whole export, when it shows at all.
- Behaviour behind an unchanged signature (a default, an error code) is out of reach.

## Where the versions come from

A folder at an older ref is unpacked with `git archive` and resolves its imports through the checkout's `node_modules`. A published version other than the installed one is installed alone with `bun install --ignore-scripts`, using the project's `.npmrc` and `bunfig.toml`, which are deleted once the install ends. An exact version stays installed in `~/.cache/kaynooo-cli/api` for the next run, and the cache drops versions unused for 30 days.
