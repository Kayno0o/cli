# @kaynooo/cli-req

`req` is a secret-safe HTTP/API, Server-Sent Events and WebSocket client built for coding agents and terminal users. It reads credentials from environment variables or `.env` files without echoing them, masks secrets in headers and responses by default, extracts JSON paths or compact structural schemas, compares two endpoints semantically, and bounds streaming protocols so commands never hang.

```sh
bun add -g @kaynooo/cli-req
```

| Command | What it does |
| --- | --- |
| `req https://api.example.com/health` | sends a GET request (or POST when `-d` is passed without a method) and prints status, timing, size, notable headers and formatted body |
| `req get\|post\|put\|patch\|delete\|head <url>` | HTTP method shorthands sharing all request, auth and inspection options |
| `req send [method] <url>` | explicit form of the default command; also accepts `-X`/`--method` |
| `req post <url> -d '{"name":"demo"}'` | sends inline data, `@file`, or `-` (stdin); auto-sets `Content-Type: application/json` when the body is valid JSON and no `Content-Type` header was passed |
| `req <url> --bearer-env API_TOKEN` | sets `Authorization: Bearer <val>` from `--env-file` or `process.env` without ever printing the token |
| `req <url> --basic-env USER_VAR:PASS_VAR` | sets `Authorization: Basic ...` from env variables |
| `req <url> --header-env "X-Api-Key:API_KEY"` | sets a request header from an env variable, repeatable |
| `req <url> --env-file .env.local` | loads variables from a `.env` file without mutating `process.env`, repeatable |
| `req <url> -H "Accept: application/json" -q "page=2"` | adds literal headers (`-H`) and query parameters (`-q`), both repeatable |
| `req <url> --pick "data.items[0].id"` | extracts a field from a JSON response using dot/bracket paths |
| `req <url> --shape` | prints a compact structural schema of a JSON response (types, array lengths, sample values) without dumping large arrays |
| `req <url> --expect 200` | asserts status (`200`, `2xx`, `200-299`, or comma-separated); exits 1 on mismatch |
| `req <url> --headers` | includes every response header rather than only notable ones |
| `req <url> --max-bytes 4K` / `--full` | bounds displayed response body bytes (default `16K`), or disables truncation |
| `req <url> --no-follow` / `-k` / `-t 5s` | disables redirect following, skips TLS verification, or sets timeout (default `20s`) |
| `req <url> --raw` | disables secret masking on the response body |
| `req <url> --json` | prints `{url, method, status, ok, ms, bytes, headers, body, picked?, shape?}` |
| `req diff <urlA> <urlB>` | fetches two URLs and prints status and semantic JSON diff (ignoring key order, showing `$.path` changes) or line diff; exits 1 when different |
| `req sse <url>` | reads bounded Server-Sent Events (`--count` default 5, `--until <regex>`, `--timeout` default `10s`, `--json`) |
| `req ws <url>` | sends `--send <text>` frames and reads bounded WebSocket messages (`--count` default 1, `--until <regex>`, `--timeout` default `10s`, `--json`) |

## Secret safety

Credentials passed through `--bearer-env`, `--basic-env`, `--header-env`, or sensitive `-H` headers are never printed. Sensitive response headers (`set-cookie`, `authorization`, `x-api-key`, etc.), sensitive JSON keys (`token`, `password`, `secret`, `api_key`, etc.), URL credentials, JWTs, PEM private keys, and injected secret values are masked as `***` by default. Pass `--raw` to disable body masking when you explicitly need the unmasked response payload.

Everything under a secret-named key is masked at any depth, URL usernames and query values included, and an error names the flag that took a bad value, never the value. Redirects are followed by hand (ten hops at most): on a hop to another origin every header you supplied is dropped, not only `Authorization` and `Cookie`. `req diff` compares the raw bodies and prints them masked, so two different tokens show as `(masked, differs)`.

## Streaming bounds

`req sse` and `req ws` are bounded by design: every run terminates once `--count` events/messages arrive, `--until <regex>` matches, or `--timeout` elapses (exiting `124` on timeout). A peer that closes the stream, or a stream that breaks, before `--count` or `--until` is reached exits `1`, after printing the events read so far.

## Exit codes

- `0`: request answered 1xx-3xx (and matched `--expect` when set), `diff` matched, or `sse`/`ws` reached `--count` or `--until`
- `1`: network error, HTTP 4xx/5xx without `--expect` (the response is still printed; `--expect 404` makes a 404 the expected answer), non-2xx SSE status, `--expect` mismatch, `--pick`/`--shape` failure, `diff` mismatch, or an `sse`/`ws` stream that ended or broke before `--count` or `--until` was reached
- `2`: usage error (bad URL, header, env file, regex, status pattern, or unknown flag)
- `124`: request or stream timed out
