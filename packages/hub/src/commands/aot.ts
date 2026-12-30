import type { ExitRow } from '@kaynooo/cli-kit'
import type { Host } from '../checks'
import process from 'node:process'
import { badUsage, fail, formatSize, jsonOption, marked, paint, parse, printHeader, printJson, table } from '@kaynooo/cli-kit'
import { progressLine } from '@kaynooo/cli-kit/progress'
import { aotStatus, disableAot, setAotEnabled, syncAot } from '../aot'
import { hostHere } from '../host'

const AOT_USAGE = `cli aot [on|off|status] [--rebuild] [--dry-run] [--json]: compiles installed @kaynooo/cli-* bins into local Bun 1.5 shared-runtime .aot binaries

Each bin is compiled with \`bun compile --no-compile-runtime --compile-in-place\` into ~/.cache/kaynooo-cli/aot/ and launched through a tiny POSIX shim in ~/.bun/bin/ that falls back to the JS bundle if the cache is cleared.
Enabling AOT sets cli.aot = true in ~/.config/kaynooo-cli/config.json(c) so \`cli update\`, \`cli add\` and \`cli doctor --fix\` automatically recompile updated bins or after a Bun upgrade. \`cli aot off\` restores the original symlinks and removes the .aot cache.`

const AOT_EXITS: ExitRow[] = [[0, 'compiled, restored or reported status'], [1, 'one or more bins failed to compile or Bun is older than 1.5.0'], [2, 'a usage error']]

const ACTIONS = ['on', 'off', 'status'] as const

export async function aot(args: string[], host: Host = hostHere()): Promise<number> {
  const { values, positionals } = parse(args, AOT_USAGE, {
    'rebuild': { type: 'boolean', description: 'recompile every installed bin even when already up to date' },
    'dry-run': { type: 'boolean', description: 'show what would be compiled or restored without writing' },
    'json': jsonOption('status or sync/disable summary as JSON'),
  }, {
    positionals: ['[action]'],
    candidates: { '[action]': () => [['on', 'enable cli.aot and compile stale or missing bins'], ['off', 'disable cli.aot, restore symlinks and clear cache'], ['status', 'show AOT state for every installed bin']] },
    exits: AOT_EXITS,
    examples: ['cli aot', ['cli aot status', 'inspect compiled vs JS bins and cache size'], ['cli aot --rebuild', 'recompile all bins'], ['cli aot off', 'revert to JS symlinks and remove cache']],
  })

  const rawAction = positionals[0] ?? 'on'

  if (!(ACTIONS as readonly string[]).includes(rawAction))
    badUsage(`unknown action '${rawAction}': expected on, off or status`)

  const action = rawAction as (typeof ACTIONS)[number]
  const dryRun = values['dry-run'] === true
  const json = values.json === true
  const rebuild = values.rebuild === true

  if (action === 'status') {
    const status = aotStatus(host)

    if (json) {
      printJson(status)

      return 0
    }

    printHeader('cli aot', status.enabled ? `enabled · bun ${status.bunVersion}` : 'disabled')

    if (status.bins.length === 0) {
      console.log(paint(process.stdout).dim('no @kaynooo/cli-* bins installed'))

      return 0
    }

    const { dim, green, yellow } = paint(process.stdout)
    const label = (state: typeof status.bins[number]['state']) => {
      if (state === 'compiled')
        return green('aot')

      return state === 'stale' || state === 'unshimmed' ? yellow(state) : dim('js')
    }

    console.log(table(status.bins.map(each => [each.bin, label(each.state), each.aotBytes > 0 ? formatSize(each.aotBytes) : dim('-'), dim(each.package)])))
    console.log(`\n${dim(`cache ${status.cacheDir} · ${formatSize(status.totalBytes)}`)}`)

    return 0
  }

  if (action === 'off') {
    if (!dryRun)
      setAotEnabled(host, false)

    const result = disableAot(host, { dryRun })

    if (json) {
      printJson({ enabled: false, dryRun, ...result })

      return 0
    }

    const verb = dryRun ? 'would restore' : 'restored'
    const count = result.restored.length

    console.log(marked('ok', count === 0 && !result.removedCache ? 'AOT already disabled' : `${verb} ${count} ${count === 1 ? 'symlink' : 'symlinks'}${result.removedCache ? ` and ${dryRun ? 'would clear' : 'cleared'} .aot cache` : ''}`, process.stdout))

    return 0
  }

  if (!Bun.semver.satisfies(host.bunVersion, '>=1.5.0'))
    fail(`Bun ${host.bunVersion} is too old for --no-compile-runtime AOT (needs >=1.5.0)`, 1, 'run `bun upgrade`')

  if (!dryRun)
    setAotEnabled(host, true)

  const progress = !json && !dryRun ? progressLine() : undefined

  let result

  try {
    result = await syncAot(host, {
      rebuild,
      dryRun,
      ...progress === undefined
        ? {}
        : { onProgress: (done, total, bin) => progress.update({ step: `compiling ${bin}`, done, total, unit: 'bins' }) },
    })
  }
  finally {
    progress?.stop()
  }

  if (json) {
    printJson({ enabled: true, dryRun, ...result })

    return result.failed.length === 0 ? 0 : 1
  }

  if (dryRun) {
    const pending = result.compiled.map(each => each.bin)

    console.log(marked('ok', pending.length === 0 && result.shimmed.length === 0 ? `all ${result.upToDate.length} bins up to date` : `would compile ${pending.length} bin(s), re-shim ${result.shimmed.length}, remove ${result.removed.length} orphan(s)`, process.stdout))

    return 0
  }

  for (const each of result.failed)
    console.log(marked('problem', `${each.bin}  ${each.error}`, process.stdout))

  const parts: string[] = []

  if (result.compiled.length > 0)
    parts.push(`compiled ${result.compiled.length}`)

  if (result.shimmed.length > 0)
    parts.push(`shimmed ${result.shimmed.length}`)

  if (result.upToDate.length > 0)
    parts.push(`${result.upToDate.length} already up to date`)

  if (result.removed.length > 0)
    parts.push(`removed ${result.removed.length} orphan(s)`)

  const summary = parts.length === 0 ? 'no @kaynooo/cli-* bins installed' : `${parts.join(', ')} (${formatSize(result.totalBytes)})`

  console.log(marked(result.failed.length === 0 ? 'ok' : 'warn', summary, process.stdout))

  return result.failed.length === 0 ? 0 : 1
}
