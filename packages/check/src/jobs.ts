// Everything `j` can run, read from the files declaring it: a justfile, a makefile, the scripts of a package.json, a composer.json and a deno.json, a Taskfile, mise tasks and a pyproject.
// Each reader takes the folder to read and whether it is the one `j` runs from: that one also looks up the parents for a manifest, the way the runners themselves do, while a child folder only counts the files it holds.

import type { Parameter } from './manifests'
import { join } from 'node:path'
import { warn } from '@kaynooo/cli-kit'
import { folders, readComposerManifest, readDenoManifest, readJustManifest, readMakefileManifest, readMiseManifest, readPackageManifest, readPyprojectManifest, readTaskfileManifest } from './manifests'

export { showMakefileTarget as show, makefileTargets as targets } from './makefile'
export { children, folders, justFlags, locate, manager, type Parameter, workspaces } from './manifests'

export type Kind = 'just' | 'make' | 'package' | 'composer' | 'deno' | 'task' | 'mise' | 'poe' | 'uv'

export interface Entry {
  kind: Kind
  // The runner's own name, which qualifies the entry on the command line and labels its line in the picker.
  tag: string
  runner: string[]
  // For the runners that take the flags after the name for their own, so the arguments go after a `--`.
  separated: boolean
  // Where it runs from, relative to the folder `j` runs from, `.` for that one.
  dir: string
  name: string
  doc: string | null
  parameters: Parameter[]
  // What the preview shows, left out for just, whose `--show` prints it better.
  body?: string
}

type Item = Pick<Entry, 'name'> & Partial<Pick<Entry, 'doc' | 'body' | 'parameters'>>
type Reader = (dir: string, here: boolean) => Entry[]

const QUALIFIED = /^([a-z]+):(?!:)(.+)$/

function build(base: Pick<Entry, 'kind' | 'tag' | 'runner' | 'separated' | 'dir'>, items: Item[]): Entry[] {
  return items.map(item => ({ ...base, doc: null, parameters: [], ...item }))
}

function just(dir: string, here: boolean): Entry[] {
  const found = readJustManifest(dir, here)

  if (found === undefined)
    return []

  return build({ kind: 'just', tag: 'just', runner: ['just'], separated: false, dir }, found.recipes)
}

function make(dir: string): Entry[] {
  const found = readMakefileManifest(dir)

  if (found === undefined)
    return []

  return build({ kind: 'make', tag: 'make', runner: ['make'], separated: false, dir }, found.targets)
}

// npm takes the flags after the script for its own, the other managers pass them on.
function packageScripts(dir: string, here: boolean): Entry[] {
  const found = readPackageManifest(dir, here)

  if (found === undefined)
    return []

  return build({ kind: 'package', tag: found.tool, runner: [found.tool, 'run'], separated: found.tool === 'npm', dir: found.dir }, found.scripts.map(({ name, body }) => ({ name, body })))
}

// Composer reads the options after the script as its own, and documents a script in `scripts-descriptions`.
function composer(dir: string, here: boolean): Entry[] {
  const found = readComposerManifest(dir, here)

  if (found === undefined)
    return []

  return build({ kind: 'composer', tag: 'composer', runner: ['composer', 'run'], separated: true, dir: found.dir }, found.scripts)
}

// A deno task is a command, or a table holding one with its description.
function deno(dir: string, here: boolean): Entry[] {
  const found = readDenoManifest(dir, here)

  if (found === undefined)
    return []

  return build({ kind: 'deno', tag: 'deno', runner: ['deno', 'task'], separated: false, dir: found.dir }, found.tasks)
}

// The tasks of the Taskfile itself, read from its YAML since `task` may not be installed to list them; the ones its `includes` bring in are left out.
// Task hands the arguments after a `--` to the task as `CLI_ARGS`.
function taskfile(dir: string, here: boolean): Entry[] {
  const found = readTaskfileManifest(dir, here)

  if (found === undefined)
    return []

  return build({ kind: 'task', tag: 'task', runner: ['task'], separated: true, dir: found.dir }, found.tasks)
}

