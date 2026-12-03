#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { maskText, runCli } from '@kaynooo/cli-kit'
import { diffCmd } from './commands/diff'
import { methodCmd, sendCmd } from './commands/send'
import { sseCmd } from './commands/sse'
import { wsCmd } from './commands/ws'

process.exitCode = await runCli({
  name: 'req',
  about: 'secret-safe HTTP/API, SSE and WebSocket client',
  replaces: 'curl -X POST ... -H "Authorization: Bearer ..." | jq, httpie, websocat and throwaway fetch scripts',
  defaultCommand: 'send',
  redact: maskText,
  examples: [
    'req https://api.example.com/health',
    ['req post https://api.example.com/items -d \'{"name":"demo"}\' --bearer-env API_TOKEN', 'authenticated JSON POST'],
    ['req https://api.example.com/users --shape', 'compact schema of a JSON response'],
    ['req diff https://staging.example.com/v1/users https://prod.example.com/v1/users', 'semantic JSON diff'],
    ['req sse https://api.example.com/events --count 5 --timeout 10s', 'bounded SSE reader'],
    ['req ws wss://api.example.com/ws --send "ping" --count 1', 'bounded WebSocket exchange'],
  ],
  commands: {
    send: { summary: 'send an HTTP request with secret-safe auth and inspection (default)', run: sendCmd },
    get: { group: 'Methods', summary: 'send a GET request', run: methodCmd('GET') },
    post: { group: 'Methods', summary: 'send a POST request', run: methodCmd('POST') },
    put: { group: 'Methods', summary: 'send a PUT request', run: methodCmd('PUT') },
    patch: { group: 'Methods', summary: 'send a PATCH request', run: methodCmd('PATCH') },
    delete: { group: 'Methods', summary: 'send a DELETE request', run: methodCmd('DELETE') },
    head: { group: 'Methods', summary: 'send a HEAD request', run: methodCmd('HEAD') },
    diff: { summary: 'fetch two URLs and report status and semantic JSON/text diff', run: diffCmd },
    sse: { summary: 'read bounded Server-Sent Events without hanging', run: sseCmd },
    ws: { summary: 'send and receive bounded WebSocket messages without hanging', run: wsCmd },
  },
})
