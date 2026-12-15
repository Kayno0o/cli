import type { TrackedEnv } from '@kaynooo/cli-env/guard'
import type { AuditEvent } from './audit'
import type { Context, Violation } from './check'
import { isEnvFile } from '@kaynooo/cli-env/guard'
import { extractProgram } from './audit'
import { BINS, binsSection } from './bins'
import { cachedBriefs } from './bins-cache'
import { checkCommand, checkPath } from './check'
import { gcLine } from './commit'

export const EVENTS = ['pre-tool-use', 'user-prompt-submit', 'session-start'] as const
export type Event = typeof EVENTS[number]

// The fields of a Claude Code hook event the rules read; the rest is ignored.
export interface HookInput {
  session_id?: string
  cwd?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  prompt?: string
}

export interface HookOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' | 'SessionStart'
    permissionDecision?: 'deny'
    permissionDecisionReason?: string
    additionalContext?: string
  }
}

// What a hook may learn of the machine and do on it, swapped for fakes in tests.
export interface Machine {
  home: string
  // Where the per-session state lives across hook runs.
  stateDir: string
  has: (bin: string) => boolean
  // Runs a bin to its exit code and output.
  run: (argv: string[], cwd: string) => Promise<{ code: number, text: string }>
  read: Context['read']
  exists: Context['exists']
  write: (path: string, text: string) => void
  remove: (path: string) => void
  // Keeps a line of the guard's error log, when the machine has one.
  log?: (text: string) => void
  // Records an audit event (block/rewrite), when the machine keeps an audit log.
  audit?: (event: Omit<AuditEvent, 'ts'>) => void
}

const PUSH_WORD = /\b(?:push|pousser?|poussez)\b/i
// A push named as a thing rather than asked for: `push notifications`.
const PUSH_NOUN = /\bpush[\s-]+(?:notifications?|messages?|tokens?|events?|services?|apis?|subscriptions?|workers?|servers?)\b/gi
// Words that turn a mention of a push into a refusal, a question about the past or a statement.
const NOT_A_REQUEST = /\b(?:don'?t|do not|never|not|no|without|avoid|stop|can'?t|cannot|won'?t|shouldn'?t|did|didn'?t|does|doesn'?t|already|ne|pas|jamais|sans|surtout)\b/i
// Short affirmative replies to a clarifying question keep an earlier push permission alive instead of wiping it.
const SHORT_AFFIRMATIVE = /^\s*(?:y|yes|yep|yeah|ok|okay|sure|oui|ouais|go|go ahead|proceed|continue|do it|please do|all good|sounds good|lgtm)[.!\s]*$/i
const CLAUSE_BREAKS = /[.!?;,\n]+/
const SESSION_ID = /^[\w-]+$/
// The tools reading or writing the file their input names, by that input's field.
const FILE_TOOLS = new Map([['Read', 'file_path'], ['Edit', 'file_path'], ['MultiEdit', 'file_path'], ['Write', 'file_path'], ['NotebookEdit', 'notebook_path'], ['Grep', 'path'], ['Glob', 'path']])
// A git command (or our own `g d` / `gd`) that prints what a tracked file holds.
const GIT_WORD = /\b(?:git|gd|g)\b/
const GIT_PRINT_WORD = /\b(?:diff|log|show|whatchanged|format-patch|grep|gd|d)\b/
// What makes a git path relative to another folder or repository than the one the hook runs in.
const MOVES = /\b(?:cd|chdir|pushd|popd)\b|\bGIT_\w+=/
const TRACKED_ENV = [':(glob)**/.env', ':(glob)**/.env.*', ':(glob)**/.envrc']

// Whether a prompt asks for a push: a clause naming it that neither refuses it nor asks about the past.
export function asksForPush(prompt: string): boolean {
  return prompt.split(CLAUSE_BREAKS).some((clause) => {
    const asked = clause.replace(PUSH_NOUN, '')

    return PUSH_WORD.test(asked) && !NOT_A_REQUEST.test(asked)
  })
}

// The file holding whether the session's latest prompt asked for a push, null for an id that is no safe file name.
function pushFile(sessionId: string | undefined, { stateDir }: Machine): string | null {
  return sessionId !== undefined && SESSION_ID.test(sessionId) ? `${stateDir}/push-asked/${sessionId}` : null
}

function deny(violations: Violation[]): HookOutput | null {
  if (violations.length === 0)
    return null

  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: violations.map(each => each.message).join('\n\n') } }
}

// A command that passed gets a nudge, as context only: the call still runs.
async function bashCall(command: string, input: HookInput, machine: Machine): Promise<HookOutput | null> {
  const answer = await checkedBashCall(command, input, machine)

  if (answer !== null)
    return answer

  const line = gcLine(command)

  return line === null ? null : { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `This commit went through, but \`g c\` does the same in one call, checks the message first and is never held by the read-first gate: \`${line}\`` } }
}

