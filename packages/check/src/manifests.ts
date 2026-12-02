// Shared manifest discovery and parsing for both `check` and `j`: package.json, composer.json, deno.json(c), Justfile, Makefile, Taskfile, mise and pyproject.toml.

import type { MakefileTarget } from './makefile'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { ignoredFolders } from '@kaynooo/cli-kit'
import { MAKEFILES, makefileTargets, showMakefileTarget, withIncludes } from './makefile'

export { MAKEFILES } from './makefile'

export type Manager = 'bun' | 'pnpm' | 'yarn' | 'npm'
export type Table = Record<string, unknown>

export interface Parameter {
  name: string
  default: unknown
  kind: 'singular' | 'plus' | 'star'
}

export interface JustRecipe {
  name: string
  doc: string | null
  parameters: Parameter[]
}

export interface PackageManifest {
  file: string
  dir: string
  tool: Manager
  scripts: { name: string, raw: unknown, body: string }[]
}

export interface ComposerManifest {
  file: string
  dir: string
  scripts: { name: string, doc: string | null, body: string }[]
}

export interface DenoManifest {
  file: string
  filename: string
  dir: string
  tasks: { name: string, doc: string | null, body: string }[]
}

export interface JustManifest {
  file?: string
  dir: string
  recipes: JustRecipe[]
}

export interface MakefileManifest {
  file: string
  dir: string
  source: string
  targets: (MakefileTarget & { body: string })[]
}

export interface TaskfileManifest {
  file: string
  dir: string
  tasks: { name: string, doc: string | null, body: string }[]
}

export interface MiseTaskItem {
  name: string
  doc: string | null
  body: string
}

export interface PyprojectManifest {
  file: string
  dir: string
  text: string
  uv: boolean
  poe: { name: string, doc: string | null, body: string }[]
  scripts: { name: string, body: string }[]
}

interface RawJustRecipe {
  namepath: string
  doc: string | null
  private: boolean
  parameters: Parameter[]
}

interface JustDump {
  recipes: Record<string, RawJustRecipe>
  modules: Record<string, JustDump>
}

interface RawMiseTask {
  name: string
  description: string
  source: string
  hide: boolean
  global: boolean
  run: string[]
  file: string | null
}

export const JUSTFILES = ['justfile', 'Justfile', '.justfile']
export const JUSTFILE_RE = /^\.?justfile$/i
export const DENO_FILES = ['deno.json', 'deno.jsonc']
export const TASKFILES = ['Taskfile.yml', 'taskfile.yml', 'Taskfile.yaml', 'taskfile.yaml', 'Taskfile.dist.yml', 'taskfile.dist.yml', 'Taskfile.dist.yaml', 'taskfile.dist.yaml']
export const MISE_FILES = ['mise.toml', '.mise.toml', 'mise.local.toml', '.mise.local.toml', 'mise', '.mise', 'mise-tasks', '.mise-tasks', '.config/mise.toml', '.config/mise']

// Yarn 1 and yarn 2+ share `yarn.lock`, and `yarn run` alike.
const LOCKFILES: [string, Manager][] = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
]

const TOOL_TIMEOUT_MS = 10_000
const JUST_FALLBACK_RECIPE = /^@?([\w-]+)(?:[ \t][^:=\n]*)?:(?!=)/gm
const TRAILING_SLASHES = /\/+$/
const VERSION_SUFFIX = /@.*/

function listEntries(dir: string): string[] {
  try {
    return readdirSync(dir)
  }
  catch {
    return []
  }
}

export function table(value: unknown): Table {
  return value !== null && typeof value === 'object' ? value as Table : {}
}

// A script is a command, a list of them, or a table holding one, whose other keys the preview shows as they are.
export function textOf(value: unknown): string {
  if (typeof value === 'string')
    return value

  if (Array.isArray(value) && value.every(line => typeof line === 'string'))
    return value.join('\n')

  return Bun.YAML.stringify(value, null, 2) ?? ''
}

export function field(value: unknown, key: string): string | null {
  const found = value !== null && typeof value === 'object' ? (value as Table)[key] : undefined

  return typeof found === 'string' ? found : null
}

// The first of `names` in `dir`, and when `climb` is true, in the nearest parent holding one, no higher than the repository root.
export function locate(dir: string, climb: boolean, names: readonly string[]): string | undefined {
  for (let current = dir; ; current = join(current, '..')) {
    const found = names.find(name => existsSync(join(current, name)))

    if (found !== undefined)
      return join(current, found)

    const absolute = resolvePath(current)

    if (!climb || existsSync(join(current, '.git')) || dirname(absolute) === absolute)
      return undefined
  }
}

