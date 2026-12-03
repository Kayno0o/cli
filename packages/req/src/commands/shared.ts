import type { Options } from '@kaynooo/cli-kit'
import { badUsage, duration } from '@kaynooo/cli-kit'
import { DEFAULT_TIMEOUT_MS } from '../http'

export const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

export const SHARED_AUTH_OPTIONS = {
  'header': { type: 'string', short: 'H', multiple: true, description: 'request header as "Name: value", repeatable' },
  'header-env': { type: 'string', multiple: true, description: 'header from env as "Name:VAR" (never prints value), repeatable' },
  'bearer-env': { type: 'string', description: 'Authorization: Bearer from env variable VAR' },
  'basic-env': { type: 'string', description: 'Authorization: Basic from env variables USER_VAR:PASS_VAR' },
  'env-file': { type: 'string', multiple: true, description: 'load env variables from a .env file without mutating process.env, repeatable' },
  'query': { type: 'string', short: 'q', multiple: true, description: 'append query parameter as "key=value", repeatable' },
  'insecure': { type: 'boolean', short: 'k', description: 'skip TLS certificate verification' },
} as const satisfies Options

export function parseTimeout(value: string | undefined, fallback = DEFAULT_TIMEOUT_MS): number {
  return duration(value, 'timeout', fallback, 's')
}

export function parseRegex(pattern: string | undefined, name: string): RegExp | undefined {
  if (pattern === undefined)
    return undefined

  try {
    return new RegExp(pattern)
  }
  catch (error) {
    badUsage(`--${name} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function parseMethod(input: string): string {
  const upper = input.toUpperCase()

  if (!HTTP_METHODS.has(upper))
    badUsage(`unsupported HTTP method ${input} (expected ${[...HTTP_METHODS].join(', ')})`)

  return upper
}
