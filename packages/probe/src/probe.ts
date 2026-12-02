#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { corsCmd } from './commands/cors'
import { dnsCmd } from './commands/dns'
import { httpCmd } from './commands/http'
import { ipCmd } from './commands/ip'
import { tcpCmd } from './commands/tcp'
import { tlsCmd } from './commands/tls'

process.exitCode = await runCli({
  name: 'probe',
  about: 'HTTP, DNS, CORS, TLS, TCP and public IP diagnostics',
  replaces: 'curl -sI chains, openssl s_client, nc -zv, dig @server one-liners and ip lookups',
  defaultCommand: 'http',
  examples: ['probe example.com', ['probe a.test b.test', 'one line each'], 'probe dns -t MX,TXT example.com', 'probe cors https://app.test https://api.test/items', 'probe tls example.com', 'probe tcp example.com:443', 'probe ip'],
  commands: {
    http: { summary: 'HTTP version, redirect chain, timings, TLS, headers, cookies and security audit (default)', run: httpCmd },
    dns: { summary: 'compare DNS resolvers or query specific record types (-t MX,TXT,CAA,NS,SOA)', run: dnsCmd },
    cors: { summary: 'send a browser CORS preflight and explain whether it succeeds', run: corsCmd },
    tls: { summary: 'direct TLS handshake and certificate inspection without HTTP', run: tlsCmd },
    tcp: { summary: 'direct non-TLS TCP connect check with DNS and connect latency', run: tcpCmd },
    ip: { summary: 'public IPv4/IPv6 address of this machine', run: ipCmd },
  },
})