// The `packageManager` field corepack goes by, then the nearest lockfile, looked for up the parents since a workspace package keeps it at the root.
// Bun when neither says.
export function manager(dir: string, manifest: Table): Manager {
  const declared = typeof manifest.packageManager === 'string' ? manifest.packageManager.replace(VERSION_SUFFIX, '') : undefined
  const known = LOCKFILES.find(([, name]) => name === declared)

  if (known !== undefined)
    return known[1]

  for (let current = resolvePath(dir); ; current = dirname(current)) {
    const found = LOCKFILES.find(([file]) => existsSync(join(current, file)))

    if (found !== undefined)
      return found[1]

    if (dirname(current) === current)
      return 'bun'
  }
}

// The direct children, hidden and built ones aside.
export function children(dir = '.', extraIgnored: string[] = []): string[] {
  const ignored = ignoredFolders(extraIgnored)

  return readdirSync(dir, { withFileTypes: true })
    .filter(child => child.isDirectory() && !child.name.startsWith('.') && !ignored.has(child.name))
    .map(child => child.name)
    .toSorted()
}

// The value of a file read and parsed, the fallback when it is missing or malformed.
function readOr<T>(read: () => T, fallback: T): T {
  try {
    return read()
  }
  catch {
    return fallback
  }
}

// The package folders the workspace globs of a package.json or a pnpm-workspace.yaml name, which may sit deeper than the direct children.
export function workspaces(dir = '.'): string[] {
  const manifest = readOr<Table>(() => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as Table, {})
  const declared = Array.isArray(manifest.workspaces) ? manifest.workspaces : table(manifest.workspaces).packages
  const pnpm = readOr(() => table(Bun.YAML.parse(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf-8'))).packages, undefined)
  const patterns = [declared, pnpm].flatMap(value => (Array.isArray(value) ? value.filter((pattern): pattern is string => typeof pattern === 'string') : []))
  const excluded = patterns.filter(pattern => pattern.startsWith('!')).map(pattern => new Bun.Glob(pattern.slice(1)))

  return patterns
    .filter(pattern => !pattern.startsWith('!'))
    .flatMap(pattern => [...new Bun.Glob(`${pattern.replace(TRAILING_SLASHES, '')}/package.json`).scanSync({ cwd: dir })].map(file => dirname(file)))
    .filter(found => !found.split('/').includes('node_modules') && !excluded.some(glob => glob.match(found)))
}

// The direct children, then the workspace packages deeper down.
export function folders(dir = '.'): string[] {
  return [...new Set([...children(dir), ...workspaces(dir)])].filter(found => found !== '.')
}

// Module recipes are addressed as `module::recipe`, which is exactly the namepath just gives them.
function dumpRecipes(tree: JustDump): RawJustRecipe[] {
  return [...Object.values(tree.recipes ?? {}).filter(recipe => !recipe.private), ...Object.values(tree.modules ?? {}).flatMap(module => dumpRecipes(module))]
}

// The justfile of a child folder is named, since just would otherwise look up the parents and find the one here.
export function justFlags(dir: string, here: boolean): string[] | undefined {
  if (here)
    return []

  const file = listEntries(dir).find(name => JUSTFILE_RE.test(name))

  return file === undefined ? undefined : ['--justfile', join(dir, file)]
}

export function readPackageManifest(dir: string, climb = false): PackageManifest | undefined {
  const file = locate(dir, climb, ['package.json'])

  if (file === undefined)
    return undefined

  const manifest = table(JSON.parse(readFileSync(file, 'utf-8')))
  const manifestDir = dirname(file)
  const tool = manager(manifestDir, manifest)
  const scripts = Object.entries(table(manifest.scripts)).map(([name, raw]) => ({ name, raw, body: textOf(raw) }))

  return { file, dir: manifestDir, tool, scripts }
}

export function readComposerManifest(dir: string, climb = false): ComposerManifest | undefined {
  const file = locate(dir, climb, ['composer.json'])

  if (file === undefined)
    return undefined

  const manifest = table(JSON.parse(readFileSync(file, 'utf-8')))
  const descriptions = table(manifest['scripts-descriptions'])
  const scripts = Object.entries(table(manifest.scripts)).map(([name, raw]) => ({ name, doc: field(descriptions, name), body: textOf(raw) }))

  return { file, dir: dirname(file), scripts }
}

export function readDenoManifest(dir: string, climb = false): DenoManifest | undefined {
  const file = locate(dir, climb, DENO_FILES)

  if (file === undefined)
    return undefined

  const manifest = table(Bun.JSONC.parse(readFileSync(file, 'utf-8')))
  const tasks = Object.entries(table(manifest.tasks)).map(([name, task]) => ({ name, doc: field(task, 'description'), body: field(task, 'command') ?? textOf(task) }))

  return { file, filename: basename(file), dir: dirname(file), tasks }
}

export function readJustManifest(dir: string, climb = false, fallbackText = false): JustManifest | undefined {
  const localFile = climb ? undefined : listEntries(dir).find(name => JUSTFILE_RE.test(name))

  if (!climb && localFile === undefined)
    return undefined

  const fallback = (): JustManifest | undefined => {
    if (!fallbackText || localFile === undefined)
      return undefined

    const text = readFileSync(join(dir, localFile), 'utf-8')
    const recipes = [...text.matchAll(JUST_FALLBACK_RECIPE)].map(match => ({ name: match[1] ?? '', doc: null, parameters: [] }))

    return { file: localFile, dir, recipes }
  }

  if (Bun.which('just') === null)
    return fallback()

  try {
    const argv = ['just', ...(localFile === undefined ? [] : ['--justfile', localFile]), '--dump', '--dump-format', 'json']
    const proc = Bun.spawnSync(argv, { cwd: dir, stderr: 'pipe', timeout: TOOL_TIMEOUT_MS })

    if (!proc.success)
      return fallback()

    const dump = JSON.parse(proc.stdout.toString()) as JustDump
    const recipes = dumpRecipes(dump).map(recipe => ({ name: recipe.namepath, doc: recipe.doc, parameters: recipe.parameters ?? [] }))

    return { ...(localFile === undefined ? {} : { file: localFile }), dir, recipes }
  }
  catch {
    return fallback()
  }
}

// Make reads the makefile of its own folder only, so no parent is looked up.
export function readMakefileManifest(dir: string): MakefileManifest | undefined {
  const file = MAKEFILES.find(name => existsSync(join(dir, name)))

  if (file === undefined)
    return undefined

  const path = resolvePath(dir, file)
  const source = withIncludes(readFileSync(path, 'utf-8'), dir, new Set([path]))
  const targets = makefileTargets(source).map(target => ({ ...target, body: showMakefileTarget(source, target.name) }))

  return { file, dir, source, targets }
}

export function readTaskfileManifest(dir: string, climb = false): TaskfileManifest | undefined {
  const file = locate(dir, climb, TASKFILES)

  if (file === undefined)
    return undefined

  const tasks = table((Bun.YAML.parse(readFileSync(file, 'utf-8')) as Table | null)?.tasks)
  const items = Object.entries(tasks)
    .filter(([, task]) => !(task !== null && typeof task === 'object' && (task as Table).internal === true))
    .map(([name, task]) => ({ name, doc: field(task, 'desc') ?? field(task, 'summary'), body: textOf(task) }))

  return { file, dir: dirname(file), tasks: items }
}

export function readMiseManifest(dir: string, climb = false): MiseTaskItem[] {
  if (Bun.which('mise') === null || (!climb && !MISE_FILES.some(name => existsSync(join(dir, name)))))
    return []

  try {
    const proc = Bun.spawnSync(['mise', 'tasks', 'ls', '--json'], { cwd: dir, stderr: 'pipe', timeout: TOOL_TIMEOUT_MS })

    if (!proc.success)
      return []

    const root = `${resolvePath(dir)}/`

    return (JSON.parse(proc.stdout.toString()) as RawMiseTask[])
      .filter(task => !task.hide && (climb || (!task.global && task.source.startsWith(root))))
      .map(task => ({ name: task.name, doc: task.description || null, body: task.file ?? task.run.join('\n') }))
  }
  catch {
    return []
  }
}

export function readPyprojectManifest(dir: string, climb = false): PyprojectManifest | undefined {
  const file = locate(dir, climb, ['pyproject.toml'])

  if (file === undefined)
    return undefined

  const text = readFileSync(file, 'utf-8')
  const manifest = table(Bun.TOML.parse(text))
  const tool = table(manifest.tool)
  const project = table(manifest.project)
  const manifestDir = dirname(file)
  const uv = locate(manifestDir, true, ['uv.lock']) !== undefined
  const poe = Object.entries(table(table(tool.poe).tasks))
    .filter(([name]) => !name.startsWith('_'))
    .map(([name, task]) => ({ name, doc: field(task, 'help'), body: field(task, 'cmd') ?? field(task, 'shell') ?? textOf(task) }))
  const scripts = Object.entries(table(project.scripts)).map(([name, target]) => ({ name, body: textOf(target) }))

  return { file, dir: manifestDir, text, uv, poe, scripts }
}
