import type { ExitRow } from '@kaynooo/cli-kit'
import type { CertInfo } from '../cert'
import type { Algorithm } from '../hash'
import type { HmacAlgorithm, HmacEncoding } from '../hmac'
import type { Format } from '../password'
import process from 'node:process'
import { badUsage, copyOption, copyText, fail, isInteractive, jsonOption, oneOf, paint, parse, printJson, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { inspectPemChain } from '../cert'
import { ALGORITHMS, hashHex, hashStream } from '../hash'
import { computeHmac, HMAC_ALGORITHMS, HMAC_ENCODINGS, verifyHmac } from '../hmac'
import { claimTimes, decodeJwt } from '../jwt'
import { BCRYPT_MAX_BYTES, bcryptHash, DEFAULT_LENGTH, FORMATS, generatePassword } from '../password'
import { bytesInput, printRows, reading, secretInput, textInput, TRAILING_NEWLINE, ZONE_OPTION, zoneOf } from './shared'

const MAX_PASSWORD_BYTES = 65_536
// What --bcrypt takes as its value: - or anything that is not another option.
const STDIN_OR_VALUE = /^(?!-.)/

const PASSWORD_USAGE = `dev password [length] [format] [-b|--bcrypt [password]] [--copy]: a random password of <length> bytes (default ${DEFAULT_LENGTH}) as hex, base64 (default) or base64url

Printed on stdout, and copied with --copy. With --bcrypt the bcrypt hash (cost 10) prints, of the password given (- asks for it masked on a terminal, or reads stdin, keeping it out of the shell history) or of a generated one, which prints on stderr and is the one --copy copies. The hash has the $2y$ prefix htpasswd -B writes; a password over 72 bytes, all bcrypt reads, is refused.`

const PASSWORD_EXITS: ExitRow[] = [[0, 'it printed the password or hash'], [2, 'a usage error'], [130, 'the prompt was cancelled']]

const PASSWORD_OPTIONS = {
  bcrypt: { type: 'string', short: 'b', optional: { bare: '', accepts: STDIN_OR_VALUE }, description: 'print the bcrypt hash of the password given, or of a generated one' },
  copy: copyOption('the password, or the hash of a password given'),
  json: jsonOption('{password?, hash?, format, bytes, copied}'),
} as const

const FORMAT_NOTES: Record<Format, string> = { hex: 'hexadecimal', base64: 'base64', base64url: 'url-safe base64' }

export async function password(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, PASSWORD_USAGE, PASSWORD_OPTIONS, {
    exits: PASSWORD_EXITS,
    positionals: ['[length]', '[format]'],
    candidates: { '[length]': () => ['16', '24', '32', '48', '64'], '[format]': () => FORMATS.map((format): [string, string] => [format, FORMAT_NOTES[format]]) },
    replaces: 'openssl rand -base64 32 and htpasswd -bnBC 10 "" <password>',
    examples: ['dev password', ['dev password 16 hex', '16 random bytes as 32 hex characters'], ['dev password --bcrypt -', 'asks for a password and prints the hash to paste into a basic auth file']],
  })
  const bytes = wholeNumber(positionals[0], '<length>', DEFAULT_LENGTH)
  const format = oneOf(positionals[1] ?? 'base64', '<format>', FORMATS)

  if (bytes > MAX_PASSWORD_BYTES)
    badUsage(`<length> takes at most ${MAX_PASSWORD_BYTES}, not ${bytes}`)

  const bcrypt = values.bcrypt === '' ? undefined : values.bcrypt
  const given = bcrypt === '-' ? await secretInput('the password') : bcrypt
  const secret = given ?? generatePassword(bytes, format)

  if (values.bcrypt !== undefined && Buffer.byteLength(secret) > BCRYPT_MAX_BYTES)
    badUsage(`bcrypt takes a password of at most ${BCRYPT_MAX_BYTES} bytes, this one has ${Buffer.byteLength(secret)}${given === undefined ? `: ${bytes} bytes as ${format} is too long, pick a smaller <length>` : ''}`)

  const hash = values.bcrypt === undefined ? undefined : await bcryptHash(secret)
  const copied = values.copy === true && await copyText(given === undefined ? secret : hash ?? secret)

  if (values.json === true) {
    printJson({ ...hash === undefined ? {} : { hash }, ...given === undefined ? { password: secret } : {}, format, bytes, copied })

    return 0
  }

  if (copied)
    writeErr(paint(process.stderr).dim('copied to clipboard'))

  if (hash !== undefined && given === undefined)
    writeErr(secret)

  console.log(hash ?? secret)

  return 0
}

const JWT_USAGE = `dev jwt [token]: the header and payload of a JWT, with iat, nbf and exp as local and UTC dates and how far from now

The token is the argument, what is piped on stdin, or asked for masked on a terminal; a leading "Bearer " is ignored. The signature is not verified.`

const JWT_EXITS: ExitRow[] = [[0, 'it decoded the token'], [1, 'it is not a JWT'], [2, 'a usage error'], [130, 'the prompt was cancelled']]

