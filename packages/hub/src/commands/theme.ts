import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { activeTheme, badge, badUsage, bar, header, keyValue, marked, parse, PRESETS, role, section, sparkline, table, tree } from '@kaynooo/cli-kit'

const THEME_USAGE = `cli theme [preset]: preview the active theme, or a named preset

Draws the marks, roles, status badges, bar, sparkline and tree with the theme in force (or the preset named: ${Object.keys(PRESETS).join(', ')}).`

const THEME_EXITS: ExitRow[] = [[0, 'it printed the preview'], [2, 'a usage error']]

export function theme(args: string[]): number {
  const { positionals } = parse(args, THEME_USAGE, {}, { positionals: ['[preset]'], exits: THEME_EXITS, candidates: { '[preset]': () => Object.keys(PRESETS) }, examples: ['cli theme', ['cli theme light', 'preview the light preset'], ['cli theme ascii', 'preview the ASCII preset']] })
  const preset = positionals[0]

  if (preset !== undefined && !Object.hasOwn(PRESETS, preset))
    badUsage(`no preset ${preset}, one of ${Object.keys(PRESETS).join(', ')}`)

  const before = process.env.KIT_THEME

  if (preset !== undefined)
    process.env.KIT_THEME = preset

  try {
    const out = process.stdout
    const loaded = activeTheme()
    const head = header('cli', `theme · ${loaded.preset}`, out)

    if (head !== '')
      console.log(head)

    console.log(keyValue([['preset', loaded.preset], ['presets', Object.keys(PRESETS).join(', ')], ['files', loaded.sources.length === 0 ? 'none' : loaded.sources.join(', ')]], { stream: out }))
    console.log(`\n${section('marks & badges', undefined, out)}`)
    console.log((['ok', 'warn', 'problem', 'note', 'plan'] as const).map(mark => marked(mark, mark, out)).join('  '))
    console.log(['success', 'failure', 'running', 'waiting', 'skipped'].map(word => badge(word, out)).join('  '))
    console.log((['accent', 'id', 'path', 'label', 'value', 'hairline'] as const).map(name => role(name, out)(name)).join('  '))
    console.log(`\n${section('table', 2, out)}`)
    console.log(table([['Package', 'Status', 'Time'], ['kit', badge('passed', out), '0.8s'], ['hub', badge('running', out), '1.2s']], { header: true, align: ['left', 'left', 'right'], stream: out }))
    console.log(`\n${section('charts & tree', undefined, out)}`)
    console.log(`${bar(0.65, { stream: out })}  ${sparkline([1, 3, 2, 5, 8, 4, 9, 6], { stream: out })}`)
    console.log(tree([{ label: 'packages', detail: '2 dirs', children: [{ label: 'kit', children: [{ label: 'src', detail: '46.6 kB' }] }, { label: 'git', detail: '18.2 kB' }] }], { stream: out }))
  }
  finally {
    if (preset !== undefined) {
      if (before === undefined)
        delete process.env.KIT_THEME
      else
        process.env.KIT_THEME = before
    }
  }

  return 0
}
