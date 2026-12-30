import { fail, readInput, warn } from '@kaynooo/cli-kit'
import { redactError } from './env'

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

export interface FetchInit extends RequestInit {
  tls?: { rejectUnauthorized: boolean }
  session?: Bun.FetchSession
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
// What req adds on its own, harmless to send to any origin.
const PORTABLE_HEADERS = new Set(['accept', 'content-type'])
const HTTP_PROTOCOLS = new Set(['http:', 'https:'])
const MAX_REDIRECTS = 10

// Follows redirects by hand because Bun's fetch drops only Authorization and Cookie on another origin: here every header the caller supplied is dropped with them.
export async function fetchFollowing(input: string, init: FetchInit, follow: boolean): Promise<{ response: Response, url: string }> {
  let url = input
  const { body: firstBody, headers: firstHeaders, ...rest } = init
  let method = init.method ?? 'GET'
  let body = firstBody
  let headers = { ...firstHeaders as Record<string, string> }

  for (let hops = 0; ; hops++) {
    const response = await fetch(url, { ...rest, method, headers, redirect: 'manual', ...(body === undefined ? {} : { body }) })
    const location = response.headers.get('location')

    if (!follow || location === null || !REDIRECT_STATUSES.has(response.status))
      return { response, url }

    const next = new URL(location, url)
    const crossOrigin = next.origin !== new URL(url).origin

    // A 307 or 308 resends the body, which may hold a secret, so one to another origin is shown rather than followed.
    if (crossOrigin && body !== undefined && (response.status === 307 || response.status === 308)) {
      warn(`HTTP ${response.status} to another origin (${next.origin}) not followed: it would resend the request body there`)

      return { response, url }
    }

    await response.body?.cancel()

    if (hops >= MAX_REDIRECTS)
      throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`)

    if (!HTTP_PROTOCOLS.has(next.protocol))
      throw new Error(`redirected to ${next.protocol}// which req does not follow`)

    if (crossOrigin)
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => PORTABLE_HEADERS.has(name.toLowerCase())))

    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = method === 'HEAD' ? 'HEAD' : 'GET'
      body = undefined
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type'))
    }

    url = next.href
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

  const session = new Bun.FetchSession(spec.insecure ? { tls: { rejectUnauthorized: false } } : undefined)

  try {
    const init: FetchInit = {
      method: spec.method,
      headers,
      signal: controller.signal,
      session,
      ...(spec.body === undefined ? {} : { body: spec.body }),
    }

    const { response, url: finalUrl } = await fetchFollowing(spec.url.href, init, spec.follow)
    const buffer = spec.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await response.arrayBuffer())
    const ms = Math.round(performance.now() - started)
    const rawBody = new TextDecoder().decode(buffer)
    const responseHeaders: Record<string, string> = {}

    for (const [name, value] of response.headers.entries())
      responseHeaders[name.toLowerCase()] = value

    const parsed = tryParseJson(rawBody, responseHeaders['content-type'])

    return {
      url: finalUrl,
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

    fail(`request failed: ${redactError(error, spec.secrets)}`, 1)
  }
  finally {
    clearTimeout(timer)
    session.close()
  }
}

export function truncateBytes(text: string, maxBytes: number): { text: string, truncated: boolean } {
  const encoded = Buffer.from(text, 'utf8')

  if (encoded.byteLength <= maxBytes)
    return { text, truncated: false }

  return { text: encoded.subarray(0, maxBytes).toString('utf8'), truncated: true }
}