// A Claude Code hook cannot swap the command without also approving or asking for it, so a rule that would rewrite refuses with the command to run instead, and nothing goes through out.
async function checkedBashCall(command: string, input: HookInput, machine: Machine): Promise<HookOutput | null> {
  const file = pushFile(input.session_id, machine)
  const cwd = input.cwd ?? machine.home
  const verdict = await checkCommand(command, {
    cwd,
    home: machine.home,
    isPushAsked: file !== null && machine.exists(file),
    canRewrite: false,
    canWrap: false,
    canSub: machine.has('sub'),
    read: machine.read,
    exists: machine.exists,
    trackedEnv: await trackedEnvOf(command, cwd, machine.run),
    onError: (rule, error, each) => machine.log?.(`${new Date().toISOString()} ${rule} crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n  command: ${each}\n`),
  })

  if (verdict.violations.length > 0) {
    const program = extractProgram(command)

    for (const violation of verdict.violations)
      machine.audit?.({ source: 'hook', action: 'block', rule: violation.rule, program, command, cwd })

    return deny(verdict.violations)
  }

  if (!machine.has('pkg'))
    return null

  const pkgViolation = await checkPackages(verdict.packages, cwd, machine.run)

  if (pkgViolation !== null)
    machine.audit?.({ source: 'hook', action: 'block', rule: pkgViolation.rule, program: extractProgram(command), command, cwd })

  return pkgViolation === null ? null : deny([pkgViolation])
}

// Runs `pkg check` on packages an install command adds, returning a violation when pkg refuses or fails to check them.
export async function checkPackages(packages: readonly string[], cwd: string, run: Machine['run']): Promise<Violation | null> {
  if (packages.length === 0)
    return null

  const checked = await run(['pkg', 'check', ...packages], cwd)

  if (checked.code === 0)
    return null

  const message = checked.code === 1 ? 'pkg refused what this adds, so it was not run' : `pkg check failed (exit ${checked.code}), so what this adds was not checked and it was not run`

  return { rule: 'pkg', message: `${message}:\n${checked.text.trim()}` }
}

// The env files the repository tracks, whose secrets a diff or a log would print; `anywhere` when the command leaves the folder they are listed from.
export async function trackedEnvOf(command: string, cwd: string, run: Machine['run']): Promise<TrackedEnv> {
  if (!GIT_WORD.test(command) || !GIT_PRINT_WORD.test(command))
    return []

  const listed = await run(['git', 'ls-files', '-z', '--', ...TRACKED_ENV], cwd)

  const tracked = listed.code === 0 ? listed.text.split('\0').filter(isEnvFile) : []

  return tracked.length > 0 && MOVES.test(command) ? 'anywhere' : tracked
}

function preToolUse(input: HookInput, machine: Machine): Promise<HookOutput | null> | HookOutput | null {
  const { tool_name: tool, tool_input: given = {} } = input

  if (tool === 'Bash' && typeof given.command === 'string')
    return bashCall(given.command, input, machine)

  const field = tool === undefined ? undefined : FILE_TOOLS.get(tool)
  const paths = [field === undefined ? undefined : given[field], tool === 'Grep' ? given.glob : undefined]
  const cwd = input.cwd ?? machine.home
  const violations: Violation[] = []

  for (const candidate of paths) {
    if (typeof candidate !== 'string')
      continue

    const violation = checkPath(candidate)

    if (violation !== null) {
      violations.push(violation)
      machine.audit?.({ source: 'hook', action: 'block', rule: violation.rule, program: tool ?? null, command: candidate, cwd })
    }
  }

  return deny(violations)
}

// Claude Code tells no typed prompt from one it sends itself, so any prompt naming a push counts; short affirmative replies keep an existing push permission alive.
function userPromptSubmit(input: HookInput, machine: Machine): null {
  const file = pushFile(input.session_id, machine)
  const text = input.prompt ?? ''

  if (file !== null && asksForPush(text))
    machine.write(file, '')
  else if (file !== null && !(machine.exists(file) && SHORT_AFFIRMATIVE.test(text)))
    machine.remove(file)

  return null
}

function sessionStart(machine: Machine): HookOutput | null {
  const text = binsSection(new Set(Object.keys(BINS).filter(machine.has)), cachedBriefs(machine.home))

  return text === undefined ? null : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }
}

// The answer to one hook event, null when the call goes ahead with nothing to add.
export async function hook(event: Event, input: HookInput, machine: Machine): Promise<HookOutput | null> {
  if (event === 'pre-tool-use')
    return preToolUse(input, machine)

  return event === 'user-prompt-submit' ? userPromptSubmit(input, machine) : sessionStart(machine)
}
