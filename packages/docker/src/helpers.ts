import type { Redactor } from '@kaynooo/cli-env/redactor'
import { badUsage } from '@kaynooo/cli-kit'
import { allServices, key } from './stack'

/** Completion candidates for compose services discovered from the current directory. */
export async function serviceCandidates(): Promise<[string, string][]> {
  try {
    return (await allServices()).map(service => [key(service), service.state])
  }
  catch {
    return []
  }
}

/** Compiles an optional case-insensitive `--grep` regex, throwing a usage error when invalid. */
export function compileGrep(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined)
    return undefined

  try {
    return new RegExp(pattern, 'i')
  }
  catch {
    return badUsage(`--grep takes a regex, ${pattern} is not one`)
  }
}

/** Returns the string when non-empty, else undefined. */
export function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

/** Streams a child stdout/stderr through an optional secret redactor and optional line regex filter. */
export async function streamFiltered(
  stream: ReadableStream<Uint8Array>,
  out: NodeJS.WriteStream,
  redactor: Redactor | undefined,
  grep?: RegExp | undefined,
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''

  const emitChunk = (text: string) => {
    const clean = redactor === undefined ? text : redactor.push(text)

    if (grep === undefined) {
      if (clean !== '')
        out.write(clean)

      return
    }

    pending += clean
    const lines = pending.split('\n')

    pending = lines.pop() ?? ''

    for (const line of lines) {
      if (grep.test(line))
        out.write(`${line}\n`)
    }
  }

  for await (const chunk of stream)
    emitChunk(decoder.decode(chunk, { stream: true }))

  emitChunk(decoder.decode())

  const tail = redactor === undefined ? '' : redactor.end()

  if (grep === undefined) {
    if (tail !== '')
      out.write(tail)

    return
  }

  const last = pending + tail

  if (last !== '' && grep.test(last))
    out.write(last.endsWith('\n') ? last : `${last}\n`)
}
