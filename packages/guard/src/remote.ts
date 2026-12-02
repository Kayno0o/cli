import { parseCommand, splitCommand, tokenize } from '@kaynooo/cli-kit/shell'
import { subcommandOf } from './git'

const SHELL_PROGRAMS = new Set(['ssh', 'sftp', 'mosh', 'mosh-client', 'autossh'])
// Programs opening a socket to whatever host they are given.
const SOCKET_PROGRAMS = new Set(['nc', 'ncat', 'netcat', 'telnet', 'socat'])
// Programs whose ssh:// URL, or whose option, points them at a remote machine.
const URL_PROGRAMS = new Set(['git', 'docker', 'docker-compose'])
const DECLARERS = new Set(['export', 'declare', 'typeset'])
// `host:path` as rsync spells a remote end, a host of one letter included as rsync reads it so; a local path with a colon after a slash aside.
const RSYNC_REMOTE = /^(?:[\w.-]+@)?[\w.-]+:/
// git's scp-style address: a colon before any slash, outside a URL.
const SCP_ADDRESS = /^[^/:\s-][^/:\s]*:(?!\/\/)/
// The same with a user or a dotted host, which tells it from a `branch:branch` refspec.
const SCP_HOST_ADDRESS = /^(?:[\w.-]+@[\w.-]+|[\w-]+(?:\.[\w-]+)+):(?!\/\/)/
// Remote URL scheme accepted by ssh/sftp/scp operands.
const REMOTE_SCHEME = /^(?:ssh|sftp|scp):\/\//
// Short options of ssh/sftp/scp/mosh/autossh that consume the next argument (or attached value).
const SSH_VALUE_FLAGS = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'M', 'm', 'O', 'o', 'P', 'p', 'Q', 'R', 'S', 'W', 'w', 'X'])
const MOSH_LONG_VALUE_OPTIONS = new Set(['--ssh', '--port', '--bind-server', '--client', '--server', '--predict', '--family'])
const SOCKET_VALUE_OPTIONS = new Set(['-p', '-s', '-w', '-i', '-I', '-O', '-T', '-x', '-X', '-q', '-e', '-c'])
const GIT_TRANSPORTS = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote'])
// The transport commands' own options taking the next word as their value.
const TRANSPORT_VALUE_OPTIONS = new Set(['--depth', '-b', '--branch', '-o', '--origin', '--push-option', '-c', '--config', '--reference', '--separate-git-dir', '--template', '-j', '--jobs', '--filter', '--shallow-since', '--shallow-exclude', '-u', '--upload-pack', '--receive-pack', '--exec', '--server-option', '--repo', '--deepen'])
const SSH_URL_WORD = /^(?:[\w-]+=)?ssh:\/\//
const LOOPBACK = /(?:^|[:=@[])(?:localhost|127(?:\.\d+){3}|::1)(?:[:\]/]|$)/
const LISTENS = /^-[A-KM-Z]*L[A-Z]*$/i
// docker's own options taking a value, before the subcommand.
const DOCKER_VALUE_OPTIONS = new Set(['-c', '--context', '-H', '--host', '-l', '--log-level', '--config', '--tlscacert', '--tlscert', '--tlskey'])
// docker's short options taking a value, which may be attached to it (`-Hssh://box`, `-cprod`).
const DOCKER_SHORT_VALUE = /^-([cHl])(.+)$/
// A docker daemon address on this machine: a socket, or tcp to a loopback address.
const LOCAL_DAEMON = /^(?:unix|npipe|fd):\/\/|^tcp:\/\/(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?\/?$/
const CONTEXT_CHANGES = new Set(['use', 'create', 'update', 'import'])
const KUBECTL_SERVER = /^(?:--server(?:=|$)|-s$)/
// Variables naming the program git connects with.
const REMOTE_VARIABLE = /^GIT_SSH(?:_COMMAND)?=/

export const REMOTE = 'Remote servers are off limits (no SSH, no deploys, no remote commands). Hand the user the exact command to run themselves.'

// Whether a docker daemon address, from -H or DOCKER_HOST, lies off this machine; a quoted or variable one is read as written.
function isRemoteDaemon(address: string): boolean {
  return address !== '' && !LOCAL_DAEMON.test(address)
}

// The docker context and daemon a command selects, and its subcommand, past the options taking a value, attached or not.
function dockerContext(args: readonly string[]): { context: string | null, hosts: string[], name: string, rest: string[] } {
  let context: string | null = null
  const hosts: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    const equals = arg.indexOf('=')
    const attached = DOCKER_SHORT_VALUE.exec(arg)
    let [option, value]: [string, string | undefined] = [arg, undefined]

    if (arg.startsWith('--') && equals !== -1)
      [option, value] = [arg.slice(0, equals), arg.slice(equals + 1)]
    else if (attached !== null)
      [option, value] = [`-${attached[1]}`, attached[2]]
    else if (DOCKER_VALUE_OPTIONS.has(arg))
      value = args[++i]

    if (option === '-c' || option === '--context')
      context = value ?? null
    else if ((option === '-H' || option === '--host') && value !== undefined)
      hosts.push(value)
    else if (!arg.startsWith('-'))
      return { context, hosts, name: arg, rest: args.slice(i + 1) }
  }

  return { context, hosts, name: '', rest: [] }
}

function isDockerRemote(args: readonly string[], assignments: readonly string[]): boolean {
  const { context, hosts, name, rest } = dockerContext(args)
  const fromEnv = assignments.find(assignment => assignment.startsWith('DOCKER_CONTEXT='))?.slice('DOCKER_CONTEXT='.length)

  if ([context, fromEnv].some(each => each !== null && each !== undefined && each !== 'default'))
    return true

  if (hosts.some(isRemoteDaemon))
    return true

  return name === 'context' && CONTEXT_CHANGES.has(rest[0] ?? '')
}

