import type { ExitRow } from '@kaynooo/cli-kit'
import type { Host } from '../checks'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { badUsage, fail, getConfigKey, jsonOption, mainConfigPath, paint, parse, parseConfigValue, PRESETS, printHeader, printJson, readMainConfig, section, setConfigKey, table, unsetConfigKey, updateMainConfig } from '@kaynooo/cli-kit'
import { completePath, input, select } from '@kaynooo/cli-kit/prompt'
import { configReport } from '../config-report'
import { hostHere } from '../host'

const CONFIG_USAGE = `cli config [--json]: where every bin looks for its config and which environment variables are set

Lists each user and project config file with the path read and whether it is there (set, absent, or invalid when it does not parse), then the main environment variables that change a bin's behaviour (docs/config.md has the rest); a token or webhook shows as hidden. Ends on the workspace folder and the theme in force. docs/config.md in the repository describes every key.`

const CONFIG_EXITS: ExitRow[] = [[0, 'it printed the report'], [2, 'a usage error']]

const CONFIG_OPTIONS = {
  json: jsonOption('{workspace, theme: {preset, sources}, sources: [{kind, name, where, status, value?}]}'),
} as const

export function config(args: string[], host: Host = hostHere()): number {
  const { values } = parse(args, CONFIG_USAGE, CONFIG_OPTIONS, { positionals: [], exits: CONFIG_EXITS, examples: ['cli config', ['cli config --json', 'for a script']] })
  const report = configReport(host)

  if (values.json === true) {
    printJson(report)

    return 0
  }

  printHeader('cli', 'config')

  const { dim } = paint(process.stdout)

  console.log(section('config files', undefined, process.stdout))
  console.log(table(report.sources.filter(each => each.kind === 'file').map(each => [each.name, each.status === 'absent' ? dim(each.status) : each.status, dim(each.where)])))
  const variables = report.sources.filter(each => each.kind === 'env' && each.status === 'set')

  console.log(variables.length === 0 ? `\n${dim('no variable set')}` : `\n${section('environment', variables.length, process.stdout)}\n${table(variables.map(each => [each.name, each.value ?? '']))}`)
  console.log(`\nworkspace  ${report.workspace}\ntheme      ${report.theme.preset}${report.theme.sources.length === 0 ? '' : `, from ${report.theme.sources.join(', ')}`}`)

  return 0
}

const CONFIG_GET_USAGE = `cli config get <key> [--json]: reads a key from the unified config file (dotted paths such as out.lines or theme.preset)`
const CONFIG_SET_USAGE = `cli config set <key> <value>: sets a key in ~/.config/kaynooo-cli/config.json(c) (numbers, booleans, null and JSON arrays/objects are parsed)`
const CONFIG_UNSET_USAGE = `cli config unset <key>: removes a key from ~/.config/kaynooo-cli/config.json(c)`
const CONFIG_EDIT_USAGE = `cli config edit: opens ~/.config/kaynooo-cli/config.json(c) in $VISUAL or $EDITOR`
const CONFIG_INIT_USAGE = `cli config init: interactively sets workspace, forge, forgeSsh and theme.preset in ~/.config/kaynooo-cli/config.json(c)`

export function configGet(args: string[], host: Host = hostHere()): number {
  const { values, positionals } = parse(args, CONFIG_GET_USAGE, { json: jsonOption('the raw JSON value') }, { positionals: ['<key>'], exits: [[0, 'printed the value'], [1, 'the key is not set'], [2, 'a usage error']], examples: ['cli config get workspace', 'cli config get out.lines'] })
  const [key] = positionals
  const value = getConfigKey(readMainConfig({ home: host.home, xdg: process.env.XDG_CONFIG_HOME }), key)

  if (value === undefined)
    fail(`${key} is not set`, 1)

  if (values.json === true)
    printJson(value)
  else
    console.log(typeof value === 'string' ? value : JSON.stringify(value))

  return 0
}

