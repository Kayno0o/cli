#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'
import { aot } from './commands/aot'
import { config, configEdit, configGet, configInit, configSet, configUnset } from './commands/config'
import { completions, find, list } from './commands/discover'
import { add, manage, remove, update } from './commands/manage'
import { stats } from './commands/stats'
import { theme } from './commands/theme'
import { main as doctor } from './doctor'

export { add, aot, completions, config, configEdit, configGet, configInit, configSet, configUnset, find, list, manage, remove, stats, theme, update }

if (import.meta.main) {
  process.exitCode = await runCli({
    name: 'cli',
    about: 'the hub for @kaynooo/cli-* packages: discover, install, update, configure and check them',
    replaces: 'running each bin\'s --help to find the one that fits',
    examples: ['cli list', ['cli list --json', 'with each bin\'s synopsis and examples'], 'cli add git check', 'cli update'],
    defaultCommand: 'find',
    runBare: true,
    commands: {
      add: { summary: 'install @kaynooo/cli-* packages (or hooks) by name or all', run: async args => add(args) },
      remove: { summary: 'uninstall @kaynooo/cli-* packages (or hooks) by name', run: async args => remove(args) },
      update: { summary: 'update installed packages, dl commands and completions', run: async args => update(args) },
      aot: { summary: 'compile installed bins locally with Bun 1.5 --no-compile-runtime AOT for faster startup', run: async args => aot(args) },
      manage: { summary: 'interactively check to install and uncheck to remove packages', run: async args => manage(args) },
      doctor: { summary: 'checks this host\'s install of the bins, one line per check, the command that fixes a failing one beside it', run: async args => doctor(args) },
      find: { summary: 'picks a bin on a terminal and shows its help; the default of a bare cli', run: async args => find(args) },
      list: { summary: 'every bin in one line: what it does and what it is reached for instead of', run: async args => list(args) },
      config: {
        summary: 'show or edit unified config (~/.config/kaynooo-cli/config.jsonc) and active env vars',
        defaultCommand: 'show',
        runBare: true,
        commands: {
          show: { summary: 'where every bin looks for its config and which environment variables are set', run: async args => Promise.resolve(config(args)) },
          get: { summary: 'read a dotted key from config.json(c)', run: async args => Promise.resolve(configGet(args)) },
          set: { summary: 'set a dotted key in config.json(c)', run: async args => Promise.resolve(configSet(args)) },
          unset: { summary: 'remove a dotted key from config.json(c)', run: async args => Promise.resolve(configUnset(args)) },
          edit: { summary: 'open config.json(c) in $VISUAL or $EDITOR', run: async args => configEdit(args) },
          init: { summary: 'interactively set workspace, forge and theme', run: async args => configInit(args) },
        },
        examples: ['cli config', 'cli config get workspace', 'cli config set out.lines 200', 'cli config init'],
      },
      stats: { summary: 'how often each bin ran and the options usage errors did not know', run: async args => stats(args) },
      theme: { summary: 'preview the active theme or a named preset', run: async args => Promise.resolve(theme(args)) },
      completions: { summary: 'shell completions for every installed bin: fish files printed or written to the folder fish reads, a bash or zsh script', run: async args => completions(args) },
    },
    aliases: { ls: 'list', rm: 'remove' },
  })
}
