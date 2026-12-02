import type { ExitRow } from '@kaynooo/cli-kit'
import type { Arg } from '@kaynooo/cli-kit/term-pick'
import type { Entry, Kind } from './jobs'
import { resolve as resolvePath } from 'node:path'
import process from 'node:process'
import { closest, fail, isInteractive, jsonOption, outputMode, paint, parse, printJson, table } from '@kaynooo/cli-kit'
import { argvIn, place, placeOptions, placeSettings, Stack } from '@kaynooo/cli-kit/compose'
import { byRecency, record, runs } from '@kaynooo/cli-kit/picker'
import { input } from '@kaynooo/cli-kit/prompt'
import { emit, list } from '@kaynooo/cli-kit/term-pick'
import { splitLast } from './j-args'
import { labelled, pickJob } from './job-picker'
import { everything, id, justFlags, key, readKind, resolve, shortest, signature } from './jobs'
import { hasConsole, sf } from './sf'

const usage = `j [name] [args...] [--in <service> | --host] [--list] [--json]
j sf [--service <name>] [command] [args...]
j -

Without a name, picks a recipe, script or task of this folder, its parents and its child folders and runs it, the ones run last first; without a terminal it lists them instead.
\`j -\` runs the last one again with the same arguments, \`j <name> [args...]\` runs without the picker, the words after the name filling the parameters in order.
\`j sf [command] [args...]\` (or \`j sf:<command>\`) picks or runs a Symfony \`bin/console\` command in the PHP compose service or local php.
The sources are a Justfile, a Makefile, package.json and composer.json scripts, deno tasks, a Taskfile, mise tasks, a pyproject and Symfony \`bin/console\`; a name several share offers them, unless qualified by its runner (\`just:check\`, \`sf:cache:clear\`).
A script runs in the compose service that bind-mounts its folder, a Justfile, Makefile, Taskfile or mise task on the host, as its recipes drive the stack; \`--in\` and \`--host\` override either.`

const EXITS: ExitRow[] = [['its own', 'the code of the command it ran'], [1, 'there is nothing to run here or nothing by that name']]

const options = {
  ...placeOptions,
  list: { type: 'boolean', short: 'l', description: 'list the jobs without opening the picker' },
  json: jsonOption('[{ id, key, runner, dir, name, doc, parameters }]'),
} as const

// The command it runs, then its body.
function preview(kind: Kind, dir: string, name: string): void {
  const entry = readKind(kind, dir).find(candidate => candidate.name === name)

  if (entry === undefined)
    return

  const colors = paint(process.stdout)

  console.log(`${colors.dim(`$ ${dir === '.' ? '' : `env -C ${dir} `}`)}${colors.bold([...entry.runner, entry.name].join(' '))}\n`)

  if (entry.body !== undefined)
    console.log(entry.body)
  else
    Bun.spawnSync(['just', ...justFlags(dir, dir === '.') ?? [], '--show', name], { stdout: 'inherit', stderr: 'inherit' })
}

// The qualified forms only for the keys that need one, each with the description fish shows beside it: the doc comment, else the runner.
function names(found: Entry[]): [name: string, description: string][] {
  const described = (entry: Entry) => entry.doc === null || entry.doc === '' ? entry.tag : entry.doc

  return [...new Set(found.map(key))].flatMap((name) => {
    const same = resolve(found, name)

    return same.length === 1
      ? [[name, described(same[0]!)] as [string, string]]
      : [[name, same.map(entry => entry.tag).join(', ')] as [string, string], ...same.map(entry => [id(entry), described(entry)] as [string, string])]
  })
}

// What Tab offers for the name: this folder's jobs and `-`, nothing where there are none to run.
function completions(): [string, string][] {
  try {
    return [...names(everything()), ...hasConsole() ? [['sf', 'pick or run a Symfony bin/console command'] as [string, string]] : [], ['-', 'the last one again, with its arguments']]
  }
  catch {
    return []
  }
}

// The rows term lists in place of the picker.
function listed(found: Entry[]) {
  const labels = labelled(found)

  return byRecency(found, runs('j'), id).map(entry => ({
    label: [labels ? entry.tag : '', key(entry), signature(entry)].filter(Boolean).join(' '),
    hint: entry.doc ?? '',
    typed: shortest(found, entry),
    preview: ['--show', entry.kind, entry.dir, entry.name],
    editsTyped: true,
  }))
}

function listing(found: Entry[]): string {
  const colors = paint(process.stdout)
  const labels = labelled(found)

  return table(found.map(entry => [...labels ? [entry.tag] : [], key(entry), signature(entry), colors.dim(entry.doc ?? '')]))
}

function entriesJson(found: Entry[]) {
  return found.map(each => ({ id: id(each), key: key(each), runner: each.tag, dir: each.dir, name: each.name, doc: each.doc, parameters: each.parameters }))
}

// The words typed after the name fill its parameters in order, so only the required ones past them are asked for.
function missing(entry: Entry, given: string[]): string[] {
  return entry.parameters.slice(given.length).filter(parameter => parameter.default === null && parameter.kind === 'singular').map(parameter => parameter.name)
}

function commandOf<T extends Arg>(entry: Entry, args: T[]): (string | T)[] {
  const separated = entry.separated && args.length > 0 ? ['--'] : []

  return [...entry.dir === '.' ? [] : ['env', '-C', entry.dir], ...entry.runner, entry.name, ...separated, ...args]
}

