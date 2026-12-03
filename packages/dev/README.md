# @kaynooo/cli-dev

`dev` is a toolbox of small developer utilities in one bin, each a command that reads its text from an argument or from stdin.

```sh
bun add -g @kaynooo/cli-dev
```

| Command | What it does |
| --- | --- |
| `dev password [length] [format] [-b\|--bcrypt [password]] [--copy]` | `length` random bytes (default 32) as `hex`, `base64` (default) or `base64url`, printed, and copied with `wl-copy` under `--copy`; `--bcrypt` prints the hash of the password given, or of a generated one |
| `dev jwt [token] [--verify\|--sign [json-payload]]` | decodes a JWT (`iat`, `nbf`, `exp` as local and UTC dates), verifies HS256/HS384/HS512 signatures and `exp`/`nbf` claims (`--verify`), or mints a signed JWT (`--sign`, `--alg`, `--exp`) using `--secret`, `--secret-env` or `--secret-file` |
| `dev ts [value]` | epoch seconds or milliseconds (told apart by size), an ISO date or date-time, or a duration such as `90m` or `2h30m`, as local and UTC dates; no value is now, `-` reads stdin |
| `dev id [uuid\|v7\|ulid\|hex] [-n <count>] [--bytes <n>]` | random or time-ordered identifiers: UUID v4 (default), monotonic UUID v7, ULID or random hex |
| `dev enc <b64\|b64url\|hex\|url\|html> [text]` | encodes an argument or stdin as base64, base64url, hex, URL-encoded or HTML-escaped text |
| `dev dec <b64\|b64url\|hex\|url\|html> [text]` | decodes base64, base64url, hex, URL-encoded or HTML-escaped text |
| `dev url [url]` | the parts of a URL and its decoded query |
| `dev hash <sha256\|sha1\|md5\|sha512> [file]` | the hex digest of a file or of stdin |
| `dev hmac <sha256\|sha1\|sha512> <secret\|-> [text]` | computes or verifies (`--verify <sig>`) an HMAC digest as `hex` or `base64`; secret via arg, `-`, `--secret-env`, or `--secret-file` |
| `dev cert [file]` | inspects PEM X.509 certificate(s) or chains from a file or stdin: subject, issuer, SANs, validity and days left, serial, SHA-256 fingerprint, CA flag and key type |
| `dev cidr <cidr> [--contains <ip>]` | calculates IPv4 or IPv6 subnet ranges, netmask/broadcast and host counts, or checks whether an IP falls inside the CIDR |
| `dev regex <pattern> [text] [-f\|--flags <flags>]` | tests a JavaScript regex (or `/pattern/flags` literal) against an argument or stdin, printing match ranges and numbered/named capture groups |
| `dev cron <expression> [-n <count>] [--zone <iana>]` | explains a 5-field cron schedule (or `@macro`) and lists its upcoming run times |
| `dev convert <from> <to> [file] [--compact]` | converts structured data between `json` (with JSONC comments), `yaml`/`yml` and `toml` |
| `dev color <value> [--against <color>] [--fail-below <ratio>]` | converts colors between hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), `rgb`/`rgba`, `hsl`/`hsla` and `oklch`, and computes WCAG 2.1 contrast ratios and AA/AAA badges |
| `dev semver <version> <range> \| --bump <kind> <version> \| --compare <a> <b> \| --sort <versions...>` | checks SemVer 2.0.0 ranges (`^`, `~`, `>=`, `x`, hyphens, `\|\|`), bumps (`patch`, `minor`, `major`, `prerelease` + `--preid`), compares and sorts versions |
| `dev explain [--run-help] <command line>` | explains a shell command line (alias: `dev gloss`), matching each flag against its man page (or `--help` with `--run-help`) |

`--json` prints the structured result of every command. `jwt`, `ts` and `cron` take `--zone <IANA zone>` for the local dates instead of the host's.

Fish completes it through the bin itself: `dev __complete`, installed for every bin by `cli completions fish --install`.

## Passwords and bcrypt

The password is read from `crypto.getRandomValues` and written as `openssl rand -hex|-base64` does, `base64url` being that base64 with `+/` swapped for `-_` and the padding dropped. `--copy` also puts the password on the clipboard through `wl-copy` (or xclip, xsel, pbcopy) and says `copied to clipboard` on stderr; without it the clipboard is left alone.

`--bcrypt -` asks for the password masked on a terminal, or reads it from stdin, which keeps it out of the shell history. `--bcrypt` hashes at cost 10. Bun writes bcrypt hashes with the `$2b$` prefix where `htpasswd -B` writes `$2y$`: the algorithm is identical, so `dev` rewrites the prefix to `$2y$`, the one Apache, nginx and traefik basic auth all accept (`$2b$` is accepted by fewer of them). With a generated password the hash prints on stdout, the password on stderr, and it is the password that `--copy` copies, as the password it replaces did. bcrypt reads only the first 72 bytes of a password, so `--bcrypt` refuses a longer one rather than hash a prefix of it.

## Notes

- `ts` reads an ISO date-time without a zone, and a bare date, in the local zone (`--zone` to change it); one ending in `Z` or an offset carries its own. A number of 12 digits or more is milliseconds.
- `ts` reads stdin only for `-`, so a bare `dev ts` always means now, even in a script whose stdin is a pipe.
- `enc` encodes the bytes it is given, so `echo hi | dev enc b64` includes the newline, as `base64` does.
- `hmac --verify` uses a constant-time comparison and strips optional `sha256=`, `sha1=` and `sha512=` webhook prefixes (GitHub/Forgejo style).
- `cert` supports PEM chains with multiple `-----BEGIN CERTIFICATE-----` blocks; `--json` prints an object for a single certificate and an array for a chain.
- `cidr` handles IPv4 `/31` (RFC 3021, 2 usable hosts) and `/32` (1 usable host) as well as IPv6 subnets up to `/128`.
- `regex` defaults to `g` when given a plain pattern, or preserves the exact flags of a `/pattern/flags` literal.
- `jwt --verify` compares HS256/HS384/HS512 signatures in constant time, rejects `alg: none` and unsupported algorithms, and checks `exp` and `nbf` claims; `jwt --sign` accepts `--exp` durations such as `60s`, `30m`, `1h` or `7d`.
- `color --against` composites semi-transparent foreground colors over the background before computing WCAG 2.1 luminance contrast; `--fail-below` exits 1 when the ratio falls short.
- `semver` supports optional leading `v` on input versions and exits 1 when a range check fails.
- Exit codes: 0 done / matched / valid / satisfied, 1 the input could not be read, no match, verification failed, contrast below threshold, range unsatisfied or IP outside CIDR, 2 a usage error or malformed input.
