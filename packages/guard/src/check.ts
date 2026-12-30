import type { TrackedEnv } from '@kaynooo/cli-env/guard'
import type { Manager, Mismatch, Pinned } from '@kaynooo/cli-pkg/guard'
import type { GuardConfig } from './config'
import { sqlViolation } from '@kaynooo/cli-db/guard'
import { isSearchCommand, reachesEnvFile, touchingPieces, USE_EV, USE_EV_GIT, USE_EV_SEARCH } from '@kaynooo/cli-env/guard'
import { commitMessageViolation, TRAILERS, USE_GC } from '@kaynooo/cli-git/message'
import { commandsRun, parentDir, parseCommand, replacePieces } from '@kaynooo/cli-kit/shell'
import { shouldWrap, wrap } from '@kaynooo/cli-out/wrap'
import { addedPackages, bareCommand, installRequests, LOCKFILES, mismatchFor } from '@kaynooo/cli-pkg/guard'
import { commitSources, inlineMessage, isStdin } from './commit'
import { loadGuardConfig } from './config'
import { destructiveViolation } from './destructive'
import { fedCommands, scriptedCommands } from './embedded'
import { gitViolation } from './git'
import { remoteViolation } from './remote'
import { replaceViolation } from './replace'

// What the rules may learn of the machine the command runs on.
export interface Context {
  cwd: string
  home: string
  // Whether the user's latest prompt asked for a push.
  isPushAsked: boolean
  // Whether the caller runs the command the verdict returns, so a mapped install is rewritten rather than refused.
  canRewrite: boolean
  // Whether `out` is installed, so a noisy command runs through it.
  canWrap: boolean
  // Whether `sub` is installed, so an in-place edit is pointed at it.
  canSub: boolean
  // A file's text, null when it cannot be read.
  read: (path: string) => string | null
  exists: (path: string) => boolean
  // The env files the repository tracks, which a diff or a log would print.
  trackedEnv?: TrackedEnv
  // Optional guard overrides (otherwise loaded from config.json(c) + upward .kaynooo/guard.json).
  config?: Partial<GuardConfig>
  // Told of a rule that threw, whose command is then refused.
  onError?: (rule: string, error: unknown, command: string) => void
}

const UNREADABLE_MESSAGE = 'The commit message cannot be read here (a variable, a substitution, a missing file or no heredoc on stdin), so it cannot be checked. Write it literally with `-m` or a `$(cat <<\'EOF\' ... EOF)` heredoc.'

export interface Violation { rule: string, message: string }

export interface Verdict {
  violations: Violation[]
  // The command to run in its place, the one given when no rule rewrites it.
  command: string
  // What a rewrite changed, for the session to learn.
  notes: string[]
  // The registry packages the command adds, for `pkg` to check first.
  packages: string[]
}

function absolute(path: string, cwd: string): string {
  return path.startsWith('/') ? path : `${cwd}/${path}`
}

// Why a commit in the command breaks the commit format, null when none does or its message is unknown.
function commitViolation(command: string, { cwd, read }: Context): string | null {
  for (const source of commitSources(command)) {
    if (source.hasTrailerFlag)
      return TRAILERS

    const { file } = source

    // a device other than stdin would block the read, and stdin is checked from its heredoc or refused as unreadable
    if (source.isReused || (file?.startsWith('/dev/') === true && !isStdin(file)))
      continue

    let message = source.stdin

    if (file === null)
      message = inlineMessage(source.parts)
    else if (!isStdin(file))
      message = read(absolute(file, cwd))

    if (message === null && (source.parts.length > 0 || file !== null))
      return UNREADABLE_MESSAGE

    const violation = message === null ? null : commitMessageViolation(message)

    if (violation !== null)
      return violation
  }

  return null
}

// The nearest directory holding a lockfile decides; two lockfiles side by side allow both managers.
function pinnedManagers(start: string, exists: Context['exists']): Pinned | null {
  for (let dir = start; ; dir = parentDir(dir)) {
    const managers = new Set<Manager>(LOCKFILES.filter(([file]) => exists(`${dir}/${file}`)).map(([, manager]) => manager))

    if (managers.size > 0)
      return { dir, managers }

    if (dir === '/')
      return null
  }
}

function mismatches(command: string, { cwd, home, exists }: Context): Mismatch[] {
  return installRequests(command, cwd, home).flatMap((request) => {
    const mismatch = mismatchFor(request, pinnedManagers(request.dir, exists))

    return mismatch === null ? [] : [mismatch]
  })
}

// The mismatches of the commands nested in the first of `run` (`bash -c`, `$(...)`), which are refused rather than rewritten as their pieces are not the command's own; an install of the command's own subshell was weighed in the folder its `cd` reached, so it is not weighed again out of it.
function nestedMismatches(run: readonly string[], context: Context): Mismatch[] {
  const ownTexts = new Set(installRequests(run[0] ?? '', context.cwd, context.home).map(request => bareCommand(request.piece.command)))

  return run.slice(1).flatMap(each => mismatches(each, context)).filter(mismatch => !ownTexts.has(mismatch.piece.command.trim())).map(mismatch => ({ ...mismatch, rewrite: null }))
}

