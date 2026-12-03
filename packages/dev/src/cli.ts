#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { color } from './commands/color'
import { cert, hash, hmac, jwt, password } from './commands/crypto'
import { convertCommand, dec, enc, id } from './commands/data'
import { cidr, regex, url } from './commands/network-text'
import { semver } from './commands/semver'
import { cron, ts } from './commands/time'
import { explain } from './explain/command'

export { cert, cidr, color, convertCommand, cron, dec, enc, hash, hmac, id, jwt, password, regex, semver, ts, url }

if (import.meta.main) {
  process.exitCode = await runCli({
    name: 'dev',
    about: 'small developer utilities: passwords and bcrypt hashes, JWTs, timestamps, IDs, encodings, colors, semver, URLs, file hashes, HMACs, X.509 certs, CIDRs, regexes, cron schedules, JSON/YAML/TOML conversion and shell command explanations',
    replaces: 'openssl rand, htpasswd, jwt.io, date -d, uuidgen, base64, sha256sum, openssl x509, ipcalc, regex101, crontab.guru, yq, explainshell, npx semver and online color tools',
    examples: ['dev password', ['dev jwt <token>', 'header, payload and expiry'], ['dev ts 1700000000', 'an epoch as dates'], ['dev id v7', 'time-ordered UUID'], ['dev enc b64url hello', 'URL-safe base64'], ['dev color "#3b82f6" --against "#ffffff"', 'color formats and WCAG contrast'], ['dev semver 1.2.3 "^1.0.0"', 'check semver range'], ['dev hmac sha256 secret "hello"', 'HMAC-SHA256 digest'], ['dev cert fullchain.pem', 'inspect a PEM certificate'], ['dev cidr 192.168.1.42/24', 'subnet details'], ['dev regex "/\\d+/g" "a1 b22"', 'test a regex'], ['dev cron "*/5 * * * *"', 'explain a cron schedule'], ['dev convert yaml json config.yml', 'convert YAML to JSON'], ['dev explain tar -xzvf a.tgz -C /tmp', 'explain a shell command line']],
    commands: {
      password: { summary: 'a random password, or its bcrypt hash', group: 'Crypto & Auth', run: password },
      jwt: { summary: 'decode, verify or sign a JWT, expiry shown as dates', group: 'Crypto & Auth', run: jwt },
      hash: { summary: 'sha256, sha1, md5 or sha512 of a file or stdin', group: 'Crypto & Auth', run: hash },
      hmac: { summary: 'compute or verify sha256, sha1 or sha512 HMAC digests', group: 'Crypto & Auth', run: hmac },
      cert: { summary: 'inspect PEM X.509 certificate(s) from a file or stdin', group: 'Crypto & Auth', run: cert },
      id: { summary: 'mint UUID (v4 or v7), ULID or random hex IDs', group: 'Encoding & Data', run: async args => Promise.resolve(id(args)) },
      enc: { summary: 'encode as b64, b64url, hex, url or html', group: 'Encoding & Data', run: enc },
      dec: { summary: 'decode b64, b64url, hex, url or html', group: 'Encoding & Data', run: dec },
      convert: { summary: 'convert between json, yaml and toml', group: 'Encoding & Data', run: convertCommand },
      color: { summary: 'convert hex, rgb, hsl and oklch colors and check WCAG 2.1 contrast', group: 'Encoding & Data', run: async args => Promise.resolve(color(args)) },
      semver: { summary: 'check semver ranges, bump, compare and sort versions', group: 'Encoding & Data', run: async args => Promise.resolve(semver(args)) },
      ts: { summary: 'convert epochs, ISO dates and durations, local and UTC', group: 'Time', run: ts },
      cron: { summary: 'explain a cron expression and list its next run times', group: 'Time', run: async args => Promise.resolve(cron(args)) },
      url: { summary: 'the parts of a URL and its decoded query', group: 'Network & Text', run: url },
      cidr: { summary: 'calculate IPv4/IPv6 subnet ranges and check membership', group: 'Network & Text', run: async args => Promise.resolve(cidr(args)) },
      regex: { summary: 'test a regex and show match ranges and capture groups', group: 'Network & Text', run: regex },
      explain: { summary: 'explain a shell command line, each option matched to its man page', group: 'Shell', run: explain },
    },
    aliases: { gloss: 'explain' },
  })
}
