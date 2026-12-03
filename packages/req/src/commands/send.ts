import type { ExitRow } from '@kaynooo/cli-kit'
import type { ShapeNode } from '../inspect'
import process from 'node:process'
import { badUsage, fail, formatSize, jsonOption, jsonText, marked, parse, parseSize, printJson, role, writeErr } from '@kaynooo/cli-kit'
import { buildUrl, maskUrl, redactJson, redactText, resolveHeaders } from '../env'
import { DEFAULT_MAX_BYTES, executeRequest, loadDataInput, truncateBytes } from '../http'
import { filterHeaders, formatShape, pickPath, shapeOf, validateExpect } from '../inspect'
import { HTTP_METHODS, parseMethod, parseTimeout, SHARED_AUTH_OPTIONS } from './shared'

const SEND_EXITS: ExitRow[] = [
  [0, 'request succeeded (and matched --expect when set)'],
  [1, 'request failed, the status was 4xx/5xx without --expect, --expect did not match, or --pick/--shape could not be applied'],
  [2, 'a usage error'],
  [124, 'request timed out'],
]

const BASE_SEND_OPTIONS = {
  ...SHARED_AUTH_OPTIONS,
  'data': { type: 'string', short: 'd', description: 'request body: inline text, @file or - for stdin (auto-sets application/json for valid JSON)' },
  'timeout': { type: 'string', short: 't', description: 'request timeout (20s): 5s, 500ms, 1m, or bare seconds' },
  'follow': { type: 'boolean', negative: 'do not follow HTTP redirects' },
  'raw': { type: 'boolean', description: 'disable secret masking on the response body' },
  'max-bytes': { type: 'string', description: 'maximum response body bytes to display (16K), e.g. 4K or 1M' },
  'full': { type: 'boolean', conflicts: ['max-bytes'], description: 'show the full response body without truncation' },
  'pick': { type: 'string', description: 'extract a JSON field by dot/bracket path, e.g. data.items[0].id' },
  'shape': { type: 'boolean', description: 'print a compact structural schema of a JSON response' },
  'expect': { type: 'string', description: 'assert response status (e.g. 200, 2xx, 200-299); exits 1 on mismatch' },
  'headers': { type: 'boolean', description: 'include all response headers instead of only notable ones' },
  'json': jsonOption('{url, method, status, ok, ms, bytes, headers, body, picked?, shape?}'),
} as const

const SEND_OPTIONS = {
  method: { type: 'string', short: 'X', description: 'HTTP method (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS)' },
  ...BASE_SEND_OPTIONS,
} as const

const SEND_USAGE = `req [send] [options] [method] <url>: send an HTTP request with secret-safe auth and structured inspection

Defaults to GET (or POST when -d is passed without an explicit method).
Secret values in headers and JSON/text bodies are masked by default; pass --raw to disable body masking.`

function statusTone(status: number): 'ok' | 'warn' | 'problem' {
  if (status >= 200 && status < 300)
    return 'ok'

  return status >= 300 && status < 400 ? 'warn' : 'problem'
}

interface SendRunInput {
  method: string
  urlInput: string
  values: {
    'header'?: string[] | undefined
    'header-env'?: string[] | undefined
    'bearer-env'?: string | undefined
    'basic-env'?: string | undefined
    'env-file'?: string[] | undefined
    'query'?: string[] | undefined
    'insecure'?: boolean | undefined
    'data'?: string | undefined
    'timeout'?: string | undefined
    'follow'?: boolean | undefined
    'raw'?: boolean | undefined
    'max-bytes'?: string | undefined
    'full'?: boolean | undefined
    'pick'?: string | undefined
    'shape'?: boolean | undefined
    'expect'?: string | undefined
    'headers'?: boolean | undefined
    'json'?: boolean | undefined
  }
}

function parseMaxBytes(value: string | undefined): number {
  if (value === undefined)
    return DEFAULT_MAX_BYTES

  const parsed = parseSize(value, 1)

  if (parsed === undefined || parsed < 1)
    badUsage(`--max-bytes takes a positive byte size such as 4K or 16384, not ${value}`)

  return parsed
}

