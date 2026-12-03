// Parts of a name that make it secret wherever they sit in it (`DB_PASSWORD`, `PGPASSWORD`, `clientSecret`).
const SECRET_PART = /token|secret|passw|passphrase|credential|private|dsn|apikey|accesskey|authorization|sess(?:ion)?id|connectionstring|key$/i
// Whole words of a name that make it secret (`DB_PASS`, `SMTP_PWD`, `encryptionKey`, `session_id`), so `author` or `keyword` stay plain.
const SECRET_WORDS = new Set(['key', 'pass', 'pwd', 'auth', 'salt', 'cookie', 'session', 'jwt', 'ssn', 'iban', 'card', 'cvv', 'otp'])
const WORD_BREAKS = /[^a-zA-Z\d]+|(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/
// Words ending in `pass` that hold none (`PGPASS` and `DBPASS` do).
const NOT_PASSWORDS = new Set(['compass', 'encompass', 'bypass', 'overpass', 'underpass', 'surpass', 'trespass'])
// Plain key names whose values often carry comma-separated `user:password` pairs (`GMAIL_ACCOUNTS`, `SMTP_LOGINS`).
const ACCOUNT_WORDS = new Set(['account', 'accounts', 'login', 'logins'])
const DIGITS = /^\d+$/

function isSecretWord(word: string): boolean {
  const lower = word.toLowerCase()

  return SECRET_WORDS.has(lower) || (lower.endsWith('pass') && !NOT_PASSWORDS.has(lower))
}

// True for the name of a variable, a column or a JSON key that holds a secret, by one definition shared by ev and db.
export function isSecretName(name: string): boolean {
  return SECRET_PART.test(name) || name.split(WORD_BREAKS).some(isSecretWord)
}

// True for a plain-named key that holds account or login entries (`GMAIL_ACCOUNTS`, `SMTP_LOGINS`, `gmail.accounts.0`), not a setting like `LOGIN_URL` or `ACCOUNT_ID`.
export function isAccountPairName(name: string): boolean {
  const last = name.split(WORD_BREAKS).findLast(word => word !== '' && !DIGITS.test(word))

  return last !== undefined && ACCOUNT_WORDS.has(last.toLowerCase())
}

export const MASK = '***'

// Shapes of a secret that give themselves away whatever holds them: PEM private keys, URL passwords, known token prefixes, JWTs, AWS keys, Bearer tokens, and long mixed-case opaque tokens.
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g
const URL_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)[^\s'"@]{1,1024}@/gi
const TOKEN = /\b(?:gh[pousr]_|github_pat_|gl(?:pat|rt|dt|ptt)-|sk-|x(?:ox[abprs]|app)-|npm_|[sr]k_(?:live|test)_|whsec_|hf_)[\w-]{10,}|\bAIza[\w-]{20,}|\bSG\.[\w-]{16,}\.[\w-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b[Bb]earer\s+[\w.~+/=-]{16,}/g
// Long opaque tokens require genuine mixed case (uppercase, lowercase, and a digit) without `/i`, and exclude UUIDs and hex-only hashes (git SHAs, Docker container IDs).
const OPAQUE = /(?<![\w-])(?=[\w-]{32,}(?![\w-]))(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]+/g
const UUID_OR_HEX = /^(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]+)$/i

const MIN_CREDENTIAL_LENGTH = 4
// A 16-letter Gmail app password in four space-separated groups of four uniform-case letters.
const GMAIL_APP_PASSWORD_EXACT = /^(?:[a-z]{4}(?: [a-z]{4}){3}|[A-Z]{4}(?: [A-Z]{4}){3})$/
const PLAIN_PAIR_VALUE = /^(?:true|false|null|none|nil|yes|no|on|off|undefined)$/i
const PLACEHOLDER_PREFIX = /^[$%{<(*/]/
const PORT_OR_PORT_PATH = /^\d{1,5}(?:\/.*)?$/
// An SSH/SCP/git path after `user@host:` (`org/repo.git`, `~/app`, `./dir`), not a password.
const SCP_PATH = /^(?:(?:~|\.\.?)\/[\w./-]*|[\w.-]+\/[\w./-]+)$/
const TRANSFER_COMMAND = /(?:^|[\s;&|(])(?:scp|rsync|sftp)\s/
const PAIR_USER = /^[a-z0-9][\w.%+-]*(?:@[a-z0-9-]+(?:\.[a-z0-9-]+)+)?$/i
const LEADING_SPACE = /^\s/
// An email followed directly by `:` and a password (a spaced 16-letter Gmail app password or a single non-space token).
const EMAIL_PASSWORD = /(?<![\w.%+/-])[A-Za-z0-9][\w.%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+:((?:[a-z]{4}(?: [a-z]{4}){3}|[A-Z]{4}(?: [A-Z]{4}){3})(?=$|[\s,"';)\]}>])|[^\s,"';)\]}>]{4,})/dg
// Any `user:<16-letter spaced Gmail app password>` pair (`alice:abcd efgh ijkl mnop`).
const USER_APP_PASSWORD = /(?<![\w.%+/-])[A-Za-z0-9][\w.%+-]*:([a-z]{4}(?: [a-z]{4}){3}|[A-Z]{4}(?: [A-Z]{4}){3})(?=$|[\s,"';)\]}>])/dg

function isNonSecretPairValue(value: string): boolean {
  return PLACEHOLDER_PREFIX.test(value) || PLAIN_PAIR_VALUE.test(value) || PORT_OR_PORT_PATH.test(value) || SCP_PATH.test(value)
}

function mergeSpans(spans: [number, number][]): [number, number][] {
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])

  const kept: [number, number][] = []

  for (const span of spans) {
    if (span[0] >= (kept.at(-1)?.[1] ?? 0))
      kept.push(span)
  }

  return kept
}

function maskSpans(text: string, spans: [number, number][]): string {
  if (spans.length === 0)
    return text

  let out = ''
  let at = 0

  for (const [start, end] of spans) {
    out += text.slice(at, start) + MASK
    at = end
  }

  return out + text.slice(at)
}

export function isGmailAppPassword(value: string): boolean {
  return GMAIL_APP_PASSWORD_EXACT.test(value)
}

// Password spans of comma-separated `user:password` pairs (`me@example.com:pass,other@example.com:pass2`).
export function credentialPairSpans(value: string, offset = 0): [start: number, end: number][] {
  const spans: [number, number][] = []
  let at = 0

  for (const part of value.split(',')) {
    const trimmedStart = part.length - part.trimStart().length
    const trimmed = part.trim()
    const colon = trimmed.indexOf(':')

    if (colon > 0 && colon < trimmed.length - 1) {
      const user = trimmed.slice(0, colon)
      const password = trimmed.slice(colon + 1)

      if (PAIR_USER.test(user) && !LEADING_SPACE.test(password) && password.length >= MIN_CREDENTIAL_LENGTH && !isNonSecretPairValue(password)) {
        const start = offset + at + trimmedStart + colon + 1

        spans.push([start, start + password.length])
      }
    }

    at += part.length + 1
  }

  return spans
}

// A file transfer command earlier on the line, whose `user@host:name` names a remote path, not a password.
function followsTransferCommand(text: string, at: number): boolean {
  return TRANSFER_COMMAND.test(text.slice(text.lastIndexOf('\n', at) + 1, at))
}

// Password spans of inline `email:password` and `user:<spaced Gmail app password>` pairs in arbitrary text.
export function inlineCredentialSpans(text: string): [start: number, end: number][] {
  const spans: [number, number][] = []

  for (const pattern of [EMAIL_PASSWORD, USER_APP_PASSWORD]) {
    for (const match of text.matchAll(pattern)) {
      const [start, end] = match.indices?.[1] ?? []

      if (start === undefined || end === undefined)
        continue

      const password = text.slice(start, end)

      if (!isNonSecretPairValue(password) && !followsTransferCommand(text, match.index))
        spans.push([start, end])
    }
  }

  return mergeSpans(spans)
}

// A value with whatever looks like a secret inside it replaced.
export function maskText(value: string): string {
  const masked = value
    .replace(PEM, MASK)
    .replace(URL_PASSWORD, `$1${MASK}@`)
    .replace(TOKEN, MASK)
    .replace(OPAQUE, match => UUID_OR_HEX.test(match) ? match : MASK)

  return maskSpans(masked, inlineCredentialSpans(masked))
}

// A value under its variable name: all of it when the name says secret or it is a Gmail app password, else the secrets inside it.
export function maskValue(name: string, value: string): string {
  if (value === '')
    return value

  if (isSecretName(name) || isGmailAppPassword(value))
    return MASK

  const base = isAccountPairName(name) ? maskSpans(value, credentialPairSpans(value)) : value

  return maskText(base)
}

export function maskEnviron(entries: [string, string][]): [string, string][] {
  return entries.map(([name, value]) => [name, maskValue(name, value)])
}