const JWT_OPTIONS = {
  zone: ZONE_OPTION,
  json: jsonOption('{header, payload, claims: [{claim, epoch, local, utc, relative}], signatureBytes}'),
} as const

export async function jwt(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, JWT_USAGE, JWT_OPTIONS, {
    exits: JWT_EXITS,
    positionals: ['[token]'],
    replaces: 'pasting a token into jwt.io or decoding its segments with base64 and jq',
    examples: ['dev jwt eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE3MDAwMDAwMDB9.c2ln', ['pbpaste | dev jwt --json', 'for a script']],
  })
  const zone = zoneOf(values.zone)
  const token = positionals[0] ?? await secretInput('the token')
  const decoded = reading(() => decodeJwt(token))
  const claims = claimTimes(decoded.payload, Date.now(), zone)

  if (values.json === true) {
    printJson({ header: decoded.header, payload: decoded.payload, claims, signatureBytes: decoded.signatureBytes })

    return 0
  }

  const { bold } = paint(process.stdout)

  console.log(`${bold('header')}\n${JSON.stringify(decoded.header, null, 2)}\n\n${bold('payload')}\n${JSON.stringify(decoded.payload, null, 2)}`)

  if (claims.length > 0) {
    console.log('')
    printRows(claims.map(({ claim, local, utc, relative }) => [claim, [local, utc, relative].filter(Boolean).join('  ')]))
  }

  return 0
}

const HASH_USAGE = `dev hash <sha256|sha1|md5|sha512> [file]: the hex digest of a file, or of "-" / piped stdin`

const HASH_EXITS: ExitRow[] = [[0, 'it printed the digest'], [1, 'the file does not exist'], [2, 'a usage error']]

export async function hash(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, HASH_USAGE, { json: jsonOption('{algorithm, hash, bytes}') }, {
    exits: HASH_EXITS,
    positionals: ['<algorithm>', '[file]'],
    candidates: { '<algorithm>': () => [...ALGORITHMS] },
    replaces: 'sha256sum, sha1sum and md5sum, which print the file name beside the digest',
    examples: ['dev hash sha256 package.json', ['echo -n abc | dev hash sha1', 'the digest of piped text']],
  })
  const algorithm: Algorithm = oneOf(positionals[0] ?? '', '<algorithm>', ALGORITHMS)
  const file = positionals[1]
  let result: { digest: string, bytes: number }

  if (file === undefined || file === '-') {
    const input = await bytesInput(undefined, 'a file')

    result = { digest: hashHex(algorithm, input), bytes: input.length }
  }
  else {
    const source = Bun.file(file)

    if (!await source.exists())
      return fail(`no file ${file}`, 1)

    result = await hashStream(algorithm, source.stream())
  }

  const digest = result.digest

  if (values.json === true)
    printJson({ algorithm, hash: digest, bytes: result.bytes })
  else
    console.log(digest)

  return 0
}

const HMAC_USAGE = `dev hmac <sha256|sha1|sha512> <secret|-> [text]: computes or verifies an HMAC digest

The secret is an argument, "-" (asks masked on a terminal or reads stdin), --secret-env <VAR> or --secret-file <path>. When [text] is omitted, the payload is read from stdin. With --verify <signature>, optional sha256=/sha1=/sha512= prefixes are stripped and the comparison is constant-time.`

const HMAC_EXITS: ExitRow[] = [
  [0, 'it printed the digest or the signature matched'],
  [1, 'the signature did not match, or the secret source could not be read'],
  [2, 'a usage error'],
  [130, 'the prompt was cancelled'],
]

const HMAC_OPTIONS = {
  'encoding': { type: 'string', choices: HMAC_ENCODINGS, description: 'digest encoding (default hex)' },
  'verify': { type: 'string', description: 'verify against an expected signature (constant-time, strips optional alg= prefix)' },
  'secret-env': { type: 'string', conflicts: ['secret-file'], description: 'read the secret from this environment variable' },
  'secret-file': { type: 'string', conflicts: ['secret-env'], description: 'read the secret from this file' },
  'json': jsonOption('{algorithm, encoding, digest} or with --verify {algorithm, encoding, valid, expected, actual}'),
} as const

