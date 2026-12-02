# @kaynooo/cli-probe

`probe` reports what a site or service answers in one call: HTTP version, redirect chain, timings, addresses, TLS and certificate, notable headers, security headers, `Set-Cookie` audit, DNS comparison, CORS preflight, direct TLS/TCP checks, public IP, and warnings for what needs attention.

```sh
bun add -g @kaynooo/cli-probe
```

| Command | What it does |
| --- | --- |
| `probe example.com` | a bare domain tries https first, then http; prints the full summary for a single target (`--compact` forces one line) |
| `probe a.test b.test` | several targets, probed together, one line each in the order given (`--verbose` forces full summaries) |
| `probe https://example.com/path --json` | the same as one JSON object |
| `probe https://example.com --all-headers` | include every response header, not just the notable ones |
| `probe example.com --fail-on-warn` | exit 1 when any target reports a warning (useful for CI checks) |
| `probe -k https://localhost:8443` | go on with a certificate curl does not trust (it is reported as a warning) |
| `probe -H "X-Debug: 1" https://example.com` | a header sent with every request, repeatable |
| `probe --resolve example.com:203.0.113.7 https://example.com` | reaches the host at that address instead of the DNS answer (an IPv4 or IPv6 literal), repeatable; the certificate is read from that address, the Host header and the SNI stay the host's, and the addresses reported are that one |
| `probe -t 5s example.com` | longest one request may take (20s for HTTP/CORS, 10s for TLS, 5s for TCP, 3s for DNS), a bare number counting seconds |
| `probe dns example.com` | compares A, AAAA and CNAME records with their TTL across the system resolver, Cloudflare (1.1.1.1), Google (8.8.8.8), Quad9 (9.9.9.9) and each nameserver of the host's zone (`--fail-on-warn` exits 1 on warnings) |
| `probe dns -t MX,TXT,CAA example.com` | queries specific DNS record types (`A`, `AAAA`, `CNAME`, `MX`, `TXT`, `CAA`, `NS`, `SOA`) |
| `probe cors https://app.example.com https://api.example.com/items` | sends the preflight a browser on that origin sends before a JSON POST, and says whether it would go on: allowed or refused, each reason, the `access-control-*` and `vary` headers |
| `probe cors https://app.example.com --method PUT --cors-headers content-type,authorization <url>` | the preflight of another request: its method (POST by default) and the headers it carries (`content-type` by default, empty for none) |
| `probe tls example.com` | inspects TLS protocol, cipher, ALPN and certificate directly without sending an HTTP request (`--resolve`, `-t`, `--fail-on-warn`, `--json`) |
| `probe tcp example.com:443` | opens a direct non-TLS TCP connection and reports remote IP, port and DNS/connect latency (`--resolve`, `-t`, `--json`) |
| `probe ip [-4\|-6]` | prints this machine's public IPv4/IPv6 address |

## JSON output

One HTTP target prints one object, `{target, url, version, status, chain, timings, addresses, tls, certificate, headers, securityHeaders, cookies, cdn, offers, httpRedirect, failedHop, warnings}`, unchanged by the display options (`--json` is always the full report); an unreachable single target prints `{target, error}` and exits 1. Several targets print an array of those in the order given, an unreachable one being `{target, error}`.

Redirects are followed hop by hop, at most 10; a redirect to a target that does not answer is kept as `failedHop`, `{url, error}`, with a warning. The HTTP version and timings come from `curl --write-out '%{json}'`, the certificate from `node:tls`, which Bun's fetch exposes neither of. HTTP/3 is spoken only when `curl --version` lists it, otherwise h3 is reported from `alt-svc` alone.

### Set-Cookie audit

