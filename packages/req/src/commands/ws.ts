import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { fail, jsonOption, marked, parse, printJson, role, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { buildUrl, maskUrl, redactError, redactText, resolveHeaders } from '../env'
import { parseRegex, parseTimeout, SHARED_AUTH_OPTIONS } from './shared'

const DEFAULT_WS_COUNT = 1
const DEFAULT_WS_TIMEOUT_MS = 10_000

const WS_USAGE = `req ws [options] <url>: send and receive bounded WebSocket messages

Always terminates once --count messages arrive, --until matches, the socket closes, or --timeout elapses.`

const WS_EXITS: ExitRow[] = [
  [0, 'received --count messages, matched --until, or sent every --send message with --count 0'],
  [1, 'connection failed, or the socket closed before --count messages or --until arrived'],
  [2, 'a usage error'],
  [124, 'timed out before reaching --count or --until'],
]

const WS_OPTIONS = {
  ...SHARED_AUTH_OPTIONS,
  send: { type: 'string', multiple: true, description: 'message to send after connecting, repeatable' },
  count: { type: 'string', short: 'n', description: 'maximum number of messages to receive (1)' },
  until: { type: 'string', description: 'stop as soon as a received message matches this regex' },
  timeout: { type: 'string', short: 't', description: 'maximum time to wait (10s)' },
  raw: { type: 'boolean', description: 'disable secret masking on received messages' },
  json: jsonOption('{url, sent, messages, count, reason, ms}'),
} as const

type WsReason = 'count' | 'until' | 'sent' | 'closed' | 'timeout'

function decodePayload(data: unknown): string {
  if (typeof data === 'string')
    return data

  if (data instanceof ArrayBuffer)
    return new TextDecoder().decode(new Uint8Array(data))

  if (ArrayBuffer.isView(data))
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))

  return String(data)
}

export async function wsCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, WS_USAGE, WS_OPTIONS, {
    positionals: ['<url>'],
    exits: WS_EXITS,
    examples: [
      'req ws ws://localhost:3000/ws --send "ping" --count 1',
      ['req ws wss://stream.example.com/ws --until "ready" --timeout 10s --bearer-env API_TOKEN', 'wait for a matching frame with auth'],
    ],
  })

  const count = wholeNumber(values.count, 'count', DEFAULT_WS_COUNT, 0)
  const until = parseRegex(values.until, 'until')
  const timeoutMs = parseTimeout(values.timeout, DEFAULT_WS_TIMEOUT_MS)
  const toSend = values.send ?? []
  const url = buildUrl(positionals[0], values.query ?? [], ['ws:', 'wss:'])
  const { headers, secrets } = await resolveHeaders({
    headers: values.header,
    headerEnv: values['header-env'],
    bearerEnv: values['bearer-env'],
    basicEnv: values['basic-env'],
    envFiles: values['env-file'],
  })

  const raw = values.raw === true
  const started = performance.now()
  const messages: string[] = []
  let sentCount = 0

  const result = await new Promise<{ reason: WsReason, error?: string }>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const options: { headers?: Record<string, string>, tls?: { rejectUnauthorized: boolean } } = {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(values.insecure === true ? { tls: { rejectUnauthorized: false } } : {}),
    }
    const socket = new WebSocket(url.href, options as unknown as string[])

    const finish = (outcome: { reason: WsReason, error?: string }): void => {
      if (settled)
        return

      settled = true

      if (timer !== undefined)
        clearTimeout(timer)

      try {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
          socket.close(1000)
      }
      catch {}

      resolve(outcome)
    }

    timer = setTimeout(() => {
      finish({ reason: 'timeout' })
    }, timeoutMs)

    socket.addEventListener('open', () => {
      for (const payload of toSend) {
        socket.send(payload)
        sentCount++
      }

      if (count === 0 && until === undefined)
        finish({ reason: 'sent' })
    })

    socket.addEventListener('message', (event) => {
      const text = decodePayload(event.data)
      const safe = raw ? text : redactText(text, secrets)

      messages.push(safe)

      if (until !== undefined && until.test(text)) {
        finish({ reason: 'until' })

        return
      }

      if (count > 0 && messages.length >= count && (until === undefined || values.count !== undefined))
        finish({ reason: 'count' })
    })

    socket.addEventListener('error', (event) => {
      const detail = 'message' in event && typeof event.message === 'string' && event.message !== '' ? event.message : 'WebSocket connection failed'

      finish({ reason: 'closed', error: redactError(detail, secrets) })
    })

    socket.addEventListener('close', () => {
      finish({ reason: 'closed' })
    })
  })

  if (result.error !== undefined)
    fail(result.error, 1)

  const ms = Math.round(performance.now() - started)
  const maskedUrl = maskUrl(url, secrets)
  const unmetUntil = until !== undefined && result.reason !== 'until'
  const closedEarly = result.reason === 'closed'
  let exitCode = 0

  if (result.reason === 'timeout')
    exitCode = 124
  else if (unmetUntil || closedEarly)
    exitCode = 1

  if (values.json === true) {
    printJson({
      url: maskedUrl,
      sent: sentCount,
      messages,
      count: messages.length,
      reason: result.reason,
      ms,
    })

    return exitCode
  }

  const accent = role('accent', process.stdout)
  const label = role('label', process.stdout)
  const pathStyle = role('path', process.stdout)

  console.log(`${accent('WS')} ${pathStyle(maskedUrl)}  ${label(`${sentCount} sent · ${messages.length} received · ${result.reason} · ${ms}ms`)}`)

  for (const [index, message] of messages.entries())
    console.log(`${label(`#${index + 1}`)} ${message}`)

  if (result.reason === 'timeout')
    writeErr(marked('warn', `timed out after ${timeoutMs}ms (${messages.length} messages received)`, process.stderr))
  else if (closedEarly)
    writeErr(marked('problem', `socket closed before ${until === undefined ? `--count ${count} was reached` : '--until matched'} (${messages.length} messages received)`, process.stderr))
  else if (unmetUntil)
    writeErr(marked('problem', `--count reached before --until matched (${messages.length} messages received)`, process.stderr))

  return exitCode
}
