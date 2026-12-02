// Parts of a name that make it secret wherever they sit in it (`DB_PASSWORD`, `PGPASSWORD`, `clientSecret`).
const SECRET_PART = /token|secret|passw|passphrase|credential|private|dsn|apikey|accesskey|authorization|sess(?:ion)?id|connectionstring|key$/i
// Whole words of a name that make it secret (`DB_PASS`, `SMTP_PWD`, `encryptionKey`, `session_id`), so `author` or `keyword` stay plain.
const SECRET_WORDS = new Set(['key', 'pass', 'pwd', 'auth', 'salt', 'cookie', 'session', 'jwt', 'ssn', 'iban', 'card', 'cvv', 'otp'])
const WORD_BREAKS = /[^a-zA-Z\d]+|(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/
// Words ending in `pass` that hold none (`PGPASS` and `DBPASS` do).
const NOT_PASSWORDS = new Set(['compass', 'encompass', 'bypass', 'overpass', 'underpass', 'surpass', 'trespass'])

function isSecretWord(word: string): boolean {
  const lower = word.toLowerCase()

  return SECRET_WORDS.has(lower) || (lower.endsWith('pass') && !NOT_PASSWORDS.has(lower))
}

// True for the name of a variable, a column or a JSON key that holds a secret, by one definition shared by ev and db.
export function isSecretName(name: string): boolean {
  return SECRET_PART.test(name) || name.split(WORD_BREAKS).some(isSecretWord)
}

export const MASK = '***'

// Shapes of a secret that give themselves away whatever holds them: PEM private keys, URL passwords, known token prefixes, JWTs, AWS keys, Bearer tokens, and long mixed-case opaque tokens.
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g
const URL_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:)[^\s'"@]{1,1024}@/gi
const TOKEN = /\b(?:gh[pousr]_|github_pat_|gl(?:pat|rt|dt|ptt)-|sk-|x(?:ox[abprs]|app)-|npm_|[sr]k_(?:live|test)_|whsec_|hf_)[\w-]{10,}|\bAIza[\w-]{20,}|\bSG\.[\w-]{16,}\.[\w-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b[Bb]earer\s+[\w.~+/=-]{16,}/g
// Long opaque tokens require genuine mixed case (uppercase, lowercase, and a digit) without `/i`, and exclude UUIDs and hex-only hashes (git SHAs, Docker container IDs).
const OPAQUE = /(?<![\w-])(?=[\w-]{32,}(?![\w-]))(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]+/g
const UUID_OR_HEX = /^(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]+)$/i

// A value with whatever looks like a secret inside it replaced.
export function maskText(value: string): string {
  return value
    .replace(PEM, MASK)
    .replace(URL_PASSWORD, `$1${MASK}@`)
    .replace(TOKEN, MASK)
    .replace(OPAQUE, match => UUID_OR_HEX.test(match) ? match : MASK)
}

// A value under its variable name: all of it when the name says secret, else the secrets inside it.
export function maskValue(name: string, value: string): string {
  if (value === '')
    return value

  return isSecretName(name) ? MASK : maskText(value)
}

export function maskEnviron(entries: [string, string][]): [string, string][] {
  return entries.map(([name, value]) => [name, maskValue(name, value)])
}
