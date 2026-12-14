import type ts from 'typescript'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { runCommand } from '@kaynooo/cli-kit'

// A probe is one function per check: its parameter is the source side, its return type the target, so an error on its `return` line means the source does not fit the target.
export interface Probe {
  id: string
  typeParams: string
  source: string
  target: string
  // The import alias of the newer side: an error where the probe names it is a constraint the newer version narrowed.
  next: string
}

export type Outcome = { kind: 'fails' | 'narrowed' } | { kind: 'unchecked', message: string }

// Everything a probe run needs, written to a file for the process that runs it.
export interface ProbeJob {
  options: ts.CompilerOptions
  files: string[]
  path: string
  // The import lines, two per entry: an error on one leaves that entry unreadable.
  header: string[]
  probes: Probe[]
}

export interface ProbeOutcome {
  failed: Map<string, Outcome>
  unreadable: Map<number, string>
}

export const PROBE_COMMAND = '__probe'

// A run whose types make the compiler compare two copies of a large generic graph (zod's ZodType) grows past any memory in seconds; a normal one ends well under a second.
export const ALL_PROBES_MS = 30_000
export const ONE_EXPORT_MS = 10_000
const MEMORY_KB = 3_000_000

// The file to run as `api __probe`: the bundle itself once built, the cli beside this module in the sources.
const ENTRY = import.meta.path.endsWith('.ts') ? join(dirname(import.meta.path), 'cli.ts') : import.meta.path

// "Types have separate declarations of a private property" and its protected twin: two copies of one class never match, whatever changed. The class is judged by its own comparison, its public members one by one.
const PRIVATE_COPIES = new Set([2442, 2443])

// The code of the innermost reason a diagnostic gives.
function leafCode(diagnostic: ts.Diagnostic): number {
  let message = diagnostic.messageText
  let code = diagnostic.code

  while (typeof message !== 'string' && message.next?.[0] !== undefined) {
    message = message.next[0]
    code = message.code
  }

  return code
}

// What each probe's errors say, by where they sit: its `return` line means the source does not fit the target; the line naming the newer side, a constraint that version narrowed; anywhere else in its signature, a check that could not be written. An error on an import line leaves that entry unreadable.
export async function runProbes(job: ProbeJob): Promise<ProbeOutcome> {
  const ts = (await import('typescript')).default
  const lines = [...job.header]
  const at = new Map<number, Probe>()

  for (const probe of job.probes) {
    at.set(lines.length + 1, probe)
    lines.push(`export function ${probe.id}${probe.typeParams}(`, `  source: ${probe.source},`, `): ${probe.target} {`, '  return source', '}')
  }

  const text = lines.join('\n')
  const host = ts.createCompilerHost(job.options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)

  host.getSourceFile = (name, language, ...rest) => name === job.path ? ts.createSourceFile(name, text, language, true) : getSourceFile(name, language, ...rest)
  host.fileExists = name => name === job.path || fileExists(name)

  const program = ts.createProgram([...job.files, job.path], job.options, host)
  const file = program.getSourceFile(job.path)!
  const failed = new Map<string, Outcome>()
  const unreadable = new Map<number, string>()

  for (const diagnostic of program.getSemanticDiagnostics(file)) {
    if (PRIVATE_COPIES.has(leafCode(diagnostic)))
      continue

    const line = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')

    if (line <= job.header.length) {
      const index = Math.floor((line - 1) / 2)

      if (!unreadable.has(index))
        unreadable.set(index, message)

      continue
    }

    for (let offset = 0; offset < 4; offset++) {
      const found = at.get(line - offset)

      if (found === undefined)
        continue

      if (offset === 3)
        failed.set(found.id, { kind: 'fails' })
      else if (offset > 0 && new RegExp(`\\b${found.next}\\b`).test(lines[line - 1]!))
        failed.set(found.id, { kind: 'narrowed' })
      else if (!failed.has(found.id))
        failed.set(found.id, { kind: 'unchecked', message })

      break
    }
  }

  return { failed, unreadable }
}

// Runs the probes in a process of their own, its memory and time capped; undefined when it hit a cap.
export async function runProbesApart(job: ProbeJob, timeoutMs: number): Promise<ProbeOutcome | undefined> {
  if (job.probes.length === 0)
    return { failed: new Map(), unreadable: new Map() }

  const folder = mkdtempSync(join(tmpdir(), 'api-probe-'))
  const file = join(folder, 'job.json')

  writeFileSync(file, JSON.stringify(job))

  try {
    // `ulimit -v` is not enforced everywhere (macOS): the timeout is the cap there.
    const ran = await runCommand(['sh', '-c', `ulimit -c 0; ulimit -v ${MEMORY_KB} 2>/dev/null; exec "$0" "$@"`, process.execPath, '--no-env-file', ENTRY, PROBE_COMMAND, file], { timeoutMs })

    if (ran.code !== 0)
      return undefined

    const parsed = JSON.parse(ran.stdout) as { failed: [string, Outcome][], unreadable: [number, string][] }

    return { failed: new Map(parsed.failed), unreadable: new Map(parsed.unreadable) }
  }
  finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

// The `api __probe <job>` side: runs a job and prints its outcome.
export async function probeCommand(file: string): Promise<void> {
  const outcome = await runProbes(await Bun.file(file).json() as ProbeJob)

  process.stdout.write(JSON.stringify({ failed: [...outcome.failed], unreadable: [...outcome.unreadable] }))
}
