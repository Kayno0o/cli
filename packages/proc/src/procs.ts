import type { ExitRow } from '@kaynooo/cli-kit'
import type { Group } from './select'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import process from 'node:process'
import { duration, fail, formatFileSize, formatSeconds, isInteractive, jsonOption, paint, parse, parseSize, printJson, problem, table, truncate, watching, watchOption, withoutWatch, writeErr } from '@kaynooo/cli-kit'
import { confirm } from '@kaynooo/cli-kit/prompt'
import { terminate } from './kill'
import { maskArgs } from './mask'
import { ancestry, snapshot } from './read'
import { selectGroups } from './select'

const usage = `proc cleanup: lists the calling user's leftover or heavy dev processes, grouped by project folder, browser profile or command

A process is listed when it is a dev tool (bun, node, vite, chromium, playwright, language servers, test runners) and either an orphan, reparented to init or to the user's systemd, or heavy (500M resident by default); the processes below it and those sharing its browser profile come with it.
Filter by --origin or --tool before running --kill. \`--kill\` sends SIGTERM (and with --force, SIGKILL after --grace), asking on a terminal unless --yes is given.`
const EXITS: ExitRow[] = [[0, 'it listed or stopped everything'], [1, 'a process survived or stopping was cancelled'], [2, 'a usage error']]

const options = {
  'json': jsonOption('{ groups: [{ origin, kind, count, rss, oldestSeconds, tools, orphans, pids, processes }], skipped } (with --kill: adds terminated, stopped, killed, survived)'),
  'origin': { type: 'string', description: 'keep only groups whose origin contains this substring (case-insensitive)' },
  'tool': { type: 'string', description: 'keep only processes matching this tool name (comma-separated, e.g. chromium,vite)' },
  'kill': { type: 'boolean', conflicts: ['watch'], description: 'stop the listed processes' },
  'watch': watchOption('the processes'),
  'force': { type: 'boolean', short: 'f', description: 'with --kill, SIGKILL what SIGTERM did not stop within --grace' },
  'yes': { type: 'boolean', short: 'y', description: 'with --kill, do not ask first' },
  'quiet': { type: 'boolean', short: 'q', description: 'with --kill, print nothing about what was stopped' },
  'min-mem': { type: 'string', description: 'heavy from this resident size (500M), and the least a left over process must use to be listed; a bare number counts megabytes' },
  'older': { type: 'string', description: 'only processes at least this old: 30m, 2h, 1d' },
  'grace': { type: 'string', description: 'with --force, how long SIGTERM gets before SIGKILL (5s)' },
} as const

function summary(group: Group) {
  const tools: Record<string, number> = {}

  for (const { tool } of group.members)
    tools[tool] = (tools[tool] ?? 0) + 1

  return {
    origin: group.origin,
    kind: group.kind,
    count: group.members.length,
    rss: group.rss,
    oldestSeconds: Math.round(group.oldestMs / 1000),
    tools,
    orphans: group.orphans,
    pids: group.members.map(({ proc }) => proc.pid),
    processes: group.members.map(({ proc, tool, orphan, heavy, ageMs }) => ({ pid: proc.pid, ppid: proc.ppid, tool, command: maskArgs(proc.args).join(' ') || proc.comm, cwd: proc.cwd, rss: proc.rss, ageSeconds: Math.round(ageMs / 1000), orphan, heavy })),
  }
}

function render(groups: Group[]): string {
  const colors = paint(process.stdout)
  const rows = groups.map(group => [
    group.origin,
    String(group.members.length),
    formatFileSize(group.rss),
    formatSeconds(group.oldestMs / 1000),
    colors.dim(truncate(Object.entries(Object.groupBy(group.members, ({ tool }) => tool)).map(([tool, list]) => `${tool}${list!.length > 1 ? ` x${list!.length}` : ''}`).join(', '), 50)),
    group.orphans === 0 ? '' : colors.yellow(`${group.orphans} orphaned`),
  ])

  return table([['ORIGIN', 'PROCS', 'RSS', 'OLDEST', 'WHAT', ''], ...rows], { header: true, align: ['left', 'right', 'right', 'right'] })
}

