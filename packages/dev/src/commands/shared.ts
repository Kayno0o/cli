import process from 'node:process'
import { badUsage, fail, isInteractive, isStdinPiped, paint } from '@kaynooo/cli-kit'
import { input } from '@kaynooo/cli-kit/prompt'

export const TRAILING_NEWLINE = /\r?\n$/

export const ZONE_OPTION = { type: 'string', description: 'the IANA zone of the local dates, such as Europe/Paris (default: this host\'s)' } as const
export const COUNT_OPTION = { type: 'string', short: 'n', description: 'how many to print (default 1)' } as const

// Runs a pure function, ending the command with exit 1 and its message when the input is not what it reads.
export function reading<T>(read: () => T): T {
  try {
    return read()
  }
  catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 1)
  }
}

export function zoneOf(zone: string | undefined): string | undefined {
  if (zone === undefined)
    return undefined

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0)
  }
  catch {
    badUsage(`--zone takes an IANA zone such as Europe/Paris, not ${zone}`)
  }

  return zone
}

export async function textInput(argument: string | undefined, what: string): Promise<string> {
  if (argument !== undefined)
    return argument

  return !isStdinPiped() ? fail(`give ${what} as an argument or pipe it on stdin`, 2) : Bun.stdin.text()
}

// A secret kept out of the command line: asked for masked on a terminal, read from stdin otherwise.
export async function secretInput(what: string): Promise<string> {
  if (isInteractive())
    return await input(what, { mask: true, hint: `pipe ${what} on stdin` }) ?? fail('cancelled', 130)

  return (await textInput(undefined, what)).replace(TRAILING_NEWLINE, '')
}

export async function bytesInput(argument: string | undefined, what: string): Promise<Uint8Array> {
  if (argument !== undefined)
    return new TextEncoder().encode(argument)

  if (!isStdinPiped())
    return fail(`give ${what} as an argument or pipe it on stdin`, 2)

  return new Uint8Array(await Bun.stdin.arrayBuffer())
}

export function printRows(rows: [label: string, value: string][]): void {
  const { cyan } = paint(process.stdout)
  const width = Math.max(...rows.map(([label]) => label.length))

  for (const [label, value] of rows)
    console.log(`${cyan(label.padEnd(width))}  ${value}`)
}