export async function hmac(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, HMAC_USAGE, HMAC_OPTIONS, {
    exits: HMAC_EXITS,
    positionals: ['<algorithm>', '[secret]', '[text]'],
    candidates: { '<algorithm>': () => [...HMAC_ALGORITHMS] },
    replaces: 'openssl dgst -sha256 -hmac and hand-written webhook signature checks',
    examples: [
      'dev hmac sha256 mysecret "hello"',
      ['echo -n "payload" | dev hmac sha256 --secret-env WEBHOOK_SECRET --verify "sha256=..."', 'verify a GitHub or Forgejo webhook signature'],
      ['dev hmac sha512 - "hello" --encoding base64', 'prompt for the secret and output base64'],
    ],
  })
  const algorithm: HmacAlgorithm = oneOf(positionals[0], '<algorithm>', HMAC_ALGORITHMS)
  const encoding: HmacEncoding = values.encoding ?? 'hex'
  const secretEnv = values['secret-env']
  const secretFile = values['secret-file']
  let secret: string
  let textArg: string | undefined

  if (secretEnv !== undefined) {
    if (positionals[2] !== undefined)
      badUsage('do not pass a secret argument with --secret-env')

    const envValue = process.env[secretEnv]

    if (envValue === undefined)
      return fail(`environment variable ${secretEnv} is not set`, 1)

    secret = envValue
    textArg = positionals[1]
  }
  else if (secretFile !== undefined) {
    if (positionals[2] !== undefined)
      badUsage('do not pass a secret argument with --secret-file')

    const source = Bun.file(secretFile)

    if (!await source.exists())
      return fail(`no file ${secretFile}`, 1)

    secret = (await source.text()).replace(TRAILING_NEWLINE, '')
    textArg = positionals[1]
  }
  else {
    const secretArg = positionals[1]

    if (secretArg === undefined)
      badUsage('give <secret> (or "-", --secret-env, --secret-file)')

    textArg = positionals[2]

    if (secretArg === '-') {
      if (textArg === undefined && !isInteractive())
        badUsage('cannot read both secret and text from stdin; pass [text], --secret-env, or --secret-file')

      secret = await secretInput('the secret')
    }
    else {
      secret = secretArg
    }
  }

  const data = await bytesInput(textArg, 'the text')

  if (values.verify !== undefined) {
    const result = verifyHmac(algorithm, secret, data, values.verify, encoding)

    if (values.json === true) {
      printJson(result)

      return result.valid ? 0 : 1
    }

    const { green, red } = paint(process.stdout)

    if (result.valid) {
      printRows([['status', green('valid')], ['algorithm', algorithm], ['encoding', encoding], ['digest', result.actual]])

      return 0
    }

    printRows([['status', red('invalid')], ['algorithm', algorithm], ['encoding', encoding], ['expected', result.expected], ['actual', result.actual]])

    return 1
  }

  const digest = computeHmac(algorithm, secret, data, encoding)

  if (values.json === true)
    printJson({ algorithm, encoding, digest })
  else
    console.log(digest)

  return 0
}

const CERT_USAGE = `dev cert [file]: inspects one or more PEM X.509 certificates from a file or stdin

Supports certificate chains (multiple PEM blocks). Prints subject, issuer, SANs, validity dates and days left, serial, SHA-256 fingerprint, CA flag and key type.`

const CERT_EXITS: ExitRow[] = [
  [0, 'it inspected the certificate(s)'],
  [1, 'the file does not exist or is not a valid PEM certificate'],
  [2, 'a usage error'],
]

function certRows(certInfo: CertInfo): [string, string][] {
  const { green, red, yellow } = paint(process.stdout)
  let validity: string

  if (certInfo.status === 'expired')
    validity = red(`expired ${Math.abs(certInfo.daysLeft)}d ago`)
  else if (certInfo.status === 'not-yet-valid')
    validity = yellow('not yet valid')
  else if (certInfo.daysLeft <= 30)
    validity = yellow(`valid, ${certInfo.daysLeft}d left`)
  else
    validity = green(`valid, ${certInfo.daysLeft}d left`)

  return [
    ['subject', certInfo.subject],
    ['issuer', certInfo.issuer],
    ...certInfo.sans.length > 0 ? [['sans', certInfo.sans.join(', ')] as [string, string]] : [],
    ['valid from', certInfo.validFrom],
    ['valid to', `${certInfo.validTo}  (${validity})`],
    ['serial', certInfo.serial],
    ['sha256', certInfo.fingerprint256],
    ['ca', certInfo.ca ? 'yes' : 'no'],
    ['key', certInfo.keyType],
  ]
}

export async function cert(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, CERT_USAGE, {
    json: jsonOption('{subject, issuer, sans, validFrom, validTo, daysLeft, status, serial, fingerprint256, ca, keyType} or an array for a chain'),
  }, {
    exits: CERT_EXITS,
    positionals: ['[file]'],
    replaces: 'openssl x509 -in <file> -noout -text',
    examples: ['dev cert fullchain.pem', ['cat server.crt | dev cert --json', 'inspect a piped certificate as JSON']],
  })
  const file = positionals[0]
  let raw: string

  if (file === undefined || file === '-') {
    raw = await textInput(undefined, 'a certificate')
  }
  else {
    const source = Bun.file(file)

    if (!await source.exists())
      return fail(`no file ${file}`, 1)

    raw = await source.text()
  }

  const certs = reading(() => inspectPemChain(raw))

  if (values.json === true) {
    printJson(certs.length === 1 ? certs[0] : certs)

    return 0
  }

  const { bold } = paint(process.stdout)

  for (const [index, item] of certs.entries()) {
    if (certs.length > 1) {
      if (index > 0)
        console.log('')

      console.log(bold(`certificate ${index + 1}/${certs.length}`))
    }

    printRows(certRows(item))
  }

  return 0
}