function matchesAllowed(command: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern).test(command))
        return true
    }
    catch {}
  }

  return false
}

// Every rule the command breaks, each message naming the route, and the command as it should run when a rule rewrites it instead.
export async function checkCommand(command: string, context: Context): Promise<Verdict> {
  const loaded = loadGuardConfig(context.cwd, context.home)
  const config: GuardConfig = {
    disable: context.config?.disable ?? loaded.disable,
    allowHosts: context.config?.allowHosts ?? loaded.allowHosts,
    protectPaths: context.config?.protectPaths ?? loaded.protectPaths,
    allowCommands: context.config?.allowCommands ?? loaded.allowCommands,
    log: context.config?.log ?? loaded.log,
  }

  if (matchesAllowed(command, config.allowCommands))
    return { violations: [], command, notes: [], packages: [] }

  const disabled = new Set(config.disable)
  const violations: Violation[] = []
  const notes: string[] = []
  const add = (rule: string, message: string | null) => {
    if (message !== null && !disabled.has(rule))
      violations.push({ rule, message })
  }

  const shown = commandsRun(command)
  const run = [...shown, ...shown.flatMap(fedCommands).flatMap(each => commandsRun(each))]
  // what interpreters' inline code runs is only held to the remote, git and destructive rules, as it is read loosely
  const scripted = run.flatMap(scriptedCommands).flatMap(each => commandsRun(each))
  const first = (messages: (string | null)[]) => messages.find(message => message !== null) ?? null
  // a rule that throws refuses the command: a crash must not let it through
  const guarded = async (rule: string, check: () => Promise<string | null> | string | null): Promise<string | null> => {
    if (disabled.has(rule))
      return null

    try {
      return await check()
    }
    catch (error) {
      context.onError?.(rule, error, command)

      return `The ${rule} rule crashed on this command (${error instanceof Error ? error.message : String(error)}), so it is refused. Simplify the command or run it yourself.`
    }
  }
  const readSql = async (path: string) => Promise.resolve(context.read(absolute(path, context.cwd)))

  add('remote', await guarded('remote', () => first([...run, ...scripted].map(each => remoteViolation(each, config.allowHosts)))))
  add('git', await guarded('git', () => first([...run, ...scripted].map(each => gitViolation(each, context.isPushAsked)))))
  add('destructive', await guarded('destructive', () => first([...run, ...scripted].map(each => destructiveViolation(each, context.home, config.protectPaths)))))

  const commit = await guarded('commit', () => first(run.map(each => commitViolation(each, context))))

  add('commit', commit === null ? null : `${commit} ${USE_GC}`)
  add('sql', await guarded('sql', async () => first(await Promise.all(run.map(async each => sqlViolation(each, readSql))))))
  add('env', await guarded('env', () => {
    const touching = run.flatMap(each => touchingPieces(each, { trackedEnv: context.trackedEnv ?? [] }))

    if (touching.length === 0)
      return null

    if (touching.some(piece => parseCommand(piece.command).program === 'git'))
      return `${USE_EV} ${USE_EV_GIT}`

    return touching.some(isSearchCommand) ? `${USE_EV} ${USE_EV_SEARCH}` : USE_EV
  }))
  add('edit', context.canSub ? await guarded('edit', () => first(run.map(replaceViolation))) : null)

  const found = disabled.has('package-manager') ? [] : mismatches(command, context)
  const refused = disabled.has('package-manager') ? undefined : [...found, ...nestedMismatches(run, context)].find(mismatch => mismatch.rewrite === null || !context.canRewrite)
  const rewrite = refused?.rewrite ?? null
  const route = rewrite === null ? 'Run it with the pinned manager instead.' : `Run \`${rewrite.trim()}\` instead.`

  add('package-manager', refused === undefined ? null : `${refused.reason} ${route}`)

  let rewritten = command

  if (refused === undefined && found.length > 0) {
    rewritten = replacePieces(command, new Map(found.map(mismatch => [mismatch.piece, mismatch.rewrite ?? ''])))
    notes.push(...found.map(mismatch => `${mismatch.reason} It ran as \`${mismatch.rewrite?.trim()}\` instead.`))
  }

  if (context.canRewrite && context.canWrap && shouldWrap(rewritten))
    rewritten = wrap(rewritten)

  return { violations, command: violations.length > 0 ? command : rewritten, notes: violations.length > 0 ? [] : notes, packages: disabled.has('pkg') ? [] : [...new Set(run.flatMap(addedPackages))] }
}

// Why a file tool may not open the path, null when it may.
export function checkPath(path: string): Violation | null {
  return reachesEnvFile(path) ? { rule: 'env', message: USE_EV } : null
}
