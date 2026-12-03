import type { ExitRow } from '@kaynooo/cli-kit'
import type { CertInfo } from '../cert'
import type { Algorithm } from '../hash'
import type { HmacAlgorithm, HmacEncoding } from '../hmac'
import type { Format } from '../password'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { badUsage, copyOption, copyText, fail, isInteractive, jsonOption, oneOf, paint, parse, printJson, wholeNumber, writeErr } from '@kaynooo/cli-kit'
import { inspectPemChain } from '../cert'
import { ALGORITHMS, hashHex, hashStream } from '../hash'
import { computeHmac, HMAC_ALGORITHMS, HMAC_ENCODINGS, verifyHmac } from '../hmac'
import { claimTimes, decodeJwt, JWT_ALGORITHMS, signJwt, verifyJwt } from '../jwt'
import { BCRYPT_MAX_BYTES, bcryptHash, DEFAULT_LENGTH, FORMATS, generatePassword } from '../password'
import { parseDuration } from '../time'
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

const JWT_USAGE = `dev jwt [token] [--verify|--sign [json-payload]]: decode, verify or sign a JWT

Without --verify or --sign, decodes the header and payload with iat, nbf and exp as local and UTC dates without verifying the signature. The token is the argument, piped stdin, or asked for masked on a terminal; a leading "Bearer " is ignored.
With --verify, checks HS256/HS384/HS512 signatures in constant time along with exp and nbf claims.
With --sign [json-payload], mints a signed JWT from the JSON payload argument or stdin.`

const JWT_EXITS: ExitRow[] = [
  [0, 'it decoded, verified or signed the token'],
  [1, 'invalid token (decode), verification failed (signature, exp, nbf, alg) or secret source unreadable'],
  [2, 'a usage error or malformed input'],
  [130, 'the prompt was cancelled'],
]

const JWT_OPTIONS = {
  'verify': { type: 'boolean', conflicts: ['sign', 'alg', 'exp'], description: 'verify an HS256/HS384/HS512 signature and exp/nbf claims' },
  'sign': { type: 'string', optional: { bare: '', accepts: STDIN_OR_VALUE }, conflicts: ['verify'], description: 'sign a JSON object payload (argument or stdin when omitted) into a JWT' },
  'alg': { type: 'string', choices: JWT_ALGORITHMS, description: 'HMAC algorithm for --sign (default HS256)' },
  'exp': { type: 'string', description: 'expiry duration from now for --sign, e.g. 60s, 30m, 1h or 7d' },
  'secret': { type: 'string', conflicts: ['secret-env', 'secret-file'], description: 'HMAC secret for --verify or --sign, visible in ps: prefer --secret-env or --secret-file ("-" prompts or reads stdin)' },
  'secret-env': { type: 'string', conflicts: ['secret', 'secret-file'], description: 'read the HMAC secret from this environment variable' },
  'secret-file': { type: 'string', conflicts: ['secret', 'secret-env'], description: 'read the HMAC secret from this file' },
  'zone': ZONE_OPTION,
  'json': jsonOption('{header, payload, claims, signatureBytes}, with --verify {valid, algorithm, signatureValid, expired, notYetValid, reason?, header, payload, claims, signatureBytes}, or with --sign {token, algorithm, header, payload, claims}'),
} as const

interface SecretFlags {
  'secret'?: string | undefined
  'secret-env'?: string | undefined
  'secret-file'?: string | undefined
}

async function loadJwtSecret(flags: SecretFlags, stdinTakenByInput: boolean): Promise<string> {
  const secret = await readJwtSecret(flags, stdinTakenByInput)

  if (secret === '')
    badUsage('the secret is empty; an empty HMAC key signs and verifies anything')

  return secret
}

async function readJwtSecret(flags: SecretFlags, stdinTakenByInput: boolean): Promise<string> {
  const secretEnv = flags['secret-env']

  if (secretEnv !== undefined)
    return process.env[secretEnv] ?? fail(`environment variable ${secretEnv} is not set`, 1)

  const secretFile = flags['secret-file']

  if (secretFile !== undefined) {
    const source = Bun.file(secretFile)

    if (!await source.exists())
      return fail(`no file ${secretFile}`, 1)

    return (await source.text()).replace(TRAILING_NEWLINE, '')
  }

  if (flags.secret !== undefined) {
    if (flags.secret === '-' && stdinTakenByInput && !isInteractive())
      badUsage('cannot read both input and secret from stdin; pass --secret-env or --secret-file')

    return flags.secret === '-' ? secretInput('the secret') : flags.secret
  }

  badUsage('give a secret with --secret, --secret-env or --secret-file')
}