When the final HTTP response sends one or more `Set-Cookie` headers, each cookie is audited (without exposing its value) for missing `HttpOnly`, missing `Secure` (when served over HTTPS), and missing `SameSite` (or `SameSite=None` without `Secure`). Findings are reported in `cookies` (`{name, httpOnly, secure, sameSite, issues}`), shown on a `cookies` row in detailed text output, and appended to `warnings`. When a response sets no cookies, the `cookies` row is omitted and `cookies` is `[]`.

Warnings: a certificate with fewer than 14 days left, expired or not trusted, an `http://` twin that does not redirect to https (checked for a bare domain or an https URL on the default port), more than 10 redirects, a site not served over https, and `Set-Cookie` security issues. Pass `--fail-on-warn` on `probe http`, `probe tls`, `probe cors`, or `probe dns` to exit 1 when any target reports a warning.

## DNS comparison

`probe dns` takes names or URLs, an IP address being refused. The zone is the nearest name up from the host that has NS records, a top-level domain or an alias never counting as one, and a lookup that fails stops the climb rather than take a parent's nameservers; the zone's nameservers are the reference, reached at the address Cloudflare gives for them. Two answers agree when their A records share an address and their AAAA records do too, so a round robin rotating its records is no disagreement while a family one side lacks is one; an alias compares by its target alone, since a zone's nameservers do not follow it out of the zone. A CDN answering by where the question comes from can still show as a disagreement.

The system resolver is the one `/etc/resolv.conf` names, asked directly: `/etc/hosts` is not read. The flush advice holds when that is systemd-resolved's stub, `127.0.0.53`. Under Bun a DNS query's `--timeout` is rounded up to whole seconds, one at least.

Warnings: the system resolver behind the zone (`sudo resolvectl flush-caches` drops its copy, the TTL saying how long it may keep it otherwise, left out for an alias whose own TTL is not known), a public resolver giving what none of the zone's nameservers gives, the nameservers disagreeing among themselves, resolvers disagreeing with no nameserver to tell which is right, a resolver not answering, no zone found or the zone lookup failing. `--json` is `{target, zone, answers, agree, warnings}`, each answer `{resolver, server, authoritative, a, aaaa, cname, ttl, error?}`.

## CORS preflight

`probe cors <origin> <url>...` sends `OPTIONS` with `Origin`, `Access-Control-Request-Method` and `Access-Control-Request-Headers`, the way a browser does, then applies the Fetch standard's checks: a 2xx status, `access-control-allow-origin` being `*` or the origin, `access-control-allow-methods` listing a method other than GET, HEAD or POST (or `*`), `access-control-allow-headers` covering every header (`*` covers all but `authorization`). The method is uppercased when it is one of the six fetch normalizes (DELETE, GET, HEAD, OPTIONS, POST, PUT) and otherwise sent and matched as typed, `patch` needing `patch` listed. `accept`, `accept-language` and `content-language` are left out of the preflight, a browser letting them through unlisted. Warnings: credentials allowed alongside a `*`, which a credentialed request does not get, and the request's origin allowed without `vary: origin`. `--json` is `{target, url, status, request, allowed, reasons, warnings, headers}`. `-H`, `--resolve`, `-k` and `-t` apply to the preflight too.

## TCP connect

`probe tcp <host:port>...` opens a direct non-TLS TCP connection using `node:net` (IPv6 literals take brackets, e.g. `[::1]:5432`) and reports the connected remote IP, port, and DNS/connect/total timings in milliseconds. `--resolve <host:ip>` overrides DNS resolution (repeatable) and `-t`/`--timeout <duration>` sets the connect timeout (`5s` by default). `--json` prints `{target, host, port, connected, remoteIp, remotePort, timings}` (or `{target, host, port, connected, error, timings}` on failure), or an array for several targets.

Exits 0 when every target succeeded (and had no warnings when `--fail-on-warn` is passed), 1 when a target could not be reached, timed out, redirected nowhere, failed CORS preflight, had no DNS records, or reported warnings with `--fail-on-warn`, and 2 on a usage error (a bad URL, `host:port`, header, origin or `--resolve` is refused before any request is made).
