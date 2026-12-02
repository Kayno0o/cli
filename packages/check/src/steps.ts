import { existsSync, readFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { fail } from '@kaynooo/cli-kit'
import { children, folders, locate, readComposerManifest, readDenoManifest, readJustManifest, readMakefileManifest, readMiseManifest, readPackageManifest, readPyprojectManifest, readTaskfileManifest, workspaces } from './manifests'

export { MAKEFILES } from './manifests'

export interface Step {
  name: string
  // Run through `sh -c`.
  command: string
  source: string
}

export interface CheckConfig {
  steps?: Record<string, string | null>
  fixers?: Record<string, string | null>
  only?: string[]
  parallel?: boolean
  failFast?: boolean
  timeout?: string
  lock?: string
  base?: string
}

// Validation steps in the order they run.
export const STEP_NAMES = ['check', 'typecheck', 'lint', 'fmt', 'test'] as const
// The scripts or recipes a step runs, in order of preference, when not the one bearing its name: `fmt` runs a format check, never the `fmt` script rewriting the files.
const STEP_SOURCES: Record<string, string[]> = { fmt: ['fmt:check', 'format:check', 'fmt-check', 'format-check'] }

const CHECKRC_FILES = ['.checkrc.jsonc', '.checkrc.json']
const TASK_RUNNERS = new Set(['Justfile', 'Makefile', 'Taskfile', 'mise'])

export const CS_FIXER_CONFIGS = ['.php-cs-fixer.php', '.php-cs-fixer.dist.php']
const PHPSTAN_CONFIGS = ['phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon']
const PHPUNIT_CONFIGS = ['phpunit.xml', 'phpunit.xml.dist', 'phpunit.dist.xml']
const RUFF_CONFIGS = ['ruff.toml', '.ruff.toml']
const PYTEST_CONFIGS = ['pytest.ini', 'conftest.py']
const MYPY_CONFIGS = ['mypy.ini', '.mypy.ini']
const RUFF_SECTION = /^\[tool\.ruff/m
const PYTEST_SECTION = /^\[tool\.pytest/m
const MYPY_SECTION = /^\[tool\.mypy/m

// The first of the files that exists in the folder, with its text.
export async function readFirst(dir: string, files: string[]): Promise<{ file: string, text: string } | undefined> {
  for (const file of files) {
    const handle = Bun.file(join(dir, file))

    if (await handle.exists())
      return { file, text: await handle.text() }
  }

  return undefined
}

export async function read(dir: string, ...files: string[]): Promise<string | undefined> {
  for (const file of files) {
    const handle = Bun.file(join(dir, file))

    if (await handle.exists())
      return handle.text()
  }

  return undefined
}

// Optional per-project overrides from .checkrc.json or .checkrc.jsonc.
export async function loadCheckConfig(dir: string): Promise<CheckConfig | undefined> {
  const found = await readFirst(dir, CHECKRC_FILES)

  if (found === undefined)
    return undefined

  try {
    const parsed: unknown = Bun.JSONC.parse(found.text)

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      fail(`${found.file} must be a JSON object`)

    return parsed
  }
  catch (error) {
    fail(`${found.file} is not valid JSONC: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// A script that calls the bin running it would recurse.
function callsSelf(value: unknown, bin: string): boolean {
  return typeof value === 'string' && (value === bin || value.startsWith(`${bin} `) || value.startsWith(`${bin}\t`))
}

function readJsonOrFail<T>(file: string, reader: () => T): T {
  try {
    return reader()
  }
  catch {
    fail(`${file} is not valid JSON`)
  }
}

function readOptional<T>(reader: () => T): T | undefined {
  try {
    return reader()
  }
  catch {
    return undefined
  }
}

// Every script, recipe and target each source offers, in source order, but a package.json script calling `bin`.
export async function candidates(dir: string, bin: string, includeNative = false): Promise<Step[]> {
  const steps: Step[] = []

  // Scripts go through the repo's detected package manager (lockfile or packageManager field, defaulting to bun).
  const pkg = readJsonOrFail('package.json', () => readPackageManifest(dir, false))

  if (pkg !== undefined) {
    for (const script of pkg.scripts) {
      if (!callsSelf(script.raw, bin))
        steps.push({ name: script.name, command: `${pkg.tool} run ${script.name}`, source: 'package.json' })
    }
  }

  const composer = readJsonOrFail('composer.json', () => readComposerManifest(dir, false))

  if (composer !== undefined) {
    for (const script of composer.scripts)
      steps.push({ name: script.name, command: `composer run ${script.name}`, source: 'composer.json' })
  }

  const deno = readOptional(() => readDenoManifest(dir, false))

  if (deno !== undefined) {
    for (const task of deno.tasks)
      steps.push({ name: task.name, command: `deno task ${task.name}`, source: deno.filename })
  }

  const just = readJustManifest(dir, false, true)

  if (just !== undefined) {
    for (const recipe of just.recipes) {
      if (recipe.parameters.every(parameter => parameter.default !== null || parameter.kind === 'star'))
        steps.push({ name: recipe.name, command: `just ${recipe.name}`, source: 'Justfile' })
    }
  }

  const makefile = readOptional(() => readMakefileManifest(dir))

  if (makefile !== undefined) {
    for (const target of makefile.targets)
      steps.push({ name: target.name, command: `make ${target.name}`, source: 'Makefile' })
  }

  const taskfile = readOptional(() => readTaskfileManifest(dir, false))

  if (taskfile !== undefined) {
    for (const task of taskfile.tasks)
      steps.push({ name: task.name, command: `task ${task.name}`, source: 'Taskfile' })
  }

  for (const task of readMiseManifest(dir, false))
    steps.push({ name: task.name, command: `mise run ${task.name}`, source: 'mise' })

  const pyproject = readOptional(() => readPyprojectManifest(dir, false))

  if (pyproject !== undefined) {
    const runner = pyproject.uv ? 'uv run poe' : 'poe'

    for (const task of pyproject.poe)
      steps.push({ name: task.name, command: `${runner} ${task.name}`, source: 'pyproject.toml' })
  }

  steps.push(...await phpSteps(dir))

  if (includeNative)
    steps.push(...await nativeSteps(dir, pyproject?.text ?? await read(dir, 'pyproject.toml')))

  return steps
}

// The first of the files that exists in the folder.
export async function firstFile(dir: string, names: string[]): Promise<string | undefined> {
  for (const name of names) {
    if (await Bun.file(join(dir, name)).exists())
      return name
  }

  return undefined
}

// The PHP tools a folder configures, last in line so that a composer script of the same name wins.
async function phpSteps(dir: string): Promise<Step[]> {
  const steps: Step[] = []
  const phpstan = await firstFile(dir, PHPSTAN_CONFIGS)
  const csFixer = await firstFile(dir, CS_FIXER_CONFIGS)
  const phpunit = await firstFile(dir, PHPUNIT_CONFIGS)

  if (phpstan !== undefined)
    steps.push({ name: 'typecheck', command: 'vendor/bin/phpstan analyse --no-progress --memory-limit=1G', source: phpstan })

  if (csFixer !== undefined)
    steps.push({ name: 'lint', command: 'vendor/bin/php-cs-fixer fix --dry-run -v', source: csFixer })

  if (phpunit !== undefined)
    steps.push({ name: 'test', command: 'vendor/bin/phpunit', source: phpunit })

  return steps
}

// Native Go, Rust, and Python validation steps when no explicit script/recipe defines them.
async function nativeSteps(dir: string, pyprojectText: string | undefined): Promise<Step[]> {
  const steps: Step[] = []

  if (existsSync(join(dir, 'go.mod'))) {
    steps.push({ name: 'lint', command: 'go vet ./...', source: 'go.mod' })
    steps.push({ name: 'test', command: 'go test ./...', source: 'go.mod' })
  }

  if (existsSync(join(dir, 'Cargo.toml'))) {
    steps.push({ name: 'check', command: 'cargo check', source: 'Cargo.toml' })
    steps.push({ name: 'lint', command: 'cargo clippy', source: 'Cargo.toml' })
    steps.push({ name: 'fmt:check', command: 'cargo fmt -- --check', source: 'Cargo.toml' })
    steps.push({ name: 'test', command: 'cargo test', source: 'Cargo.toml' })
  }

  const uv = locate(dir, true, ['uv.lock']) !== undefined
  const pyPrefix = uv ? 'uv run ' : ''
  const ruffFile = await firstFile(dir, RUFF_CONFIGS)
  const hasRuff = ruffFile !== undefined || (pyprojectText !== undefined && RUFF_SECTION.test(pyprojectText))
  const hasMypy = await firstFile(dir, MYPY_CONFIGS) !== undefined || (pyprojectText !== undefined && MYPY_SECTION.test(pyprojectText))
  const hasPytest = await firstFile(dir, PYTEST_CONFIGS) !== undefined || (pyprojectText !== undefined && PYTEST_SECTION.test(pyprojectText))

  if (hasMypy)
    steps.push({ name: 'typecheck', command: `${pyPrefix}mypy .`, source: 'mypy' })

  if (hasRuff) {
    const source = ruffFile ?? 'pyproject.toml'

    steps.push({ name: 'lint', command: `${pyPrefix}ruff check .`, source })
    steps.push({ name: 'fmt:check', command: `${pyPrefix}ruff format --check .`, source })
  }

  if (hasPytest)
    steps.push({ name: 'test', command: `${pyPrefix}pytest`, source: 'pytest' })

  return steps
}

export interface TargetDir {
  // The subfolder's or workspace's name, undefined for the folder itself.
  name?: string
  dir: string
}

export interface Project extends TargetDir {
  steps: Step[]
}

function packageNameOf(dir: string): string | undefined {
  const file = join(dir, 'package.json')

  if (!existsSync(file))
    return undefined

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown }

    return typeof parsed.name === 'string' ? parsed.name : undefined
  }
  catch {
    return undefined
  }
}

// Resolves positional target arguments (paths, subfolder names, or workspace package names) to directories.
export function resolveTargetDirs(dir: string, targets: string[]): TargetDir[] {
  const known = folders(dir)
  const resolved: TargetDir[] = []
  const seen = new Set<string>()

  for (const target of targets) {
    const direct = resolve(dir, target)
    let matchedDir: string | undefined

    if (existsSync(direct)) {
      matchedDir = direct
    }
    else {
      const hit = known.find(sub => sub === target || basename(sub) === target || packageNameOf(join(dir, sub)) === target)

      if (hit !== undefined)
        matchedDir = join(dir, hit)
    }

    if (matchedDir === undefined)
      fail(`no path or workspace matching ${target}`)

    if (seen.has(matchedDir))
      continue

    seen.add(matchedDir)

    const rel = relative(dir, matchedDir)

    resolved.push({ ...(rel === '' ? {} : { name: rel }), dir: matchedDir })
  }

  return resolved
}

// The direct subfolders and workspace packages of `dir`, sorted.
export function discoverableSubdirs(dir: string): string[] {
  const direct = children(dir, ['var', 'tmp'])

  return [...new Set([...direct, ...workspaces(dir)])].filter(name => name !== '.').toSorted((a, b) => a.localeCompare(b))
}

async function resolveTargets(dir: string, targets: string[]): Promise<Project[]> {
  const projects: Project[] = []

  for (const target of resolveTargetDirs(dir, targets)) {
    const steps = await discover(target.dir)

    if (steps.length === 0)
      fail(`no check steps found in ${target.name ?? '.'}`)

    projects.push({ ...target, steps })
  }

  return projects
}

// The folder's own steps, else those of each subfolder/workspace that has some (api/ and client/ of a root without a manifest, or monorepo workspaces).
export async function discoverProjects(dir: string, targets?: string[]): Promise<Project[]> {
  if (targets !== undefined && targets.length > 0)
    return resolveTargets(dir, targets)

  const own = await discover(dir)

  if (own.length > 0)
    return [{ dir, steps: own }]

  const projects: Project[] = []

  for (const sub of discoverableSubdirs(dir)) {
    const steps = await discover(join(dir, sub))

    if (steps.length > 0)
      projects.push({ name: sub, dir: join(dir, sub), steps })
  }

  return projects
}

// The repo's steps: each of STEP_NAMES once, from package.json, composer.json, deno.json, Justfile, Makefile, Taskfile, mise, pyproject, or native tools; `fmt` runs a fmt:check or format:check script.
// A task runner's `check` comes first, as it usually wraps the repo's whole validation. `.checkrc.json` overrides or disables individual steps.
export async function discover(dir: string): Promise<Step[]> {
  const found = await candidates(dir, 'check', true)
  const config = await loadCheckConfig(dir)
  const overrides = config?.steps ?? {}
  const runnerCheck = found.find(candidate => candidate.name === 'check' && TASK_RUNNERS.has(candidate.source))

  const base: Step[] = STEP_NAMES.flatMap((name) => {
    if (name in overrides) {
      const custom = overrides[name]

      return custom === null || custom === undefined ? [] : [{ name, command: custom, source: '.checkrc.json' }]
    }

    const step = name === 'check' && runnerCheck !== undefined ? runnerCheck : (STEP_SOURCES[name] ?? [name]).map(each => found.find(candidate => candidate.name === each)).find(each => each !== undefined)

    return step === undefined ? [] : [{ ...step, name }]
  })

  // Any custom step names declared in .checkrc.json outside STEP_NAMES append at the end.
  for (const [name, command] of Object.entries(overrides)) {
    if (!STEP_NAMES.includes(name as typeof STEP_NAMES[number]) && typeof command === 'string' && command !== '')
      base.push({ name, command, source: '.checkrc.json' })
  }

  return base
}