export async function cleanup(args: string[]): Promise<number> {
  const { values } = parse(args, usage, options, {
    exits: EXITS,
    replaces: 'pkill -f and pgrep -f one-liners (which match their own shell), ps aux | grep for leftover chromium, bun or vite processes',
    examples: [
      ['proc cleanup', 'leftover and heavy dev processes, by origin'],
      ['proc cleanup --tool chromium --kill --yes', 'stop leftover Chromium processes'],
      ['proc cleanup --origin workspace/app --min-mem 1G', 'filter by project origin and memory'],
    ],
  })
  const minMem = values['min-mem'] === undefined ? undefined : parseSize(values['min-mem'], 1024 ** 2)

  if (values['min-mem'] !== undefined && minMem === undefined)
    fail(`--min-mem takes a size such as 500M or 1.5G, not ${values['min-mem']}`, 2)

  if (values.watch !== undefined)
    return watching(values.watch, async () => cleanup(withoutWatch(args)))

  const olderMs = values.older === undefined ? undefined : duration(values.older, 'older', 0, 'm')
  const uid = process.getuid?.() ?? -1
  const all = await snapshot('/proc', owner => owner === uid)
  const mine = new Set(ancestry(process.pid, new Map(all.map(proc => [proc.pid, proc]))))
  const selected = selectGroups(all, { guard: { uid, mine }, now: Date.now(), home: homedir(), exists: existsSync, minMem, olderMs })
  const originFilter = values.origin?.toLowerCase()
  const toolFilter = values.tool === undefined ? undefined : new Set(values.tool.split(',').map(item => item.trim().toLowerCase()).filter(Boolean))
  const groups = selected.groups
    .filter(group => originFilter === undefined || group.origin.toLowerCase().includes(originFilter))
    .map((group): Group | undefined => {
      if (toolFilter === undefined)
        return group

      const members = group.members.filter(member => toolFilter.has(member.tool.toLowerCase()))

      if (members.length === 0)
        return undefined

      return {
        ...group,
        members,
        rss: members.reduce((sum, member) => sum + member.proc.rss, 0),
        oldestMs: Math.max(...members.map(member => member.ageMs)),
        orphans: members.filter(member => member.orphan).length,
      }
    })
    .filter((group): group is Group => group !== undefined)
  const { protectedCount } = selected
  const pids = groups.flatMap(group => group.members.map(({ proc }) => proc.pid))

  const show = (extra: object = {}): void => {
    if (values.json === true) {
      printJson({ groups: groups.map(summary), skipped: protectedCount, ...extra })
    }
    else {
      console.log(groups.length === 0 ? 'nothing to clean' : render(groups))
    }
  }

  if (values.kill !== true || pids.length === 0) {
    show(values.kill === true ? { terminated: [], stopped: [], killed: [], survived: [] } : {})

    if (values.json !== true && protectedCount > 0)
      writeErr(paint(process.stderr).dim(`${protectedCount} more left out: shells, terminals and this command's ancestors are never touched`))

    return 0
  }

  const targetSummary = `${pids.length} ${pids.length === 1 ? 'process' : 'processes'} (${groups.map(group => group.origin).join(', ')})`

  if (values.yes !== true) {
    if (!isInteractive())
      fail(`stopping ${targetSummary} needs a terminal to ask on: pass --yes`, 2)

    if (values.json !== true)
      console.log(render(groups))

    if (await confirm(`Stop ${targetSummary}?`, { default: false, hint: 'pass --yes to stop without asking' }) !== true)
      return 1
  }
  else if (values.json !== true && values.quiet !== true) {
    console.log(render(groups))
  }

  const outcome = await terminate(pids, { escalate: values.force === true, graceMs: duration(values.grace, 'grace', 5000) })

  if (values.json === true) {
    show({ terminated: outcome.terminated, stopped: [...outcome.terminated, ...outcome.killed], killed: outcome.killed, survived: outcome.survived })
  }
  else {
    if (values.quiet !== true)
      console.log(`stopped ${outcome.terminated.length + outcome.killed.length} of ${pids.length}${outcome.killed.length === 0 ? '' : `, ${outcome.killed.length} needed SIGKILL`}`)

    if (outcome.survived.length > 0)
      problem(`still running: ${outcome.survived.join(' ')}${values.force === true ? '' : ', pass --force to SIGKILL'}`)
  }

  return outcome.survived.length === 0 ? 0 : 1
}
