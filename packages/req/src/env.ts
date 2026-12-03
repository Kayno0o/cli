import process from 'node:process'
import { badUsage, fail, isSecretName, MASK, maskText, maskValue } from '@kaynooo/cli-kit'

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Z_][\w.-]*)\s*=(.*)$/i
const INLINE_COMMENT = /\s+#.*$/
const CARRIAGE_RETURN = /\r$/
const ESCAPES: Record<string, string> = { 'n': '\n', 'r': '\r', 't': '\t', '"': '"', '\\': '\\', '$': '$' }
const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/
const ENV_VAR_NAME = /^[A-Z_][\w.-]*$/i

function closingQuote(text: string, quote: string): number {
  for (let index = 0; index < text.length; index++) {
    if (quote === '"' && text[index] === '\\')
      index++
    else if (text[index] === quote)
      return index
  }

  return -1
}

function unescapeDouble(text: string): string {
  let out = ''

  for (let index = 0; index < text.length; index++) {
    const next = text[index + 1]

    if (text[index] === '\\' && next !== undefined && next in ESCAPES) {
      out += ESCAPES[next]
      index++
    }
    else {
      out += text[index]
    }
  }

  return out
}

// Parses a .env file into key/value pairs without mutating process.env.
export function parseEnvText(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  const lines = text.split('\n')

  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? '').replace(CARRIAGE_RETURN, '')
    const match = ASSIGNMENT.exec(line)

    if (match === null)
      continue

    const [, key = '', rest = ''] = match
    const start = rest.trimStart()
    const quote = start[0]

    if (quote !== '"' && quote !== '\'' && quote !== '`') {
      values[key] = start.replace(INLINE_COMMENT, '').trim().replaceAll('\\$', '$')

      continue
    }

    let body = start.slice(1)
    let end = closingQuote(body, quote)
    const first = index

    while (end === -1 && index + 1 < lines.length) {
      index++
      body += `\n${(lines[index] ?? '').replace(CARRIAGE_RETURN, '')}`
      end = closingQuote(body, quote)
    }

    if (end === -1) {
      index = first
      values[key] = start.replace(INLINE_COMMENT, '').trim().replaceAll('\\$', '$')

      continue
    }

    const inner = body.slice(0, end)

    values[key] = quote === '"' ? unescapeDouble(inner) : inner.replaceAll('\\$', '$')
  }

  return values
}

export async function loadEnvFiles(paths: readonly string[]): Promise<Record<string, string>> {
  const merged: Record<string, string> = {}

  for (const path of paths) {
    const file = Bun.file(path)

    if (!await file.exists())
      fail(`no env file ${path}`, 2)

    Object.assign(merged, parseEnvText(await file.text()))
  }

  return merged
}

export interface AuthInputs {
  headers?: readonly string[] | undefined
  headerEnv?: readonly string[] | undefined
  bearerEnv?: string | undefined
  basicEnv?: string | undefined
  envFiles?: readonly string[] | undefined
  env?: Record<string, string | undefined> | undefined
}

export interface ResolvedHeaders {
  headers: Record<string, string>
  // Secret strings injected from env/auth flags so output redaction never leaks even short tokens.
  secrets: string[]
}

// A variable name accepts `.` and `-`, so a pasted token passes as one: errors name the flag that took it, never the value.
function lookupEnv(name: string, flag: string, fromFiles: Record<string, string>, env: Record<string, string | undefined>): string {
  if (!ENV_VAR_NAME.test(name))
    badUsage(`${flag} takes the name of an environment variable`)

  const value = fromFiles[name] ?? env[name]

  if (value === undefined || value === '')
    fail(`the environment variable ${flag} names is not set`, 1)

  return value
}