// Mise merges the tasks of every config up the parents and the global one, which is what the folder `j` runs from gets.
// A child folder keeps only the tasks it defines, the rest already being listed here.
function mise(dir: string, here: boolean): Entry[] {
  const items = readMiseManifest(dir, here)

  if (items.length === 0)
    return []

  return build({ kind: 'mise', tag: 'mise', runner: ['mise', 'run'], separated: false, dir }, items)
}

// Poe tasks, run through uv when the project has a `uv.lock`, a leading `_` marking the private ones; and the entry points of `[project.scripts]`, which only exist inside the project's environment.
function pyproject(dir: string, here: boolean): Entry[] {
  const found = readPyprojectManifest(dir, here)

  if (found === undefined)
    return []

  return [
    ...build({ kind: 'poe', tag: 'poe', runner: found.uv ? ['uv', 'run', 'poe'] : ['poe'], separated: false, dir: found.dir }, found.poe),
    ...build({ kind: 'uv', tag: 'uv', runner: ['uv', 'run'], separated: false, dir: found.dir }, found.scripts),
  ]
}

// In the order a name several of them share offers them.
const READERS = [just, make, packageScripts, composer, deno, taskfile, mise, pyproject]

const READER_OF: Record<Kind, Reader> = {
  just,
  make,
  package: packageScripts,
  composer,
  deno,
  task: taskfile,
  mise,
  poe: pyproject,
  uv: pyproject,
}

// The file each reader parses, named when it is skipped.
const MANIFEST_OF = new Map<Reader, string>([[just, 'justfile'], [make, 'Makefile'], [packageScripts, 'package.json'], [composer, 'composer.json'], [deno, 'deno.json'], [taskfile, 'Taskfile.yml'], [mise, 'mise.toml'], [pyproject, 'pyproject.toml']])

// What the folder `j` runs from offers, its parents included, then each child folder.
// A manifest that does not parse drops its own entries, not the whole listing.
function guarded(reader: Reader, dir: string, here: boolean, isWarned = false): Entry[] {
  try {
    return reader(dir, here)
  }
  catch (error) {
    if (isWarned)
      warn(`j: skipped ${join(dir, MANIFEST_OF.get(reader) ?? 'a manifest')}, it does not parse (${error instanceof Error ? error.message : String(error)})`)

    return []
  }
}

export function everything(cwd = '.'): Entry[] {
  const here = READERS.flatMap(reader => guarded(reader, cwd, true, true))
  const below = folders(cwd).flatMap(dir => READERS.flatMap(reader => guarded(reader, cwd === '.' ? dir : join(cwd, dir), false, true)))
  const seen = new Set<string>()

  return [...here, ...below].filter((entry) => {
    const id = `${entry.kind}\t${entry.dir}\t${entry.name}`
    const fresh = !seen.has(id)

    seen.add(id)

    return fresh
  })
}

// The entries of one kind in one folder, which is all the preview of a line needs to read again.
export function readKind(kind: Kind, dir: string): Entry[] {
  return guarded(READER_OF[kind], dir, dir === '.').filter(entry => entry.kind === kind)
}

export function key(entry: Entry): string {
  return entry.dir === '.' ? entry.name : `${entry.dir}/${entry.name}`
}

export function id(entry: Entry): string {
  return `${entry.tag}:${key(entry)}`
}

// A key finds the entry of this folder before the same name in a child folder, which is only reached by name when this one has none.
export function resolve(entries: Entry[], named: string): Entry[] {
  const qualified = QUALIFIED.exec(named)
  const tagged = qualified && entries.some(entry => entry.tag === qualified[1]) ? qualified : undefined
  const pool = tagged ? entries.filter(entry => entry.tag === tagged[1]) : entries
  const rest = tagged ? tagged[2]! : named
  const exact = pool.filter(entry => key(entry) === rest)

  return exact.length > 0 ? exact : pool.filter(entry => entry.name === rest)
}

// The key alone when it finds only this entry, qualified by the runner otherwise.
export function shortest(entries: Entry[], entry: Entry): string {
  const found = resolve(entries, key(entry))

  return found.length === 1 && found[0] === entry ? key(entry) : id(entry)
}

// Required parameters read as `<name>`, the ones just can do without as `[name]`.
export function signature(entry: Entry): string {
  return entry.parameters
    .map(parameter => (parameter.default === null && parameter.kind === 'singular' ? `<${parameter.name}>` : `[${parameter.name}]`))
    .join(' ')
}