// Whether a socket program points at a machine other than this one; listening, or a loopback host, stays local.
function isSocketRemote(args: readonly string[]): boolean {
  return !args.some(arg => LISTENS.test(arg) || LOOPBACK.test(arg))
}

// The first word that is no option nor an option's value, the repository of a transport command.
function firstOperand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''

    if (TRANSPORT_VALUE_OPTIONS.has(arg))
      i++
    else if (!arg.startsWith('-'))
      return arg
  }

  return undefined
}

// The scp-style repository (`user@host:path`) a git transport command reaches over ssh, or undefined when none is named.
function scpAddressOf(args: readonly string[]): string | undefined {
  const { name, rest } = subcommandOf(args)

  if (!GIT_TRANSPORTS.has(name))
    return undefined

  const address = name === 'clone' || name === 'ls-remote' ? SCP_ADDRESS : SCP_HOST_ADDRESS
  const repository = firstOperand(rest)

  return repository !== undefined && address.test(repository) ? repository : undefined
}

// Non-flag operands of ssh/sftp/scp/mosh/autossh, skipping short flags that take a value (attached or next word) and mosh long value flags.
function sshOperands(args: readonly string[]): { operands: string[], loginUser?: string } {
  const operands: string[] = []
  let loginUser: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''

    if (arg === '--') {
      operands.push(...args.slice(i + 1))

      break
    }

    if (arg.startsWith('--')) {
      if (!arg.includes('=') && MOSH_LONG_VALUE_OPTIONS.has(arg))
        i++

      continue
    }

    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!

        if (!SSH_VALUE_FLAGS.has(flag))
          continue

        const attached = arg.slice(j + 1)
        const value = attached === '' ? args[++i] : attached

        if (flag === 'l' && value !== undefined)
          loginUser = value

        break
      }

      continue
    }

    operands.push(arg)
  }

  return loginUser === undefined ? { operands } : { operands, loginUser }
}

function rsyncOperands(args: readonly string[]): string[] {
  const operands: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''

    if (arg === '--') {
      operands.push(...args.slice(i + 1))

      break
    }

    if (!arg.startsWith('-'))
      operands.push(arg)
  }

  return operands
}

function firstSocketOperand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''

    if (arg === '--')
      return args[i + 1]

    if (SOCKET_VALUE_OPTIONS.has(arg))
      i++
    else if (!arg.startsWith('-'))
      return arg
  }

  return undefined
}

function hostAllowed(target: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (target === undefined || target === '' || allowed.size === 0)
    return false

  if (REMOTE_SCHEME.test(target)) {
    try {
      const url = new URL(target)
      const userHost = url.username !== '' ? `${url.username}@${url.hostname}` : url.hostname

      return allowed.has(target) || allowed.has(url.hostname) || allowed.has(userHost)
    }
    catch {
      return false
    }
  }

  const beforePath = target.includes(':') ? target.slice(0, target.indexOf(':')) : target
  const bare = beforePath.includes('@') ? beforePath.slice(beforePath.indexOf('@') + 1) : beforePath

  return allowed.has(target) || allowed.has(beforePath) || allowed.has(bare)
}

function isRemote(text: string, allowed: ReadonlySet<string>): boolean {
  const { program, args, assignments } = parseCommand(text)
  const declared = DECLARERS.has(program) ? args : []

  if (SHELL_PROGRAMS.has(program)) {
    const { operands, loginUser } = sshOperands(args)
    const target = operands[0]

    return !hostAllowed(target, allowed) && !(loginUser !== undefined && target !== undefined && !target.includes('@') && hostAllowed(`${loginUser}@${target}`, allowed))
  }

  if (program === 'scp') {
    const { operands } = sshOperands(args)
    const remotes = operands.filter(arg => REMOTE_SCHEME.test(arg) || SCP_ADDRESS.test(arg))

    return remotes.length === 0 || remotes.some(target => !hostAllowed(target, allowed))
  }

  if (SOCKET_PROGRAMS.has(program))
    return isSocketRemote(args) && !hostAllowed(program === 'socat' ? undefined : firstSocketOperand(args), allowed)

  if (program === 'rsync')
    return rsyncOperands(args).some(arg => RSYNC_REMOTE.test(arg) && !hostAllowed(arg, allowed))

  if (program === 'git') {
    const scpRepo = scpAddressOf(args)

    if (scpRepo !== undefined)
      return !hostAllowed(scpRepo, allowed)
  }

  if (program === 'kubectl')
    return args.some(arg => KUBECTL_SERVER.test(arg))

  if ([...assignments, ...declared].some(assignment => REMOTE_VARIABLE.test(assignment)))
    return true

  if ([...assignments, ...declared].some(assignment => assignment.startsWith('DOCKER_HOST=') && isRemoteDaemon(assignment.slice('DOCKER_HOST='.length))))
    return true

  if (program === 'docker' && isDockerRemote(args, assignments))
    return true

  return URL_PROGRAMS.has(program) && tokenize(text).some(word => SSH_URL_WORD.test(word))
}

// Why the command is refused, or null when no piece reaches a remote machine.
export function remoteViolation(command: string, allowHosts: readonly string[] = []): string | null {
  const allowed = new Set(allowHosts)

  return splitCommand(command).some(piece => isRemote(piece.command, allowed)) ? REMOTE : null
}
