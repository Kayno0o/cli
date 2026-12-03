import type { ExitRow } from '@kaynooo/cli-kit'
import { statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, jsonOption, parse, printJson, role } from '@kaynooo/cli-kit'
import { listFiles, MAX_SIZE_OPTION, readText, unreadableReason, useMaxSize } from './files'
import { buildRepoGraph, findCyclesFrom, findUnusedExports } from './graph'
import { isCodeFile } from './tsconfig'

export type { RepoGraph } from './graph'
export { buildRepoGraph, findCyclesFrom, findUnusedExports, scanModule } from './graph'
export { ComposerResolver, resolvePsr4, scanPhpModule } from './php'
export { scanPythonModule } from './python'
export type { PathMapping, ResolvedTsConfig } from './tsconfig'
export { isCodeFile, parseJsonc, resolveCandidate, resolveLocal, TsConfigResolver } from './tsconfig'

const USAGE = `src deps <file|folder>... [--json]: inspects the local dependency graph of JS/TS, PHP and Python files

Shows what local files each imports (following relative imports, tsconfig.json paths/baseUrl aliases, composer.json PSR-4 namespaces and Python module/relative imports), which files in the repo import it, any circular dependency cycles through it, and any exports unused by other files in the repository. A folder stands for the supported source files under it, one report per file.`
const EXITS: ExitRow[] = [[0, 'it inspected the file'], [1, 'a file could not be read, or a folder has no supported source file'], [2, 'a usage error']]

const OPTIONS = {
  json: jsonOption('one file {file, imports: string[], importers: string[], cycles: string[][], unusedExports: string[]}, several files or a folder an array of them'),
  ...MAX_SIZE_OPTION,
} as const

export interface DepsReport {
  file: string
  imports: string[]
  importers: string[]
  cycles: string[][]
  unusedExports: string[]
}

// One report per target, over a graph of the repository's JS/TS files built once.
export async function analyzeDeps(targetPaths: readonly string[], cwd: string): Promise<DepsReport[]> {
  const targets: string[] = []
  const targetTexts = new Map<string, string>()

  for (const targetPath of targetPaths) {
    const abs = resolve(cwd, targetPath)
    const target = relative(cwd, abs)
    const text = await readText(abs)

    if (text === undefined)
      fail(`cannot read ${targetPath} (${await unreadableReason(abs)})`, 1)

    targets.push(target)
    targetTexts.set(target, text)
  }

  const graph = await buildRepoGraph(cwd, targetTexts)

  return targets.map(target => ({
    file: target,
    imports: graph.importsByFile.get(target) ?? [],
    importers: graph.importersByFile.get(target) ?? [],
    cycles: findCyclesFrom(target, graph.importsByFile),
    unusedExports: findUnusedExports(target, graph),
  }))
}

// The files named, a folder standing for the JS/TS files under it; an explicit file is kept whatever its extension.
async function expandTargets(positionals: readonly string[], cwd: string): Promise<string[]> {
  const targets: string[] = []

  for (const positional of positionals) {
    if (statSync(resolve(cwd, positional), { throwIfNoEntry: false })?.isDirectory() !== true) {
      targets.push(positional)

      continue
    }

    const inside = (await listFiles([positional], cwd)).filter(isCodeFile)

    if (inside.length === 0)
      fail(`no supported source file under ${positional}`, 1)

    targets.push(...inside)
  }

  return [...new Set(targets)]
}

function printReport(report: DepsReport): void {
  const p = role('path', process.stdout)
  const label = role('label', process.stdout)
  const warnRole = role('warn', process.stdout)

  console.log(p(report.file))
  console.log(`${label('imports')} (${report.imports.length}):${report.imports.length === 0 ? ' none' : ''}`)

  for (const file of report.imports)
    console.log(`  ${file}`)

  console.log(`${label('importers')} (${report.importers.length}):${report.importers.length === 0 ? ' none' : ''}`)

  for (const file of report.importers)
    console.log(`  ${file}`)

  if (report.cycles.length > 0) {
    console.log(`${warnRole('cycles')} (${report.cycles.length}):`)

    for (const cycle of report.cycles)
      console.log(`  ${cycle.join(' -> ')}`)
  }

  if (report.unusedExports.length > 0) {
    console.log(`${warnRole('unused exports')} (${report.unusedExports.length}):`)
    console.log(`  ${report.unusedExports.join(', ')}`)
  }
}

export async function deps(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, { exits: EXITS, positionals: ['<file|folder>...'], examples: [['src deps packages/kit/src/args.ts', 'imports, importers, cycles and unused exports'], ['src deps src/a.ts src/b.ts', 'one report per file'], ['src deps packages/kit/src', 'one report per JS/TS file in the folder']] })

  if (positionals.length === 0)
    badUsage('give a file or a folder')

  useMaxSize(values['max-size'])

  const cwd = process.cwd()
  const reports = await analyzeDeps(await expandTargets(positionals, cwd), cwd)

  if (values.json === true) {
    // One explicit file keeps the single object it always printed.
    printJson(reports.length === 1 && positionals.length === 1 && reports[0]?.file === relative(cwd, resolve(cwd, positionals[0] ?? '')) ? reports[0] : reports)

    return 0
  }

  for (const [index, report] of reports.entries()) {
    if (index > 0)
      console.log()

    printReport(report)
  }

  return 0
}
