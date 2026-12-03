import { basename } from 'node:path'
import process from 'node:process'
import { fail, isSecretName } from '@kaynooo/cli-kit'
import { $ } from 'bun'
import { ENV_FILE } from './files'
import { findSecrets, hint, KEY_MASK, openKeyBody, PEM_END } from './mask'

export interface SecretFinding {
  commit?: string
  file: string
  line: number
  kind: string
  value: string
}

export interface GitAuditResult {
  range: string
  findings: SecretFinding[]
}

interface LineFinding {
  kind: string
  value: string
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)/
// Generic match kinds whose captured values may be placeholders or code env-var lookups.
const PLACEHOLDER_CHECKED_KINDS = new Set(['password', 'URL password', 'Authorization header', 'URL token'])

const PLACEHOLDER_PREFIX = /^[$%{<(*/]/
const BRACKET_PLACEHOLDER = /^\[[^\]\s]+\]$/
const REPEATED_CHAR = /^(.)\1{3,}$/
const ONLY_X = /^x+$/i
const PLACEHOLDER_WORD = /^(?:true|false|null|none|nil|yes|no|on|off|undefined|empty|unset|0|1|change[-_ ]?me|replace[-_ ]?me|fill[-_ ]?me|insert[-_ ]?here|put[-_ ]?here|todo|fixme|tbd|placeholder|example(?:[-_ ].*)?|sample(?:[-_ ].*)?|dummy(?:[-_ ].*)?|fake(?:[-_ ].*)?|test(?:[-_ ]?(?:key|secret|token|pass(?:word)?|value))?|redacted|masked|hidden|secret|password|passwd|token|api[-_ ]?key|my[-_ ]?(?:secret|password|token|api[-_ ]?key)|your[-_ ].+|enter[-_ ].+)$/i
const ENV_REFERENCE = /^(?:process\.env|Bun\.env|import\.meta\.env|Deno\.env|os\.environ|os\.getenv|ENV\[|env\.)/

const DOTENV_ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(\S.*)$/
const SHELL_ENV_ASSIGNMENT = /^[ \t]*(?:export[ \t]+|ENV[ \t]+)?([A-Z][A-Z0-9_]*)=(\S.*)$/
const INLINE_COMMENT = /\s+#.*$/
const AUDIT_SETTING_SUFFIX = /[_.-](?:TTL|FILE|PATH|DIR|NAME|URL|URI|HOST|PORT|DOMAIN|TIMEOUT|EXPIRY|EXPIRES|LIFETIME|LENGTH|ENABLED|DISABLED|ALGORITHM|ALGO|HEADER|PREFIX|SUFFIX|COUNT|MAX|MIN|DRIVER|STORE|PROVIDER|ISSUER|AUDIENCE|TYPE|MODE|FORMAT|SAMESITE|SCOPE|SCOPES|REGION|VERSION|SIZE)$/i
const COUNT_NAME = /(?:^|[_.-])(?:max|min|num)[_.-]|^tokens$/i
const NUMBER = /^\d+$/

// True when a candidate secret value is clearly a placeholder, template, boolean flag, or runtime env lookup.
export function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim()

  if (trimmed === '')
    return true

  return PLACEHOLDER_PREFIX.test(trimmed)
    || BRACKET_PLACEHOLDER.test(trimmed)
    || REPEATED_CHAR.test(trimmed)
    || ONLY_X.test(trimmed)
    || PLACEHOLDER_WORD.test(trimmed)
    || ENV_REFERENCE.test(trimmed)
}

function unquoteAssignment(raw: string): { value: string, startOffset: number } {
  const trimmed = raw.trim()
  const lead = raw.indexOf(trimmed)
  const quote = trimmed[0]

  if (quote === '"' || quote === '\'') {
    for (let i = 1; i < trimmed.length; i++) {
      if (quote === '"' && trimmed[i] === '\\') {
        i++

        continue
      }

      if (trimmed[i] === quote)
        return { value: trimmed.slice(1, i), startOffset: lead + 1 }
    }
  }

  const withoutComment = trimmed.replace(INLINE_COMMENT, '').trim()

  return { value: withoutComment, startOffset: raw.indexOf(withoutComment) }
}

// Catches sensitive env assignments (e.g. APP_SALT=..., JWT_KEY=...) that weak-key regexes in mask.ts intentionally skip for plain prose.
function envAssignmentFinding(line: string, file: string, covered: [number, number][]): LineFinding | undefined {
  const isDotenv = ENV_FILE.test(basename(file))
  const match = (isDotenv ? DOTENV_ASSIGNMENT : SHELL_ENV_ASSIGNMENT).exec(line)

  if (match === null)
    return undefined

  const [, name = '', rawRhs = ''] = match

  if (!isSecretName(name) || AUDIT_SETTING_SUFFIX.test(name))
    return undefined

  const { value, startOffset } = unquoteAssignment(rawRhs)

  if (value.length < 4 || value.includes('-----BEGIN ') || isPlaceholderValue(value))
    return undefined

  if (COUNT_NAME.test(name) && NUMBER.test(value))
    return undefined

  const rhsStart = line.indexOf(rawRhs, line.indexOf('=') + 1)
  const valStart = rhsStart + Math.max(0, startOffset)
  const valEnd = valStart + value.length

  if (covered.some(([start, end]) => start < valEnd && end > valStart))
    return undefined

  return { kind: `env secret (${name})`, value: hint(value) }
}

// Scans one added line for leaked secrets, returning masked findings only.
export function scanLine(line: string, file: string): LineFinding[] {
  const findings: LineFinding[] = []
  const covered: [number, number][] = []

  for (const match of findSecrets(line)) {
    const rawValue = line.slice(match.start, match.end)

    if (PLACEHOLDER_CHECKED_KINDS.has(match.kind) && isPlaceholderValue(rawValue))
      continue

    covered.push([match.start, match.end])
    findings.push({ kind: match.kind, value: match.mask })
  }

  const envFinding = envAssignmentFinding(line, file, covered)

  if (envFinding !== undefined)
    findings.push(envFinding)

  return findings
}

// Scans added lines of a unified git diff (optionally prefixed with NUL-delimited short commit hashes from `git log --format=%x00%h`).
export function scanDiff(diff: string): SecretFinding[] {
  const findings: SecretFinding[] = []
  let commit: string | undefined
  let file = '(unnamed)'
  let number = 0
  let inHunk = false
  let inKey = false

  for (const rawLine of diff.split('\n')) {
    const raw = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

    if (raw.startsWith('\0')) {
      commit = raw.slice(1).trim()
      file = '(unnamed)'
      number = 0
      inHunk = false
      inKey = false

      continue
    }

    if (raw.startsWith('diff --git ')) {
      file = '(unnamed)'
      number = 0
      inHunk = false
      inKey = false

      continue
    }

    if (!inHunk) {
      if (raw.startsWith('+++ b/')) {
        file = raw.slice(6)

        continue
      }

      if (raw.startsWith('+++ ')) {
        file = raw.slice(4)

        continue
      }
    }

    const hunk = HUNK.exec(raw)

    if (hunk !== null) {
      number = Number(hunk[1]) - 1
      inHunk = true
      inKey = false

      continue
    }

    if (!inHunk)
      continue

    if (raw.startsWith('-') || raw.startsWith('\\'))
      continue

    if (raw.startsWith(' ')) {
      number++

      continue
    }

    if (!raw.startsWith('+'))
      continue

    number++

    let line = raw.slice(1)

    if (inKey) {
      const end = PEM_END.exec(line)

      inKey = end === null

      if (end === null)
        continue

      line = line.slice(end.index)
    }

    const lineFindings = scanLine(line, file)
    const body = openKeyBody(line)

    if (body !== undefined) {
      inKey = true

      if (body === '')
        lineFindings.push({ kind: 'private key', value: KEY_MASK })
    }

    for (const { kind, value } of lineFindings)
      findings.push({ ...commit !== undefined && { commit }, file, line: number, kind, value })
  }

  return findings
}

async function assertGitRepo(cwd: string): Promise<void> {
  const run = await $`git rev-parse --git-dir`.cwd(cwd).quiet().nothrow()

  if (run.exitCode !== 0)
    fail(run.stderr.toString().trim() || 'not a git repository', 2)
}

export async function auditStaged(cwd = process.cwd()): Promise<SecretFinding[]> {
  await assertGitRepo(cwd)

  const run = await $`git -c core.quotepath=false diff --cached -U0 --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/`.cwd(cwd).quiet().nothrow()

  if (run.exitCode !== 0)
    fail(`git diff --cached failed: ${run.stderr.toString().trim() || `exit ${run.exitCode}`}`, 2)

  return scanDiff(run.stdout.toString())
}

export async function auditGit(range = '', cwd = process.cwd()): Promise<GitAuditResult> {
  await assertGitRepo(cwd)

  if (range.startsWith('-'))
    fail(`${range} is not a git range: it reads as a git option`, 2)

  let resolvedRange = range
  let singleCommit = false

  if (resolvedRange === '') {
    const hasHead = await $`git rev-parse --verify --quiet HEAD`.cwd(cwd).quiet().nothrow()

    if (hasHead.exitCode !== 0)
      fail('git repository has no commits yet', 2)

    const hasTwenty = await $`git rev-parse --verify --quiet HEAD~20`.cwd(cwd).quiet().nothrow()

    resolvedRange = hasTwenty.exitCode === 0 ? 'HEAD~20..HEAD' : 'HEAD'
  }
  else if (!resolvedRange.includes('..')) {
    singleCommit = true
  }

  const args = [
    'git',
    '-c',
    'core.quotepath=false',
    'log',
    '--root',
    '-p',
    '-U0',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--format=%x00%h',
    ...singleCommit ? ['-1'] : [],
    '--end-of-options',
    resolvedRange,
    '--',
  ]
  const proc = Bun.spawnSync(args, { cwd, stdout: 'pipe', stderr: 'pipe' })

  if (proc.exitCode !== 0)
    fail(`git log ${resolvedRange} failed: ${proc.stderr.toString().trim() || `exit ${proc.exitCode}`}`, 2)

  return { range: resolvedRange, findings: scanDiff(proc.stdout.toString()) }
}