export function configSet(args: string[], host: Host = hostHere()): number {
  const { positionals } = parse(args, CONFIG_SET_USAGE, {}, { positionals: ['<key>', '<value>'], exits: [[0, 'wrote the value'], [1, 'config file could not be parsed'], [2, 'a usage error']], examples: ['cli config set workspace ~/Workspace', 'cli config set out.lines 200', 'cli config set theme.preset light'] })
  const [key, raw] = positionals
  const parsed = parseConfigValue(raw)
  let valid = true
  const location = { home: host.home, xdg: process.env.XDG_CONFIG_HOME }
  const ok = updateMainConfig((data) => {
    valid = setConfigKey(data, key, parsed)
  }, location)

  if (!valid)
    badUsage(`invalid config key ${key}`)

  if (!ok)
    fail(`${mainConfigPath(location)} does not parse as a JSON object`, 1)

  console.log(`${key} = ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`)

  return 0
}

export function configUnset(args: string[], host: Host = hostHere()): number {
  const { positionals } = parse(args, CONFIG_UNSET_USAGE, {}, { positionals: ['<key>'], exits: [[0, 'removed the key'], [1, 'key was not set or config file could not be parsed'], [2, 'a usage error']], examples: ['cli config unset out.lines'] })
  const [key] = positionals
  let removed = false
  const location = { home: host.home, xdg: process.env.XDG_CONFIG_HOME }
  const ok = updateMainConfig((data) => {
    removed = unsetConfigKey(data, key)
  }, location)

  if (!ok)
    fail(`${mainConfigPath(location)} does not parse as a JSON object`, 1)

  if (!removed)
    fail(`${key} was not set`, 1)

  console.log(`unset ${key}`)

  return 0
}

export async function configEdit(args: string[], host: Host = hostHere()): Promise<number> {
  parse(args, CONFIG_EDIT_USAGE, {}, { positionals: [], exits: [[0, 'editor exited cleanly'], [1, 'editor exited nonzero'], [2, 'a usage error']], examples: ['cli config edit'] })
  const path = mainConfigPath({ home: host.home, xdg: process.env.XDG_CONFIG_HOME })

  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{}\n')
  }

  const command = [process.env.VISUAL, process.env.EDITOR].find(value => value !== undefined && value !== '') ?? 'vi'
  const child = Bun.spawn(['sh', '-c', `${command} "$1"`, 'sh', path], { stdio: ['inherit', 'inherit', 'inherit'] })

  return await child.exited === 0 ? 0 : 1
}

export async function configInit(args: string[], host: Host = hostHere()): Promise<number> {
  parse(args, CONFIG_INIT_USAGE, {}, { positionals: [], exits: [[0, 'wrote config'], [1, 'config unparseable'], [2, 'a usage error'], [130, 'cancelled']], examples: ['cli config init'] })
  const location = { home: host.home, xdg: process.env.XDG_CONFIG_HOME }
  const current = readMainConfig(location)
  const currentWorkspace = typeof current.workspace === 'string' ? current.workspace : '~/Workspace'
  const currentForge = typeof current.forge === 'string' ? current.forge : ''
  const currentForgeSsh = typeof current.forgeSsh === 'string' ? current.forgeSsh : ''
  const workspace = await input('workspace folder', { default: currentWorkspace, complete: before => completePath(before, process.cwd(), host.home).filter(path => path.endsWith('/')), hint: 'use `cli config set workspace <path>` off a terminal' })

  if (workspace === undefined)
    return 130

  const forge = await input('forge host or URL (optional)', { default: currentForge, hint: 'use `cli config set forge <host>` off a terminal' })

  if (forge === undefined)
    return 130

  const forgeSsh = await input('forge SSH address (optional)', { default: currentForgeSsh, hint: 'use `cli config set forgeSsh <addr>` off a terminal' })

  if (forgeSsh === undefined)
    return 130

  const preset = await select('theme preset', Object.keys(PRESETS).map(name => ({ value: name, label: name, hint: '' })), { default: 'default', hint: 'use `cli config set theme.preset <name>` off a terminal' })

  if (preset === undefined)
    return 130

  const ok = updateMainConfig((data) => {
    if (workspace !== '')
      data.workspace = workspace

    if (forge !== '')
      data.forge = forge

    if (forgeSsh !== '')
      data.forgeSsh = forgeSsh

    setConfigKey(data, 'theme.preset', preset)
  }, location)

  if (!ok)
    fail(`${mainConfigPath(location)} does not parse as a JSON object`, 1)

  console.log(`wrote ${mainConfigPath(location)}`)

  return 0
}