// Validates and resolves request headers and secret-safe env-based auth without echoing secret values.
export async function resolveHeaders(inputs: AuthInputs): Promise<ResolvedHeaders> {
  const headers: Record<string, string> = {}
  const secrets: string[] = []
  const env = inputs.env ?? process.env

  // Validate syntax before touching the filesystem or env.
  const literalHeaders = (inputs.headers ?? []).map((entry) => {
    const at = entry.indexOf(':')
    const name = entry.slice(0, at).trim()

    if (at < 1 || !HEADER_NAME.test(name))
      badUsage('-H takes "Name: value"')

    return [name, entry.slice(at + 1).trimStart()] as const
  })

  const envHeaders = (inputs.headerEnv ?? []).map((entry) => {
    const at = entry.indexOf(':')
    const name = entry.slice(0, at).trim()
    const varName = entry.slice(at + 1).trim()

    if (at < 1 || !HEADER_NAME.test(name) || !ENV_VAR_NAME.test(varName))
      badUsage('--header-env takes "Name:VAR"')

    return [name, varName] as const
  })

  if (inputs.bearerEnv !== undefined && !ENV_VAR_NAME.test(inputs.bearerEnv.trim()))
    badUsage('--bearer-env takes the name of an environment variable')

  let basicPair: [string, string] | undefined

  if (inputs.basicEnv !== undefined) {
    const at = inputs.basicEnv.indexOf(':')
    const userVar = inputs.basicEnv.slice(0, at).trim()
    const passVar = inputs.basicEnv.slice(at + 1).trim()

    if (at < 1 || !ENV_VAR_NAME.test(userVar) || !ENV_VAR_NAME.test(passVar))
      badUsage('--basic-env takes "USER_VAR:PASS_VAR"')

    basicPair = [userVar, passVar]
  }

  if (inputs.bearerEnv !== undefined && basicPair !== undefined)
    badUsage('--bearer-env cannot be used with --basic-env')

  const fromFiles = await loadEnvFiles(inputs.envFiles ?? [])

  for (const [name, value] of literalHeaders) {
    headers[name] = value

    if (isSecretName(name) && value !== '')
      secrets.push(value)
  }

  for (const [name, varName] of envHeaders) {
    const value = lookupEnv(varName, '--header-env', fromFiles, env)

    headers[name] = value

    if ((isSecretName(name) || isSecretName(varName)) && value !== '')
      secrets.push(value)
  }

  if (inputs.bearerEnv !== undefined) {
    const token = lookupEnv(inputs.bearerEnv.trim(), '--bearer-env', fromFiles, env)

    headers.Authorization = `Bearer ${token}`
    secrets.push(token)
  }

  if (basicPair !== undefined) {
    const [userVar, passVar] = basicPair
    const user = lookupEnv(userVar, '--basic-env', fromFiles, env)
    const pass = lookupEnv(passVar, '--basic-env', fromFiles, env)
    const encoded = Buffer.from(`${user}:${pass}`).toString('base64')

    headers.Authorization = `Basic ${encoded}`
    secrets.push(pass, encoded)
  }

  return { headers, secrets }
}

// Redacts exact known secrets and any token/key shapes recognised by cli-kit.
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = maskText(text)

  for (const secret of secrets) {
    if (secret.length >= 4 && out.includes(secret))
      out = out.replaceAll(secret, MASK)
  }

  return out
}

// Masks a header value by its name and against any injected request secrets.
export function redactHeader(name: string, value: string, secrets: readonly string[] = []): string {
  if (value === '')
    return value

  return isSecretName(name) ? MASK : redactText(maskValue(name, value), secrets)
}

// Recursively masks secret fields and secret-shaped strings inside parsed JSON values; `secret` marks everything below a secret-named key.
export function redactJson(value: unknown, secrets: readonly string[] = [], secret = false): unknown {
  if (typeof value === 'string')
    return secret && value !== '' ? MASK : redactText(value, secrets)

  if (Array.isArray(value))
    return value.map(item => redactJson(item, secrets, secret))

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}

    for (const [key, item] of Object.entries(value))
      out[key] = redactJson(item, secrets, secret || isSecretName(key))

    return out
  }

  return secret && value !== null ? MASK : value
}

export function buildUrl(input: string, queries: readonly string[] = [], protocols: readonly string[] = ['http:', 'https:']): URL {
  let url: URL

  try {
    url = new URL(input)
  }
  catch {
    badUsage('not a valid URL')
  }

  if (!protocols.includes(url.protocol) || url.hostname === '')
    badUsage(`URL must use ${protocols.map(protocol => `${protocol}//`).join(' or ')} and name a host`)

  for (const entry of queries) {
    const at = entry.indexOf('=')

    if (at < 1)
      badUsage('-q takes "key=value"')

    url.searchParams.append(entry.slice(0, at), entry.slice(at + 1))
  }

  return url
}

export function maskUrl(url: URL | string, secrets: readonly string[] = []): string {
  const copy = new URL(typeof url === 'string' ? url : url.href)

  if (copy.username !== '')
    copy.username = MASK

  if (copy.password !== '')
    copy.password = MASK

  if (copy.search !== '') {
    const params = new URLSearchParams()

    for (const [key, value] of copy.searchParams)
      params.append(key, isSecretName(key) ? MASK : redactText(value, secrets))

    copy.search = params.toString()
  }

  return copy.href
}

const URL_IN_TEXT = /[a-z][a-z\d+.-]*:\/\/[^\s'"<>)]+/gi

// Masks every URL inside a message, so an error quoting one never prints its credentials or query values.
export function redactUrls(text: string, secrets: readonly string[] = []): string {
  return text.replaceAll(URL_IN_TEXT, (match) => {
    try {
      return maskUrl(match, secrets)
    }
    catch {
      return match
    }
  })
}

// An error message from fetch or a socket, with its URLs and secrets masked.
export function redactError(error: unknown, secrets: readonly string[] = []): string {
  return redactText(redactUrls(error instanceof Error ? error.message : String(error), secrets), secrets)
}
