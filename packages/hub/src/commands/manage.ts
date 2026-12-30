import type { Host } from '../checks'
import process from 'node:process'
import { jsonOption, marked, parse, printJson, writeErr } from '@kaynooo/cli-kit'
import { aotEnabled, hasAotShims } from '../aot'
import { isInstalled, runChecks, TOOLS } from '../checks'
import { main as doctor, printOutcome, printResults } from '../doctor'
import { convergeFixes } from '../fix'
import { hostHere } from '../host'
import { install as installPackages, packageCandidates, remove as removePackages } from '../install'

const ADD_USAGE = `cli add [--list] [--dry-run] [--force] [name...|all]: installs @kaynooo/cli-* packages (or hooks), leaving out any whose required tool is missing unless --force`
const REMOVE_USAGE = `cli remove [--dry-run] <name...>: uninstalls @kaynooo/cli-* packages (or hooks)`
const UPDATE_USAGE = `cli update [--dry-run] [--offline] [--verbose] [--json]: checks and updates installed @kaynooo/cli-* packages, dl-installed commands, dead bin links and shell completions`
const MANAGE_USAGE = `cli manage [--dry-run] [--force]: opens the interactive checklist to install or remove @kaynooo/cli-* packages`

export async function add(args: string[], host: Host = hostHere()): Promise<number> {
  const { values, positionals } = parse(args, ADD_USAGE, {
    'list': { type: 'boolean', description: 'print every package with its installed status' },
    'dry-run': { type: 'boolean', description: 'show what would be installed without running it' },
    'force': { type: 'boolean', description: 'install even when a required system tool is missing' },
  }, { positionals: ['[name...]'], candidates: { '[name...]': () => packageCandidates(host, 'add') }, exits: [[0, 'installed or listed'], [1, 'blocked or failed'], [2, 'a usage error']], examples: ['cli add git check', ['cli add --list', 'show all packages and status'], ['cli add all --dry-run', 'preview installing everything']] })

  return installPackages(host, { names: positionals, list: values.list === true, dryRun: values['dry-run'] === true, force: values.force === true }, async checks => doctor(['--fix', ...checks.flatMap(check => ['--only', check])], host))
}

export async function remove(args: string[], host: Host = hostHere()): Promise<number> {
  const { values, positionals } = parse(args, REMOVE_USAGE, {
    'dry-run': { type: 'boolean', description: 'show what would be removed without running it' },
  }, { positionals: ['<name>...'], candidates: { '<name>...': () => packageCandidates(host, 'remove') }, exits: [[0, 'removed or already absent'], [1, 'removal failed'], [2, 'a usage error']], examples: ['cli remove icons', ['cli remove --dry-run git', 'preview removal']] })

  return removePackages(host, { names: positionals, dryRun: values['dry-run'] === true })
}

export async function update(args: string[], host: Host = hostHere()): Promise<number> {
  const { values } = parse(args, UPDATE_USAGE, {
    'dry-run': { type: 'boolean', description: 'show what would be updated without running it' },
    'offline': { type: 'boolean', description: 'skip registry and remote release lookups' },
    'verbose': { type: 'boolean', description: 'print every check, including up-to-date packages' },
    'json': jsonOption('[{check, ok, detail, fix?}], as the checks stand after updating; the steps run go to stderr'),
  }, { positionals: [], exits: [[0, 'everything is up to date'], [1, 'an update failed or needs manual action'], [2, 'a usage error']], examples: ['cli update', ['cli update --dry-run', 'preview updates'], ['cli update --verbose', 'show every check']] })

  const installedPkgs = Object.keys(TOOLS)
    .filter(name => isInstalled(host, name))
    .map(name => name.slice(name.indexOf('/') + 1))

  const checks = [
    ...installedPkgs,
    'completions',
    'dead-bins',
    ...aotEnabled(host) || hasAotShims(host) ? ['aot'] : [],
    ...values.offline !== true && isInstalled(host, '@kaynooo/cli-dl') ? ['dl-bins'] : [],
  ]

  const dry = values['dry-run'] === true
  const offline = values.offline === true
  const verbose = values.verbose === true
  const json = values.json === true
  const registryCache = new Map<string, string>()
  let results = await runChecks(host, checks, { offline, registryCache })
  const failing = results.filter(result => !result.ok)
  let changed = false

  if (failing.length > 0) {
    if (!json)
      printResults(verbose ? results : failing, { header: verbose, showFix: verbose, showBatch: false })

    const log = json ? writeErr : console.log
    const stream = json ? process.stderr : process.stdout
    const run = await convergeFixes(host, results, async () => runChecks(host, checks, { offline, registryCache }), { dry, onOutcome: outcome => printOutcome(outcome, log, stream) })

    if (dry) {
      if (json)
        printJson(results)

      return 1
    }

    results = run.results
    changed = run.changed
  }

  if (json) {
    printJson(results)

    return results.every(result => result.ok) ? 0 : 1
  }

  if (verbose) {
    if (changed)
      console.log('\nafter the updates:')

    if (failing.length === 0 || changed)
      printResults(results)

    return results.every(result => result.ok) ? 0 : 1
  }

  const remaining = results.filter(result => !result.ok)

  if (remaining.length > 0) {
    if (changed)
      printResults(remaining, { header: false, showBatch: false })

    return 1
  }

  const warned = results.filter(result => result.warn === true)
  const noun = installedPkgs.length === 1 ? 'package' : 'packages'

  if (warned.length > 0) {
    if (offline)
      console.log(marked('warn', `${installedPkgs.length} ${noun} skipped (--offline); dead-bins and completions up to date`, process.stdout))
    else if (warned.length <= 3)
      printResults(warned, { header: false, showBatch: false })
    else
      console.log(marked('warn', `${warned.length} ${warned.length === 1 ? 'package' : 'packages'} could not reach the registry`, process.stdout))

    return 0
  }

  console.log(marked('ok', installedPkgs.length === 0 ? 'no @kaynooo/cli-* package installed' : `${installedPkgs.length} ${noun} up to date`, process.stdout))

  return 0
}

export async function manage(args: string[], host: Host = hostHere()): Promise<number> {
  const { values } = parse(args, MANAGE_USAGE, {
    'dry-run': { type: 'boolean', description: 'show what would change without running it' },
    'force': { type: 'boolean', description: 'install even when a required system tool is missing' },
  }, { positionals: [], exits: [[0, 'updated install'], [1, 'blocked or failed'], [2, 'a usage error']], examples: ['cli manage'] })

  return installPackages(host, { names: [], list: false, dryRun: values['dry-run'] === true, force: values.force === true }, async checks => doctor(['--fix', ...checks.flatMap(check => ['--only', check])], host))
}