export async function j(argv: string[]): Promise<number> {
  const [flag = ''] = argv

  if (flag === 'sf')
    return sf(argv.slice(1))

  if (flag === '--show') {
    const [kind = 'just', dir = '.', name = ''] = argv.slice(1)

    preview(kind as Kind, dir, name)

    return 0
  }

  if (flag === '--record') {
    record('j', { id: argv[1] ?? '', args: argv.slice(2) })

    return 0
  }

  // `term-pick` calls `j --list` on a piped stdout; a human terminal, an agent, or `--list --json` gets normal output instead of the raw picker protocol.
  const termList = argv.length === 1 && flag === '--list' && outputMode(process.stdout) === 'pipe'

  if (termList || flag === '--names') {
    const found = everything()

    if (found.length === 0)
      fail('nothing to run here: no recipe, target, script or task', 1)

    if (termList)
      list(listed(found))
    else
      console.log(names(found).map(([name, description]) => `${name}\t${description}`).join('\n'))

    return 0
  }

  // The protocol the tmux picker reads instead of running the command: its mode, the words typed back, the id to record and the command's words, `?name` for a parameter to ask.
  const emitting = flag === '--emit'
  const args = emitting ? argv.slice(1) : argv
  const last = splitLast(args, options)
  const parsed = parse(last ? last.own : args, usage, options, {
    exits: EXITS,
    positionals: ['[name]'],
    candidates: { '[name]': completions },
    trailing: true,
    replaces: 'reading the Justfile, Makefile, package.json scripts or composer scripts to find what to run, then retyping it',
    examples: ['j', ['j test', 'run the test recipe, script or task'], ['j --in app test', 'run inside the app compose service'], ['j api/test --watch', 'a child folder\'s, with an argument'], ['j just:check', 'the one of a runner, when several share the name'], ['j -', 'the last one again']],
  })
  const settings = placeSettings(parsed.values)
  const named = last ? '-' : parsed.positionals[0]
  const given = last ? last.rest : parsed.rest ?? []

  if (named !== undefined && named.startsWith('sf:')) {
    const sfArgs = [...(settings.service === undefined ? [] : ['--service', settings.service]), ...(settings.host === true ? ['--host'] : []), named.slice(3), ...given]

    return sf(emitting ? ['--emit', ...sfArgs] : sfArgs)
  }

  const found = everything()

  if (found.length === 0) {
    if (hasConsole()) {
      const sfArgs = [
        ...(settings.service === undefined ? [] : ['--service', settings.service]),
        ...(settings.host === true ? ['--host'] : []),
        ...(parsed.values.list === true ? ['--list'] : []),
        ...(parsed.values.json === true ? ['--json'] : []),
        ...(named === undefined ? [] : [named]),
        ...given,
      ]

      return sf(emitting ? ['--emit', ...sfArgs] : sfArgs)
    }

    fail('nothing to run here: no recipe, target, script or task', 1)
  }

  const previous = runs('j')
  const interactive = isInteractive() && parsed.values.json !== true && parsed.values.list !== true
  let entry: Entry | undefined
  let words = given

  if (named === '-') {
    const earlier = previous[0]

    entry = earlier && found.find(candidate => id(candidate) === earlier.id)

    if (entry === undefined)
      fail(earlier ? `${earlier.id} is gone` : 'nothing run here yet', 1)

    words = [...earlier!.args, ...given]
  }
  else if (named === undefined) {
    if (!interactive) {
      if (emitting)
        fail('the picker needs a terminal', 1)

      if (parsed.values.json === true)
        printJson(entriesJson(found))
      else
        console.log(listing(found))

      return 0
    }

    entry = await pickJob(byRecency(found, previous, id))
  }
  else {
    // A job on the command line runs as named, the picker only opens for a name several entries share.
    const matching = resolve(found, named)

    if (matching.length === 0) {
      const nearest = closest(named, found.map(key))

      fail(`nothing named ${named}${nearest === undefined ? '' : `, did you mean ${nearest}?`}`, 1)
    }

    if (matching.length > 1 && !interactive)
      fail(`${named} is several: ${matching.map(id).join(', ')}`, 1, 'qualify it with its runner')

    entry = matching.length === 1 ? matching[0] : await pickJob(matching, true)
  }

  if (entry === undefined)
    return 1

  const typed = shortest(found, entry)
  const asks = missing(entry, words)

  if (emitting) {
    emit('run', typed, id(entry), commandOf(entry, [...words.map(word => ({ given: word })), ...asks.map(ask => ({ ask }))]))

    return 0
  }

  const answers: string[] = []

  for (const ask of asks) {
    const answer = await input(ask, { history: `j ${id(entry)} ${ask}`, hint: `pass ${ask} as an argument after \`j ${typed}\`` })

    if (answer === undefined)
      return 1

    answers.push(answer)
  }

  const all = [...words, ...answers]

  record('j', { id: id(entry), args: all })

  const entryDir = resolvePath(entry.dir)
  const placement = await place(entryDir, entry.runner[0] ?? '', settings)

  if (placement !== undefined) {
    const down = await new Stack().problem(placement)

    if (down !== undefined)
      fail(down, 1)

    const separated = entry.separated && all.length > 0 ? ['--'] : []
    const inner = [...entry.runner, entry.name, ...separated, ...all]

    return Bun.spawn(argvIn(placement, inner), { cwd: placement.composeDir, stdio: ['inherit', 'inherit', 'inherit'] }).exited
  }

  return Bun.spawn(commandOf(entry, all), { stdio: ['inherit', 'inherit', 'inherit'] }).exited
}
