#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import type { ExitRow } from '@kaynooo/cli-kit'
import type { GlobalOptions } from './commands'
import type { Jobs } from './jobs'
import type { Worktree } from './project'
import process from 'node:process'
import { badUsage, fail, isInteractive, jsonOption, parse, printError, runCli, warn } from '@kaynooo/cli-kit'
import { wtJobs } from './config'
import { failKnown, failureText, knownHint, knownMessage } from './errors'
import { canNotify, notifyRefused, slugOf } from './jobs'
import { assertWorktreeExists, currentDir, listTasks, loadProjects, locate, locateWorktree, worktreeOf } from './project'

// Each command loads its modules when it runs, so `wt path`, `wt tasks` and Tab completion do not pay for the whole tool.
const commands = async () => import('./commands')
const printing = async () => import('./print')

const APP = 'wt'

const jobs = wtJobs

// A config that does not load fails like any other known error; `bg` names a `--bg` command, whose refusal is notified too.
async function guarded(action: () => Promise<number | void>, bg?: string): Promise<number> {
  let built: Jobs

  try {
    built = await jobs()
  }
  catch (error) {
    if (bg !== undefined)
      await notifyRefused(APP, bg, failureText(error))

    return failKnown(error)
  }

  return built.guarded(action, bg)
}

// The name a `--bg` command is notified under, none without `--bg`.
function bgName(values: { bg?: boolean }, ...words: (string | undefined)[]): string | undefined {
  return values.bg ? [APP, ...words.filter(word => word !== undefined)].join(' ') : undefined
}

async function projectNames(): Promise<string[]> {
  try {
    return (await loadProjects(() => undefined)).map(project => project.name)
  }
  catch {
    return []
  }
}

// The worktrees of the project the current directory belongs to, none outside one.
async function taskNames(): Promise<string[]> {
  try {
    return listTasks((await locate(currentDir())).project)
  }
  catch {
    return []
  }
}

const TASK = { '[task]': taskNames, '<task>': taskNames }

// Every command that reads a manifest takes it, as the kit has no option before the command name.
const PROJECT_OPTION = { type: 'string', short: 'p', candidates: projectNames, description: 'manifest to use instead of the one the current directory belongs to' } as const

const BG_OPTION = { type: 'boolean', description: 'run it away from any terminal, its output in the worktree\'s job log, a notification saying how it went' } as const

