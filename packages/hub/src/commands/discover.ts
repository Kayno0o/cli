import type { ExitRow } from '@kaynooo/cli-kit'
import type { Host } from '../checks'
import type { Listed } from '../list'
import process from 'node:process'
import { badUsage, completionScript, fail, isInteractive, jsonOption, paint, parse, printHeader, printJson } from '@kaynooo/cli-kit'
import { pick } from '@kaynooo/cli-kit/picker'
import { completionDir, installCompletions, installedBins } from '../completions'
import { hostHere } from '../host'
import { filterBins, listBins } from '../list'

const LIST_USAGE = `cli list [word] [--json]: every bin of the @kaynooo/cli-* packages in one line each, what it does and what it is reached for instead of

A word narrows the list to the bins whose name starts with it, or whose package, summary or "instead of" holds it: \`cli list git\` is the git family.

Each line is read from the bin's own --help, so it says what the installed version does; a bin not installed is listed with the command installing it.`

const LIST_EXITS: ExitRow[] = [[0, 'it printed the list'], [1, 'no bin matched'], [2, 'a usage error']]

const LIST_OPTIONS = {
  json: jsonOption('[{bin, package, installed, synopsis?, summary?, replaces?, examples?}]'),
} as const

function print(listed: readonly Listed[]): void {
  printHeader('cli', `${listed.filter(each => each.installed).length}/${listed.length} installed`)

  const { cyan, dim } = paint(process.stdout)
  const width = Math.max(...listed.map(each => each.bin.length))

  for (const each of listed) {
    const what = !each.installed ? dim(`not installed: bun install -g ${each.package}`) : `${each.summary ?? ''}${each.replaces === undefined ? '' : dim(`; instead of ${each.replaces}`)}`

    console.log(`${cyan(each.bin.padEnd(width))}  ${what}`)
  }
}

export async function list(args: string[], host: Host = hostHere()): Promise<number> {
  const { values, positionals } = parse(args, LIST_USAGE, LIST_OPTIONS, { positionals: ['[word]'], exits: LIST_EXITS, examples: ['cli list', ['cli list git', 'the git family'], ['cli list --json', 'with each bin\'s synopsis and examples']] })
  const listed = filterBins(await listBins(host), positionals[0])

  if (listed.length === 0)
    fail(`no bin matches ${positionals[0]}`, 1, 'run `cli list` to see every bin')

  if (values.json === true)
    printJson(listed)
  else
    print(listed)

  return 0
}

const FIND_USAGE = `cli find [word]: picks a bin on a terminal and shows its help; elsewhere it lists them as cli list does

The default of a bare \`cli\`. The picker searches the name first, then what each bin does; the preview below is the bin's own --help, enter prints it in full. A word narrows the rows as in cli list.`

const FIND_EXITS: ExitRow[] = [[0, 'it showed a help or the list'], [1, 'no bin matched'], [2, 'a usage error'], [130, 'cancelled']]

export async function find(args: string[], host: Host = hostHere()): Promise<number> {
  const { positionals } = parse(args, FIND_USAGE, {}, { positionals: ['[word]'], exits: FIND_EXITS, examples: ['cli', ['cli find git', 'pick among the git family']] })

  if (!isInteractive())
    return list(positionals.filter(word => word !== undefined), host)

  const { cyan, dim } = paint(process.stderr)
  const listed = filterBins(await listBins(host), positionals[0]).filter(each => each.installed)

  if (listed.length === 0)
    fail(`no installed bin matches ${positionals[0] ?? ''}`, 1, 'run `cli list` to see every bin')

  const picked = await pick(listed.map(each => ({ hidden: [each.bin], cells: [cyan(each.bin), `${each.summary ?? ''}${each.replaces === undefined ? '' : dim(`; instead of ${each.replaces}`)}`] })), { prompt: 'bin> ', searched: 2, preview: '{1} --help' })

  if (picked === undefined)
    return 130

  const bin = picked.hidden[0] ?? ''
  const shown = Bun.spawnSync([bin, '--help'], { stdout: 'inherit', stderr: 'inherit' })

  return shown.exitCode ?? 1
}

const COMPLETIONS_USAGE = `cli completions <fish|bash|zsh> [--install] [--dir <folder>]: shell completions for every installed bin of the @kaynooo/cli-* packages

Writes the script of every bin at once. fish gets one file per bin in ~/.cache/fish/kaynooo-cli (or $XDG_CACHE_HOME) with --install, the stale ones it wrote taken out; put that folder first in fish_complete_path.
bash and zsh get one script on stdout to source from ~/.bashrc or ~/.zshrc; --install and --dir are fish's.`

const COMPLETIONS_OPTIONS = {
  install: { type: 'boolean', description: 'write the files to the folder instead of printing them' },
  dir: { type: 'string', short: 'd', description: 'the folder to write to, instead of ~/.cache/fish/kaynooo-cli' },
} as const

export async function completions(args: string[], host: Host = hostHere()): Promise<number> {
  const { values, positionals } = parse(args, COMPLETIONS_USAGE, COMPLETIONS_OPTIONS, { positionals: ['<shell>'], exits: [[0, 'it printed or wrote them'], [2, 'a usage error or a shell without a script']], candidates: { '<shell>': () => ['fish', 'bash', 'zsh'] }, examples: ['cli completions fish', ['cli completions fish --install', 'write one file per bin'], ['source <(cli completions bash)', 'in ~/.bashrc'], ['source <(cli completions zsh)', 'in ~/.zshrc']] })

  if (positionals[0] !== 'fish' && positionals[0] !== 'bash' && positionals[0] !== 'zsh')
    badUsage('completions exist for fish, bash and zsh: cli completions fish')

  if (positionals[0] !== 'fish' && (values.install === true || values.dir !== undefined))
    badUsage(`--install and --dir are for fish: source the ${positionals[0]} script instead`)

  if (values.install !== true) {
    console.log(completionScript(positionals[0], installedBins(host), `# Generated by \`cli completions ${positionals[0]}\``).trimEnd())

    return 0
  }

  const dir = values.dir ?? completionDir(host.home)
  const { written, removed } = await installCompletions(host, dir)

  console.log(`wrote ${written.length} completions to ${dir}${removed.length === 0 ? '' : `, took out ${removed.join(', ')}`}`)

  return 0
}
