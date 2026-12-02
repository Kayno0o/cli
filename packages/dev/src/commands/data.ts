import type { ExitRow } from '@kaynooo/cli-kit'
import type { Encoding } from '../encode'
import { badUsage, fail, jsonOption, oneOf, parse, printJson, wholeNumber } from '@kaynooo/cli-kit'
import { CONVERT_FORMATS, formatStructured, normalizeFormat, parseStructured } from '../convert'
import { decodeValue, encodeValue, ENCODINGS } from '../encode'
import { hexId, monotonic, nextUlid, nextUuidV7, ulid, uuidV4, uuidV7 } from '../ids'
import { bytesInput, COUNT_OPTION, reading, textInput } from './shared'

const ID_KINDS = ['uuid', 'v7', 'ulid', 'hex'] as const

type IdKind = (typeof ID_KINDS)[number]

const ID_USAGE = `dev id [uuid|v7|ulid|hex] [-n <count>] [--bytes <n>]: mint random or time-ordered identifiers

Defaults to uuid (version 4). v7 and ulid are time-ordered and monotonic within a batch; hex prints random lowercase hex (16 bytes by default, override with --bytes).`

const ID_EXITS: ExitRow[] = [[0, 'it printed them'], [2, 'a usage error']]

export function id(args: string[]): number {
  const { values, positionals } = parse(args, ID_USAGE, {
    n: COUNT_OPTION,
    bytes: { type: 'string', description: 'byte length for hex IDs (default 16)' },
    json: jsonOption('["id"]'),
  }, {
    exits: ID_EXITS,
    positionals: ['[kind]'],
    candidates: { '[kind]': () => [...ID_KINDS] },
    replaces: 'uuidgen, python uuid, ulid packages and openssl rand -hex',
    examples: ['dev id', ['dev id v7 -n 5', 'five time-ordered UUID v7s'], ['dev id ulid -n 3', 'three ULIDs'], ['dev id hex --bytes 8', 'a 16-char hex ID']],
  })
  const kind: IdKind = oneOf(positionals[0] ?? 'uuid', '<kind>', ID_KINDS)
  const count = wholeNumber(values.n, 'n', 1)
  const bytes = wholeNumber(values.bytes, 'bytes', 16)

  if (values.bytes !== undefined && kind !== 'hex')
    badUsage('--bytes only goes with hex')

  let ids: string[]

  if (kind === 'uuid')
    ids = Array.from({ length: count }, uuidV4)
  else if (kind === 'v7')
    ids = monotonic(count, now => uuidV7(now), nextUuidV7)
  else if (kind === 'ulid')
    ids = monotonic(count, now => ulid(now), nextUlid)
  else
    ids = Array.from({ length: count }, () => hexId(bytes))

  if (values.json === true)
    printJson(ids)
  else
    console.log(ids.join('\n'))

  return 0
}

const ENC_USAGE = `dev enc <b64|b64url|hex|url|html> [text]: encodes the argument or stdin as base64, base64url, hex, URL-encoded or HTML-escaped text

Stdin is encoded verbatim (a trailing newline is included, as base64 does).`

const ENC_EXITS: ExitRow[] = [[0, 'it printed the encoded text'], [2, 'a usage error']]

export async function enc(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, ENC_USAGE, { json: jsonOption('{encoding, input, output}') }, {
    exits: ENC_EXITS,
    positionals: ['<encoding>', '[text]'],
    candidates: { '<encoding>': () => [...ENCODINGS] },
    replaces: 'base64, xxd -p, python urllib.parse.quote and html.escape',
    examples: ['dev enc b64 hello', 'dev enc b64url hello', 'dev enc hex hello', 'dev enc url "a b&c"', 'dev enc html "<a>"'],
  })
  const encoding: Encoding = oneOf(positionals[0] ?? '', '<encoding>', ENCODINGS)
  const raw = await bytesInput(positionals[1], 'the text')
  const output = encodeValue(encoding, raw)

  if (values.json === true)
    printJson({ encoding, input: new TextDecoder().decode(raw), output })
  else
    console.log(output)

  return 0
}

const DEC_USAGE = `dev dec <b64|b64url|hex|url|html> [text]: decodes base64, base64url, hex, URL-encoded or HTML-escaped text

Binary encodings (b64, b64url, hex) write the raw decoded bytes on stdout; text encodings (url, html) write the decoded UTF-8 text.`

const DEC_EXITS: ExitRow[] = [[0, 'it printed the decoded output'], [1, 'the input is not valid for that encoding'], [2, 'a usage error']]

export async function dec(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DEC_USAGE, { json: jsonOption('{encoding, input, output}') }, {
    exits: DEC_EXITS,
    positionals: ['<encoding>', '[text]'],
    candidates: { '<encoding>': () => [...ENCODINGS] },
    replaces: 'base64 -d, xxd -r -p, python urllib.parse.unquote and html.unescape',
    examples: ['dev dec b64 aGVsbG8=', 'dev dec hex 68656c6c6f', 'dev dec url "a%20b%26c"', 'dev dec html "&lt;a&gt;"'],
  })
  const encoding: Encoding = oneOf(positionals[0] ?? '', '<encoding>', ENCODINGS)
  const raw = await bytesInput(positionals[1], 'the text')
  const inputText = new TextDecoder().decode(raw)
  const output = reading(() => decodeValue(encoding, inputText))

  if (values.json === true)
    printJson({ encoding, input: inputText, output: new TextDecoder().decode(output) })
  else
    await Bun.write(Bun.stdout, output)

  return 0
}

const CONVERT_USAGE = `dev convert <from> <to> [file]: converts structured data between json, yaml and toml

Reads [file] (or - / piped stdin). Accepts yml as an alias for yaml and JSONC comments when reading json.`

const CONVERT_EXITS: ExitRow[] = [[0, 'it printed the converted document'], [1, 'the input could not be parsed or represented in the target format'], [2, 'a usage error']]

export async function convertCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, CONVERT_USAGE, {
    compact: { type: 'boolean', description: 'single-line output when converting to json' },
    json: jsonOption('{from, to, output}'),
  }, {
    exits: CONVERT_EXITS,
    positionals: ['<from>', '<to>', '[file]'],
    candidates: { '<from>': () => [...CONVERT_FORMATS], '<to>': () => [...CONVERT_FORMATS] },
    replaces: 'yq, dasel and one-off python scripts to convert JSON, YAML and TOML',
    examples: ['dev convert yaml json config.yml', 'dev convert json toml package.json', 'cat Cargo.toml | dev convert toml json'],
  })
  const from = normalizeFormat(positionals[0] ?? '') ?? badUsage(`<from> takes one of ${CONVERT_FORMATS.join(', ')}, not ${positionals[0]}`)
  const to = normalizeFormat(positionals[1] ?? '') ?? badUsage(`<to> takes one of ${CONVERT_FORMATS.join(', ')}, not ${positionals[1]}`)
  const file = positionals[2]
  let raw: string

  if (file === undefined || file === '-') {
    raw = await textInput(undefined, 'the input')
  }
  else {
    const source = Bun.file(file)

    if (!await source.exists())
      return fail(`no file ${file}`, 1)

    raw = await source.text()
  }

  const output = reading(() => formatStructured(to, parseStructured(from, raw), values.compact === true))

  if (values.json === true)
    printJson({ from, to, output })
  else
    console.log(output)

  return 0
}
