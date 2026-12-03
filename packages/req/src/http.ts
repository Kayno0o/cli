import { fail, readInput } from '@kaynooo/cli-kit'
import { redactText } from './env'

export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_MAX_BYTES = 16 * 1024
const JSON_MIME = /(?:^|\/|\+)json(?:$|;|\s)/i

export interface RequestSpec {
  url: URL
  method: string
  headers: Record<string, string>
  body?: string | undefined
  timeoutMs: number
  follow: boolean
  insecure: boolean
  secrets: readonly string[]
}

export interface HttpResponse {
  url: string
  method: string
  status: number
  statusText: string
  ok: boolean
  ms: number
  bytes: number
  headers: Record<string, string>
  rawBody: string
  isJson: boolean
  parsedJson?: unknown
}

export async function loadDataInput(data: string | undefined): Promise<string | undefined> {
  if (data === undefined)
    return undefined

  if (data === '-')
    return readInput('-', { noStdin: 'nothing is piped on stdin for -d -' })

  if (data.startsWith('@')) {
    const path = data.slice(1)

    if (path === '')
      fail('-d @<file> needs a file path', 2)

    return readInput(path)
  }

  return data
}

export function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()

  if (trimmed === '')
    return false

  try {
    JSON.parse(trimmed)

    return true
  }
  catch {
    return false
  }
}

export function hasHeader(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase()

  return Object.keys(headers).some(name => name.toLowerCase() === lower)
}

export function tryParseJson(text: string, contentType: string | undefined): { isJson: true, value: unknown } | { isJson: false } {
  const trimmed = text.trim()

  if (trimmed === '')
    return { isJson: false }

  const jsonMime = contentType !== undefined && JSON_MIME.test(contentType)
  const jsonLead = trimmed.startsWith('{') || trimmed.startsWith('[')

  if (!jsonMime && !jsonLead)
    return { isJson: false }

  try {
    return { isJson: true, value: JSON.parse(trimmed) }
  }
  catch {
    return { isJson: false }
  }
}

export async function executeRequest(spec: RequestSpec): Promise<HttpResponse> {
  const headers = { ...spec.headers }

  if (spec.body !== undefined && !hasHeader(headers, 'content-type') && looksLikeJson(spec.body))
    headers['Content-Type'] = 'application/json'

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, spec.timeoutMs)

  const started = performance.now()

  try {
    const init: RequestInit & { tls?: { rejectUnauthorized: boolean } } = {
      method: spec.method,
      headers,
      redirect: spec.follow ? 'follow' : 'manual',
      signal: controller.signal,
      ...(spec.body === undefined ? {} : { body: spec.body }),
      ...(spec.insecure ? { tls: { rejectUnauthorized: false } } : {}),
    }

    const response = await fetch(spec.url.href, init)
    const buffer = spec.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await response.arrayBuffer())
    const ms = Math.round(performance.now() - started)
    const rawBody = new TextDecoder().decode(buffer)
    const responseHeaders: Record<string, string> = {}

    for (const [name, value] of response.headers.entries())
      responseHeaders[name.toLowerCase()] = value

    const parsed = tryParseJson(rawBody, responseHeaders['content-type'])

    return {
      url: response.url || spec.url.href,
      method: spec.method,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      ms,
      bytes: buffer.byteLength,
      headers: responseHeaders,
      rawBody,
      isJson: parsed.isJson,
      ...(parsed.isJson ? { parsedJson: parsed.value } : {}),
    }
  }
  catch (error) {
    if (timedOut)
      fail(`request timed out after ${spec.timeoutMs}ms`, 124)

    const message = error instanceof Error ? error.message : String(error)

    fail(`request failed: ${redactText(message, spec.secrets)}`, 1)
  }
  finally {
    clearTimeout(timer)
  }
}

export function truncateBytes(text: string, maxBytes: number): { text: string, truncated: boolean } {
  const encoded = Buffer.from(text, 'utf8')

  if (encoded.byteLength <= maxBytes)
    return { text, truncated: false }

  return { text: encoded.subarray(0, maxBytes).toString('utf8'), truncated: true }
}