async function runSend({ method, urlInput, values }: SendRunInput): Promise<number> {
  if ((method === 'GET' || method === 'HEAD') && values.data !== undefined)
    badUsage(`${method} requests cannot carry a body (-d)`)

  const timeoutMs = parseTimeout(values.timeout)
  const expectCheck = values.expect === undefined ? undefined : validateExpect(values.expect)
  const maxBytes = parseMaxBytes(values['max-bytes'])

  const url = buildUrl(urlInput, values.query ?? [])
  const { headers, secrets } = await resolveHeaders({
    headers: values.header,
    headerEnv: values['header-env'],
    bearerEnv: values['bearer-env'],
    basicEnv: values['basic-env'],
    envFiles: values['env-file'],
  })
  const body = await loadDataInput(values.data)
  const response = await executeRequest({
    url,
    method,
    headers,
    body,
    timeoutMs,
    follow: values.follow !== false,
    insecure: values.insecure === true,
    secrets,
  })

  const raw = values.raw === true
  const allHeaders = values.headers === true
  const full = values.full === true
  const maskedUrl = maskUrl(response.url, secrets)
  const visibleHeaders = filterHeaders(response.headers, allHeaders, secrets)
  let safeJson: unknown

  if (response.isJson)
    safeJson = raw ? response.parsedJson : redactJson(response.parsedJson, secrets)

  const safeRawText = raw ? response.rawBody : redactText(response.rawBody, secrets)

  let picked: unknown
  let hasPicked = false

  if (values.pick !== undefined) {
    if (!response.isJson)
      fail('response is not JSON; cannot apply --pick', 1)

    const result = pickPath(safeJson, values.pick)

    if (!result.found)
      fail(`path not found in response JSON: ${values.pick}`, 1)

    picked = result.value
    hasPicked = true
  }

  let shape: ShapeNode | undefined

  if (values.shape === true) {
    if (!response.isJson)
      fail('response is not JSON; cannot apply --shape', 1)

    shape = shapeOf(hasPicked ? picked : safeJson, { raw, secrets })
  }

  const expectMismatch = expectCheck !== undefined && !expectCheck(response.status)
  const errorStatus = expectCheck === undefined && response.status >= 400

  if (values.json === true) {
    let jsonBody: unknown = response.isJson ? safeJson : safeRawText
    let truncated = false

    if (!response.isJson && !full && values['max-bytes'] !== undefined) {
      const cut = truncateBytes(safeRawText, maxBytes)

      jsonBody = cut.text
      truncated = cut.truncated
    }

    printJson({
      url: maskedUrl,
      method: response.method,
      status: response.status,
      ok: response.ok,
      ms: response.ms,
      bytes: response.bytes,
      headers: visibleHeaders,
      body: jsonBody,
      ...(truncated ? { truncated: true } : {}),
      ...(hasPicked ? { picked } : {}),
      ...(shape !== undefined ? { shape } : {}),
    })

    if (expectMismatch)
      writeErr(marked('problem', `expected status ${values.expect}, got ${response.status}`, process.stderr))
    else if (errorStatus)
      writeErr(marked('problem', `HTTP ${response.status} ${response.statusText}`.trim(), process.stderr))

    return expectMismatch || errorStatus ? 1 : 0
  }

  const accent = role('accent', process.stdout)
  const tone = role(statusTone(response.status), process.stdout)
  const pathStyle = role('path', process.stdout)
  const label = role('label', process.stdout)

  console.log(`${accent(response.method)} ${tone(String(response.status))} ${pathStyle(maskedUrl)}  ${label(`${response.ms}ms  ${formatSize(response.bytes)}`)}`)

  const headerEntries = Object.entries(visibleHeaders)

  if (headerEntries.length > 0) {
    const width = Math.max(...headerEntries.map(([name]) => name.length))

    for (const [name, value] of headerEntries)
      console.log(`  ${label(name.padEnd(width))}  ${value}`)
  }

  if (shape !== undefined) {
    console.log('')
    console.log(formatShape(shape))
  }
  else if (hasPicked) {
    console.log('')
    console.log(typeof picked === 'string' ? picked : jsonText(picked))
  }
  else if (response.rawBody !== '') {
    const formatted = response.isJson ? jsonText(safeJson) : safeRawText
    const displayed = full ? { text: formatted, truncated: false } : truncateBytes(formatted, maxBytes)

    console.log('')
    console.log(displayed.text)

    if (displayed.truncated)
      console.log(label(`… truncated at ${formatSize(maxBytes)} of ${formatSize(Buffer.byteLength(formatted, 'utf8'))} (pass --full to print all)`))
  }

  if (expectMismatch) {
    writeErr(marked('problem', `expected status ${values.expect}, got ${response.status}`, process.stderr))

    return 1
  }

  if (errorStatus) {
    writeErr(marked('problem', `HTTP ${response.status} ${response.statusText}`.trim(), process.stderr))

    return 1
  }

  return 0
}

export async function sendCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, SEND_USAGE, SEND_OPTIONS, {
    positionals: ['<url|method>', '[url]'],
    allowNegative: true,
    exits: SEND_EXITS,
    examples: [
      'req https://api.example.com/health',
      ['req post https://api.example.com/items -d \'{"name":"demo"}\'', 'send JSON POST'],
      ['req https://api.example.com/me --bearer-env API_TOKEN --pick user.email', 'secret-safe auth and path extraction'],
      ['req https://api.example.com/users --shape', 'inspect response schema without dumping arrays'],
    ],
  })

  const [first, second] = positionals
  let method: string
  let urlInput: string

  if (second !== undefined) {
    if (values.method !== undefined)
      badUsage('pass the HTTP method either as a positional or with -X/--method, not both')

    method = parseMethod(first)
    urlInput = second
  }
  else if (HTTP_METHODS.has(first.toUpperCase()) && !first.includes('://')) {
    badUsage(`missing <url> after method ${first}`)
  }
  else {
    const defaultMethod = values.data !== undefined ? 'POST' : 'GET'

    method = values.method === undefined ? defaultMethod : parseMethod(values.method)
    urlInput = first
  }

  return runSend({ method, urlInput, values })
}

export function methodCmd(fixedMethod: string): (args: string[]) => Promise<number> {
  const lower = fixedMethod.toLowerCase()
  const usage = `req ${lower} [options] <url>: send an HTTP ${fixedMethod} request`

  return async (args: string[]) => {
    const { values, positionals } = parse(args, usage, BASE_SEND_OPTIONS, {
      positionals: ['<url>'],
      allowNegative: true,
      exits: SEND_EXITS,
      examples: [
        `req ${lower} https://api.example.com/items`,
        ...(fixedMethod === 'POST' || fixedMethod === 'PUT' || fixedMethod === 'PATCH'
          ? [[`req ${lower} https://api.example.com/items -d '{"name":"demo"}'`, `send a JSON ${fixedMethod}`] as [string, string]]
          : [[`req ${lower} https://api.example.com/items --bearer-env API_TOKEN`, 'with secret-safe Bearer auth'] as [string, string]]),
      ],
    })

    return runSend({ method: fixedMethod, urlInput: positionals[0], values })
  }
}