export async function jwt(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, JWT_USAGE, JWT_OPTIONS, {
    exits: JWT_EXITS,
    positionals: ['[token]'],
    replaces: 'pasting a token into jwt.io or decoding/signing JWTs with ad-hoc scripts',
    examples: [
      'dev jwt eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE3MDAwMDAwMDB9.c2ln',
      ['pbpaste | dev jwt --json', 'decode a token for a script'],
      ['dev jwt --sign \'{"sub":"123"}\' --exp 1h --secret mysecret', 'mint an HS256 JWT valid for 1 hour'],
      ['dev jwt <token> --verify --secret-env JWT_SECRET', 'verify signature, exp and nbf claims'],
    ],
  })
  const zone = zoneOf(values.zone)
  const isVerify = values.verify === true
  const isSign = values.sign !== undefined

  if (!isSign && (values.alg !== undefined || values.exp !== undefined))
    badUsage('--alg and --exp only go with --sign')

  if (!isVerify && !isSign && (values.secret !== undefined || values['secret-env'] !== undefined || values['secret-file'] !== undefined))
    badUsage('--secret, --secret-env and --secret-file require --verify or --sign')

  if (isSign) {
    const rawArg = values.sign === '' ? positionals[0] : values.sign

    if (values.sign !== '' && positionals[0] !== undefined)
      badUsage(`unexpected argument ${positionals[0]} with --sign`)

    let expMs: number | undefined

    if (values.exp !== undefined) {
      const parsedDuration = parseDuration(values.exp.trim())

      if (parsedDuration === undefined || parsedDuration < 1000)
        badUsage(`--exp takes a positive duration of at least 1s such as 60s, 30m, 1h or 7d, not ${values.exp}`)

      expMs = parsedDuration
    }

    const readsStdinPayload = rawArg === undefined || rawArg === '-'
    const secret = await loadJwtSecret(values, readsStdinPayload)
    const rawPayload = readsStdinPayload ? await textInput(undefined, 'the JSON payload') : rawArg
    let parsedPayload: unknown

    try {
      parsedPayload = JSON.parse(rawPayload)
    }
    catch {
      badUsage('the payload for --sign must be valid JSON')
    }

    if (typeof parsedPayload !== 'object' || parsedPayload === null || Array.isArray(parsedPayload))
      badUsage('the payload for --sign must be a JSON object')

    const signed = signJwt(parsedPayload as Record<string, unknown>, secret, { alg: values.alg, expMs })

    if (values.json === true) {
      printJson({
        token: signed.token,
        algorithm: signed.algorithm,
        header: signed.header,
        payload: signed.payload,
        claims: claimTimes(signed.payload, Date.now(), zone),
      })

      return 0
    }

    console.log(signed.token)

    return 0
  }

  if (isVerify) {
    const tokenArg = positionals[0]
    const secret = await loadJwtSecret(values, tokenArg === undefined)
    const token = tokenArg ?? await secretInput('the token')
    let result

    try {
      result = verifyJwt(token, secret, { timeZone: zone })
    }
    catch (error) {
      badUsage(error instanceof Error ? error.message : String(error))
    }

    if (values.json === true) {
      printJson(result)

      return result.valid ? 0 : 1
    }

    const { bold, green, red } = paint(process.stdout)

    printRows([
      ['status', result.valid ? green('valid') : red('invalid')],
      ...result.reason === undefined ? [] : [['reason', red(result.reason)] as [string, string]],
      ['algorithm', result.algorithm ?? '(none)'],
    ])
    console.log(`\n${bold('header')}\n${JSON.stringify(result.header, null, 2)}\n\n${bold('payload')}\n${JSON.stringify(result.payload, null, 2)}`)

    if (result.claims.length > 0) {
      console.log('')
      printRows(result.claims.map(({ claim, local, utc, relative }) => [claim, [local, utc, relative].filter(Boolean).join('  ')]))
    }

    return result.valid ? 0 : 1
  }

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
