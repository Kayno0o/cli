import type { ExitRow } from '@kaynooo/cli-kit'
import type { FetchInit } from '../http'
import process from 'node:process'
import { Exit, fail, jsonOption, marked, parse, printJson, role, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { buildUrl, maskUrl, redactError, redactText, resolveHeaders } from '../env'
import { fetchFollowing, hasHeader } from '../http'
import { parseRegex, parseTimeout, SHARED_AUTH_OPTIONS } from './shared'

const DEFAULT_SSE_COUNT = 5
const DEFAULT_SSE_TIMEOUT_MS = 10_000
const DIGITS = /^\d+$/
const LINE_BREAK = /\r\n|\r|\n/

const SSE_USAGE = `req sse [options] <url>: read bounded Server-Sent Events from an endpoint

Always terminates once --count events arrive, --until matches, the stream closes, or --timeout elapses.`

const SSE_EXITS: ExitRow[] = [
  [0, 'collected --count events or matched --until'],
  [1, 'connection failed, non-2xx status, or the stream ended or broke before --count events or --until arrived'],
  [2, 'a usage error'],
  [124, 'timed out before reaching --count or --until'],
]

const SSE_OPTIONS = {
  ...SHARED_AUTH_OPTIONS,
  count: { type: 'string', short: 'n', description: 'maximum number of events to read (5)' },
  until: { type: 'string', description: 'stop as soon as an event data or name matches this regex' },
  timeout: { type: 'string', short: 't', description: 'maximum time to listen (10s)' },
  raw: { type: 'boolean', description: 'disable secret masking on event data' },
  json: jsonOption('{url, status, events, count, reason, ms}'),
} as const

export interface SseEvent {
  event: string
  data: string
  id?: string
  retry?: number
}

interface FrameState {
  event: string
  data: string[]
  id: string | undefined
  retry: number | undefined
}

function emptyFrame(): FrameState {
  return { event: 'message', data: [], id: undefined, retry: undefined }
}

function flushFrame(state: FrameState): SseEvent | undefined {
  if (state.data.length === 0 && state.id === undefined && state.event === 'message')
    return undefined

  const event: SseEvent = {
    event: state.event,
    data: state.data.join('\n'),
    ...(state.id === undefined ? {} : { id: state.id }),
    ...(state.retry === undefined ? {} : { retry: state.retry }),
  }

  state.event = 'message'
  state.data = []
  state.id = undefined
  state.retry = undefined

  return event
}

function applyField(state: FrameState, line: string): void {
  if (line.startsWith(':'))
    return

  const colon = line.indexOf(':')
  const field = colon === -1 ? line : line.slice(0, colon)
  let value = colon === -1 ? '' : line.slice(colon + 1)

  if (value.startsWith(' '))
    value = value.slice(1)

  if (field === 'event') {
    state.event = value || 'message'
  }
  else if (field === 'data') {
    state.data.push(value)
  }
  else if (field === 'id' && !value.includes('\0')) {
    state.id = value
  }
  else if (field === 'retry' && DIGITS.test(value)) {
    state.retry = Number(value)
  }
}

export async function sseCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, SSE_USAGE, SSE_OPTIONS, {
    positionals: ['<url>'],
    exits: SSE_EXITS,
    examples: [
      'req sse http://localhost:3000/events --count 3',
      ['req sse https://api.example.com/stream --until "done" --timeout 15s --bearer-env API_TOKEN', 'stop as soon as "done" arrives'],
    ],
  })

  const count = wholeNumber(values.count, 'count', DEFAULT_SSE_COUNT, 1)
  const until = parseRegex(values.until, 'until')
  const timeoutMs = parseTimeout(values.timeout, DEFAULT_SSE_TIMEOUT_MS)
  const url = buildUrl(positionals[0], values.query ?? [])
  const { headers, secrets } = await resolveHeaders({
    headers: values.header,
    headerEnv: values['header-env'],
    bearerEnv: values['bearer-env'],
    basicEnv: values['basic-env'],
    envFiles: values['env-file'],
  })

  if (!hasHeader(headers, 'accept'))
    headers.Accept = 'text/event-stream'

  const raw = values.raw === true
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  const started = performance.now()
  const events: SseEvent[] = []
  let status = 0
  let finalUrl = url.href
  const state: { reason: 'count' | 'until' | 'eof' | 'timeout' | 'error', error?: string } = { reason: 'eof' }

  const record = (frame: SseEvent): boolean => {
    const safe: SseEvent = {
      ...frame,
      data: raw ? frame.data : redactText(frame.data, secrets),
    }

    events.push(safe)

    if (until !== undefined && (until.test(frame.data) || until.test(frame.event))) {
      state.reason = 'until'

      return true
    }

    if (events.length >= count && (until === undefined || values.count !== undefined)) {
      state.reason = 'count'

      return true
    }

    return false
  }

  try {
    const init: FetchInit = {
      method: 'GET',
      headers,
      signal: controller.signal,
      ...(values.insecure === true ? { tls: { rejectUnauthorized: false } } : {}),
    }
    const { response, url: landedUrl } = await fetchFollowing(url.href, init, true)

    status = response.status
    finalUrl = landedUrl

    if (!response.ok) {
      controller.abort()
      fail(`SSE endpoint returned HTTP ${response.status}`, 1)
    }

    if (response.body === null)
      fail('SSE response had no body stream', 1)

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const frame = emptyFrame()
    let buffer = ''
    let doneReading = false

    while (!doneReading) {
      const chunk = await reader.read()

      if (chunk.done) {
        buffer += decoder.decode()
        doneReading = true
      }
      else if (chunk.value instanceof Uint8Array) {
        buffer += decoder.decode(chunk.value, { stream: true })
      }

      // A `\r` ending the chunk may be the first half of a `\r\n`, so it waits for the next chunk.
      const heldReturn = !doneReading && buffer.endsWith('\r') ? '\r' : ''
      const lines = buffer.slice(0, buffer.length - heldReturn.length).split(LINE_BREAK)

      buffer = doneReading ? '' : `${lines.pop() ?? ''}${heldReturn}`

      for (const line of lines) {
        if (line === '') {
          const emitted = flushFrame(frame)

          if (emitted !== undefined && record(emitted)) {
            controller.abort()

            try {
              await reader.cancel()
            }
            catch {}

            doneReading = true

            break
          }
        }
        else {
          applyField(frame, line)
        }
      }
    }

    if (state.reason === 'eof') {
      const trailing = flushFrame(frame)

      if (trailing !== undefined)
        record(trailing)
    }
  }
  catch (error) {
    if (error instanceof Exit)
      throw error

    if (timedOut) {
      state.reason = 'timeout'
    }
    else if (state.reason === 'eof') {
      const message = redactError(error, secrets)

      // Once the response has started, the events already read are kept and printed.
      if (status === 0)
        fail(`SSE request failed: ${message}`, 1)

      state.reason = 'error'
      state.error = message
    }
  }
  finally {
    clearTimeout(timer)
  }

  const ms = Math.round(performance.now() - started)
  const maskedUrl = maskUrl(finalUrl, secrets)
  const unmetUntil = until !== undefined && state.reason !== 'until'
  const endedEarly = state.reason === 'eof' || state.reason === 'error'
  let exitCode = 0

  if (state.reason === 'timeout')
    exitCode = 124
  else if (unmetUntil || endedEarly)
    exitCode = 1

  if (values.json === true) {
    printJson({
      url: maskedUrl,
      status,
      events,
      count: events.length,
      reason: state.reason,
      ...(state.error === undefined ? {} : { error: state.error }),
      ms,
    })

    return exitCode
  }

  const accent = role('accent', process.stdout)
  const label = role('label', process.stdout)
  const pathStyle = role('path', process.stdout)

  console.log(`${accent('SSE')} ${status} ${pathStyle(maskedUrl)}  ${label(`${events.length} events · ${state.reason} · ${ms}ms`)}`)

  for (const [index, event] of events.entries()) {
    const meta = [event.event, ...(event.id === undefined ? [] : [`id=${event.id}`])].join(' ')

    console.log(`${label(`#${index + 1}`)} ${accent(meta)}  ${event.data}`)
  }

  if (state.reason === 'timeout')
    writeErr(marked('warn', `timed out after ${timeoutMs}ms (${events.length} events received)`, process.stderr))
  else if (state.reason === 'error')
    writeErr(marked('problem', `stream broke: ${state.error} (${events.length} events received)`, process.stderr))
  else if (endedEarly)
    writeErr(marked('problem', `stream ended before ${until === undefined ? `--count ${count} was reached` : '--until matched'} (${events.length} events received)`, process.stderr))
  else if (unmetUntil)
    writeErr(marked('problem', `--count reached before --until matched (${events.length} events received)`, process.stderr))

  return exitCode
}