// Every action on a worktree holds its stack's lock, so an up cannot race a removal, and --bg detaches it. Its caller checks the worktree first: a job claimed for one that cannot be acted on leaves a record behind, or a `--bg` one failing out of sight.
async function asWorktreeJob(verb: 'add' | 'add --up' | 'sync' | 'rm' | 'up' | 'down', { project, task }: Worktree, options: GlobalOptions & { bg?: boolean }, argv: string[], work: () => Promise<void>): Promise<number> {
  const ref = `${project.name}/${task}`
  const stack = { ref, slug: slugOf(ref) }
  const queue = await jobs()

  if (!options.bg) {
    const code = await queue.run(stack, verb, work)

    // A removed worktree leaves no job history for one made again under its name
    if (verb === 'rm' && code === 0)
      queue.forget(stack)

    return code
  }

  const job = queue.detach(stack, verb, [import.meta.path, ...argv, '-p', project.name])

  console.log(`wt: ${verb} ${ref} runs out of sight, its output in ${job.log}${canNotify() ? '' : `; nothing here notifies its end, \`wt ls\` shows how it went`}`)

  return 0
}

// Acts on each worktree in turn, one refused or failed not stopping the rest: 1 when any failed.
async function inTurn(command: string, worktrees: Worktree[], act: (worktree: Worktree) => Promise<number>): Promise<number> {
  let code = 0

  for (const worktree of worktrees) {
    try {
      code = Math.max(code, await act(worktree))
    }
    catch (error) {
      const message = knownMessage(error)

      if (message === undefined)
        throw error

      printError(`${APP} ${command}`, message, knownHint(error))
      code = 1
    }
  }

  return code
}

async function eachWorktree(command: string, projectName: string | undefined, act: (worktree: Worktree) => Promise<number>): Promise<number> {
  const { project } = await locate(currentDir(), projectName)
  const tasks = listTasks(project)

  if (!tasks.length)
    console.log(`wt: ${project.name} has no worktree`)

  return inTurn(command, tasks.map(task => worktreeOf(project, task)), act)
}

// Lists what removed worktrees left behind and, once confirmed, removes each as `wt rm --force` would, then git's stale registrations.
async function prune(options: GlobalOptions & { all?: boolean, yes?: boolean }): Promise<number> {
  const { describeLeftBehind, leftBehind, pruneRegistrations } = await import('./prune')
  const found = await leftBehind(options)

  if (!found.length) {
    console.log('wt: nothing left behind')

    return 0
  }

  console.log(describeLeftBehind(found).join('\n'))

  if (!options.yes) {
    if (!isInteractive()) {
      warn('nothing removed, `wt prune -y` removes it')

      return 0
    }

    const { confirm } = await import('@kaynooo/cli-kit/prompt')

    if (await confirm('Remove it all?', { default: false, hint: 'pass --yes to remove without asking' }) !== true)
      return 1
  }

  const { removeTask } = await commands()
  const code = await inTurn('prune', found.flatMap(each => each.orphans.map(orphan => orphan.worktree)), async worktree => asWorktreeJob('rm', worktree, { project: worktree.project.name }, [], async () => removeTask(worktree.task, { project: worktree.project.name, force: true })))

  for (const { project } of found)
    await pruneRegistrations(project)

  return code
}

const ALL_OPTION = { type: 'boolean', description: 'every worktree of the project, one after the other' } as const

const ADD_USAGE = `wt add <task> [branch] [--from <ref>] [--up] [-p <name>] [--bg]

Creates a worktree, copies its files and data from main, and routes its subdomains; --up starts its stack too. The task is also the subdomain label, so a name like ABC-123 or feat/x is turned into abc-123 or feat-x, and the output says so; the branch defaults to wt/<task>. A branch that does not exist yet forks from main's current commit, or from --from, and the output says which.`

const ADD_EXITS: ExitRow[] = [[0, 'worktree ready (and up)'], [1, 'cannot be made, provisioned or started'], [2, 'a usage error']]

const SYNC_USAGE = `wt sync [task] [-p <name>]

Provisions a worktree again after a manifest change: missing copies and clones, compose override, certificates and routes. The task defaults to the worktree the current directory is in.`

const SYNC_EXITS: ExitRow[] = [[0, 'provisioned'], [1, 'a step failed'], [2, 'a usage error']]

const RM_USAGE = `wt rm <task> [-f] [-b] [-p <name>] [--bg]

Stops a worktree stack (when compose is used) and deletes its checkouts, volumes, certificates and routes. Pass -b/--delete-branch to delete the worktree's branch too.`

const RM_EXITS: ExitRow[] = [[0, 'removed'], [1, 'uncommitted changes or lost commits refused it (unless --force), or a step failed'], [2, 'a usage error']]

const UP_USAGE = `wt up [task | --all] [-p <name>] [--bg]

Starts a worktree stack: \`docker compose up -d --build\` in the worktree then the manifest's setup the first time, or the config's runner.up. The task defaults to the worktree the current directory is in; --all starts every worktree of the project in turn.`

const UP_EXITS: ExitRow[] = [[0, 'stacks up'], [1, 'a command failed'], [2, 'a usage error']]

const DOWN_USAGE = `wt down [task | --all] [-p <name>] [--bg]

Stops a worktree stack: \`docker compose down\` in the worktree, or the config's runner.down. A stack whose folder is gone is stopped by its compose project name, runner.down skipped. The task defaults to the worktree the current directory is in; --all stops every worktree of the project in turn.`

const DOWN_EXITS: ExitRow[] = [[0, 'stacks down'], [1, 'a command failed'], [2, 'a usage error']]

const LOGS_USAGE = `wt logs [task] [-f] [-p <name>]

Prints the log of the worktree's last --bg job, a job run in a terminal having printed there; -f follows its stack's compose logs instead, from their last 100 lines. The task defaults to the worktree the current directory is in.`

const LOGS_EXITS: ExitRow[] = [[0, 'printed'], [1, 'no --bg job left a log'], ['compose\'s', 'with -f'], [2, 'a usage error']]

const PRUNE_USAGE = `wt prune [-a] [-y] [-p <name>]

Lists what worktrees removed by hand, or an add that crashed, left behind: wt's files, job records, queues, containers and volumes, and git's registrations of folders gone. Once confirmed, removes each as \`wt rm --force\` would. The current project, or every project with -a.`

const PRUNE_EXITS: ExitRow[] = [[0, 'removed, nothing left, or nothing could be asked'], [1, 'a removal failed or was declined'], [2, 'a usage error']]

// `wt up` and `wt down`, of one worktree or with --all of each in turn.
async function startOrStop(verb: 'up' | 'down', args: string[]): Promise<number> {
  const { values, positionals: [task] } = parse(args, verb === 'up' ? UP_USAGE : DOWN_USAGE, { project: PROJECT_OPTION, all: ALL_OPTION, bg: BG_OPTION }, { positionals: ['[task]'], candidates: TASK, exits: verb === 'up' ? UP_EXITS : DOWN_EXITS })
  const act = async (worktree: Worktree) => asWorktreeJob(verb, worktree, values, [verb, worktree.task], async () => {
    const { downTask, upTask } = await commands()

    return verb === 'up' ? upTask(worktree) : downTask(worktree)
  })

  if (values.all && task !== undefined)
    badUsage(`wt ${verb} takes a task or --all, not both`)

  return guarded(async () => {
    if (values.all)
      return eachWorktree(verb, values.project, act)

    const worktree = await locateWorktree(currentDir(), task, values.project)

    if (verb === 'up')
      assertWorktreeExists(worktree)
    else
      await (await commands()).assertStoppable(worktree)

    return act(worktree)
  }, bgName(values, verb, values.all ? '--all' : task))
}

const SHELL_USAGE = `wt shell <shell>

Prints the shell function that lets \`wt cd\` change directory and \`wt rm\` leave the folder it removes, with wt's completion. Save it where the shell reads it at start, so no process runs then, and again after upgrading wt: \`wt shell fish > ~/.config/fish/conf.d/wt.fish\`; for bash or zsh, a file sourced from ~/.bashrc, or from ~/.zshrc.`

const SHELL_EXITS: ExitRow[] = [[0, 'printed the wrapper'], [1, 'unsupported shell (fish, bash and zsh are supported)'], [2, 'a usage error']]

const LS_USAGE = `wt ls [-a] [-p <name>] [--json]

Lists main and the worktrees of the current project, or of every project, with their changed files.`

const LS_EXITS: ExitRow[] = [[0, 'listed'], [1, 'a manifest did not load'], [2, 'a usage error']]

const PATH_USAGE = `wt path [task] [-p <name>]

Prints the directory of a worktree, or of main when no task is given.`

const PATH_EXITS: ExitRow[] = [[0, 'printed'], [1, 'no such worktree or project'], [2, 'a usage error']]

const INIT_USAGE = `wt init [dir] [--name <name>] [--print]

Drafts a JSON .wt.json manifest for a compose project in the directory (the current one by default). Plain git repos need no manifest at all.`

const INIT_EXITS: ExitRow[] = [[0, 'written or printed'], [1, 'the folder holds no compose project'], [2, 'a usage error']]

const RUN_USAGE = `wt run <task> [-p <name>] -- <command>...

Runs a command inside a worktree directory (or in its configured compose run service when .wt.json defines one). Use \`slot\` to queue heavy commands across sessions.`

const RUN_EXITS: ExitRow[] = [['its own', 'the code of the command it ran'], [1, 'setup failed'], [2, 'a usage error']]

const OPEN_USAGE = `wt open [task] [-p <name>]

Opens the worktree's main URL in the browser ($BROWSER, else the system's opener). The task defaults to the checkout the current directory is in, \`main\` naming main's.`

const OPEN_EXITS: ExitRow[] = [[0, 'browser started'], [1, 'no such worktree, no URL or no browser'], [2, 'a usage error']]

const CD_USAGE = `wt cd [task] [-p <name>]

Goes to a worktree's directory, or main's when no task is given. A program cannot change its shell's directory, so this runs in the shell function \`wt shell\` prints; run as a program, it says so.`

const CD_EXITS: ExitRow[] = [[0, 'changed directory'], [1, 'no such worktree or the shell function is missing'], [2, 'a usage error']]

const URL_USAGE = `wt url [task] [-p <name>]

Prints the URLs of a worktree.`

const URL_EXITS: ExitRow[] = [[0, 'printed'], [1, 'no such worktree or project'], [2, 'a usage error']]

const TASKS_USAGE = `wt tasks [-p <name>]

Prints the worktree names of the project, one per line, nothing when it has none.`

const TASKS_EXITS: ExitRow[] = [[0, 'printed'], [1, 'no such project or its manifest did not load'], [2, 'a usage error']]

process.exitCode = await runCli({
  name: APP,
  about: 'git worktrees of a compose project, each with its own stack, data and <task>.<host> subdomains beside main',
  replaces: 'a second clone, port juggling and a shared database to try a branch',
  examples: [['wt add planning', 'a worktree on wt/planning with its own stack'], ['wt up planning', 'start it'], ['wt rm planning', 'stop and delete it, keeping its branches']],
  commands: {
    add: {
      summary: 'create a worktree, copy its files and data from main, and route its subdomains',
      group: 'Worktrees',
      run: async (args) => {
        const { values, positionals: [task, branch] } = parse(args, ADD_USAGE, {
          project: PROJECT_OPTION,
          up: { type: 'boolean', description: 'start its stack once it is ready, as `wt up` does' },
          from: { type: 'string', description: 'the commit, branch or tag a new branch forks from, main\'s current commit by default' },
          bg: BG_OPTION,
        }, { positionals: ['<task>', '[branch]'], exits: ADD_EXITS })

        return guarded(async () => {
          const worktree = worktreeOf((await locate(currentDir(), values.project)).project, task)

          return asWorktreeJob(values.up ? 'add --up' : 'add', worktree, values, ['add', task, ...(branch === undefined ? [] : [branch]), ...(values.from === undefined ? [] : ['--from', values.from]), ...(values.up ? ['--up'] : [])], async () => (await commands()).addTask(task, branch, values))
        }, bgName(values, values.up ? 'add --up' : 'add', task))
      },
    },
    sync: {
      summary: 'provision a worktree again after a manifest change',
      group: 'Worktrees',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, SYNC_USAGE, { project: PROJECT_OPTION }, { positionals: ['[task]'], candidates: TASK, exits: SYNC_EXITS })

        return guarded(async () => {
          const worktree = await locateWorktree(currentDir(), task, values.project)

          assertWorktreeExists(worktree)

          return asWorktreeJob('sync', worktree, values, ['sync', worktree.task], async () => (await commands()).syncTask(worktree.task, values))
        })
      },
    },
    rm: {
      summary: 'delete a worktree (and its compose stack if any); -b deletes its branch too',
      group: 'Worktrees',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, RM_USAGE, {
          'project': PROJECT_OPTION,
          'force': { type: 'boolean', short: 'f', description: 'remove even with uncommitted changes or commits on no branch' },
          'delete-branch': { type: 'boolean', short: 'b', description: 'delete the worktree branch after removing the worktree' },
          'bg': BG_OPTION,
        }, { positionals: ['<task>'], candidates: TASK, exits: RM_EXITS })

        return guarded(async () => {
          const { assertRemovable, removeTask } = await commands()
          const worktree = await assertRemovable(task, values)
          const opts = { ...values, deleteBranch: values['delete-branch'] === true }

          return asWorktreeJob('rm', worktree, values, ['rm', task, ...(values.force ? ['--force'] : []), ...(values['delete-branch'] ? ['-b'] : [])], async () => removeTask(task, opts))
        }, bgName(values, 'rm', task))
      },
    },
    prune: {
      summary: 'remove what worktrees removed by hand left behind',
      group: 'Worktrees',
      run: async (args) => {
        const { values } = parse(args, PRUNE_USAGE, {
          project: PROJECT_OPTION,
          all: { type: 'boolean', short: 'a', description: 'every project, even from inside one' },
          yes: { type: 'boolean', short: 'y', description: 'remove without asking' },
        }, { positionals: [], exits: PRUNE_EXITS })

        return guarded(async () => prune(values))
      },
    },
    up: {
      summary: 'start a worktree stack',
      group: 'Stack and run',
      run: async args => startOrStop('up', args),
    },
    down: {
      summary: 'stop a worktree stack',
      group: 'Stack and run',
      run: async args => startOrStop('down', args),
    },
    logs: {
      summary: 'print the log of a worktree\'s last --bg job, or follow its stack\'s compose logs',
      group: 'Stack and run',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, LOGS_USAGE, {
          project: PROJECT_OPTION,
          follow: { type: 'boolean', short: 'f', description: 'follow the stack\'s compose logs instead, from their last 100 lines' },
        }, { positionals: ['[task]'], candidates: TASK, exits: LOGS_EXITS })

        return guarded(async () => {
          const worktree = await locateWorktree(currentDir(), task, values.project)

          assertWorktreeExists(worktree)

          if (values.follow)
            return (await import('./stack')).followLogs(worktree)

          const { printJobLog } = await printing()

          await printJobLog(worktree, await jobs())

          return 0
        })
      },
    },
    run: {
      summary: 'run a command inside a worktree directory (or its configured run service)',
      group: 'Stack and run',
      run: async (args) => {
        const { values, positionals: [task], rest } = parse(args, RUN_USAGE, { project: PROJECT_OPTION }, {
          positionals: ['<task>'],
          candidates: TASK,
          rest: true,
          exits: RUN_EXITS,
          examples: [['wt run planning -- bun test', 'run tests inside the planning worktree']],
        })

        if (rest === undefined || rest.length === 0)
          badUsage('give the command after --')

        return guarded(async () => (await import('./run')).runTask(task, rest, values.project))
      },
    },
    ls: {
      summary: 'list main and the worktrees of the current project, or of every project',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values } = parse(args, LS_USAGE, {
          project: PROJECT_OPTION,
          all: { type: 'boolean', short: 'a', description: 'every project, even from inside one' },
          json: jsonOption('{ project, checkouts }, project being the one the directory is in, null outside every one'),
        }, { positionals: [], exits: LS_EXITS })

        return guarded(async () => (await import('./list')).listWorktrees(values))
      },
    },
    tasks: {
      summary: 'print the worktree names of the project',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values } = parse(args, TASKS_USAGE, { project: PROJECT_OPTION }, { positionals: [], exits: TASKS_EXITS })

        return guarded(async () => (await printing()).printTasks(values))
      },
    },
    cd: {
      summary: 'go to a worktree, or main (through the shell function of `wt shell`)',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, CD_USAGE, { project: PROJECT_OPTION }, { positionals: ['[task]'], candidates: { '[task]': async () => [...await taskNames(), 'main'] }, exits: CD_EXITS })

        return guarded(async () => {
          const { printPath } = await printing()

          // Checked first, so a task that does not exist says so rather than the wrapper's absence
          await printPath(task, values)
          fail('cd needs the shell function `wt shell <shell>` prints, as a program cannot change its shell\'s directory', 1, 'cd to the path above')
        })
      },
    },
    path: {
      summary: 'print the directory of a worktree, or of main',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, PATH_USAGE, { project: PROJECT_OPTION }, { positionals: ['[task]'], candidates: TASK, exits: PATH_EXITS })

        return guarded(async () => (await printing()).printPath(task, values))
      },
    },
    open: {
      summary: 'open a worktree\'s main URL in the browser',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, OPEN_USAGE, { project: PROJECT_OPTION }, { positionals: ['[task]'], candidates: TASK, exits: OPEN_EXITS })

        return guarded(async () => (await printing()).openTask(task, values))
      },
    },
    url: {
      summary: 'print the URLs of a worktree',
      group: 'Inspect and navigate',
      run: async (args) => {
        const { values, positionals: [task] } = parse(args, URL_USAGE, { project: PROJECT_OPTION }, { positionals: ['[task]'], candidates: TASK, exits: URL_EXITS })

        return guarded(async () => (await printing()).printUrls(task, values))
      },
    },
    init: {
      summary: 'draft a manifest for the project checked out in a directory',
      group: 'Setup',
      run: async (args) => {
        const { values, positionals: [dir] } = parse(args, INIT_USAGE, {
          name: { type: 'string', description: 'the manifest\'s name, also hashed into the dev server port (the checkout\'s folder name)' },
          print: { type: 'boolean', description: 'print the draft instead of writing it' },
        }, { positionals: ['[dir]'], exits: INIT_EXITS })

        return guarded(async () => (await import('./init')).initProject(dir ?? currentDir(), values))
      },
    },
    shell: {
      summary: 'print the shell function letting `wt cd` change directory',
      group: 'Setup',
      run: async (args) => {
        const { positionals: [shell] } = parse(args, SHELL_USAGE, {}, { positionals: ['<shell>'], candidates: { '<shell>': async () => Promise.resolve(['fish', 'bash', 'zsh']) }, exits: SHELL_EXITS })

        return guarded(async () => {
          console.log((await import('./shell')).shellWrapper(shell))
        })
      },
    },
  },
  aliases: { list: 'ls' },
})
