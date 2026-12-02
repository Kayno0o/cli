import { isIP } from 'node:net'
import { badUsage } from '@kaynooo/cli-kit'

export const LABEL_WIDTH = 13
export const BRACKETS = /^\[|\]$/g

const HEADER_LINE = /^[\w!#$%&'*+.^`|~-]+:/

export function resolvesOf(entries: readonly string[]): Map<string, string> {
  const resolve = new Map<string, string>()

  for (const entry of entries) {
    const at = entry.indexOf(':')
    const address = entry.slice(at + 1).replace(BRACKETS, '')

    if (at < 1 || isIP(address) === 0)
      badUsage(`--resolve takes host:ip, not ${entry}`)

    resolve.set(entry.slice(0, at).toLowerCase(), address)
  }

  return resolve
}

export function validateHeaders(headers: readonly string[]): void {
  for (const header of headers) {
    if (!HEADER_LINE.test(header))
      badUsage(`-H takes "Name: value", not ${header}`)
  }
}

export function ms(value: number): string {
  return `${value}ms`
}
