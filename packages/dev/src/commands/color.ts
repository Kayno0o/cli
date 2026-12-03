import type { ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, jsonOption, paint, parse, printJson } from '@kaynooo/cli-kit'
import { contrastRatio, evaluateContrast, inspectColor, parseColor } from '../color'
import { printRows } from './shared'

const COLOR_USAGE = `dev color <value> [--against <color>] [--fail-below <ratio>]: convert colors between hex, rgb, hsl and oklch, and check WCAG 2.1 contrast

Accepts hex (#rgb, #rgba, #rrggbb, #rrggbbaa), rgb()/rgba() (comma or modern space/slash syntax), hsl()/hsla() and oklch(). With --against, computes the WCAG 2.1 contrast ratio and AA/AAA pass/fail badges for normal (4.5/7.0) and large (3.0/4.5) text.`

const COLOR_EXITS: ExitRow[] = [
  [0, 'it converted the color (and met --fail-below, if given)'],
  [1, 'contrast ratio is below --fail-below'],
  [2, 'an invalid color or a usage error'],
]

const COLOR_OPTIONS = {
  'against': { type: 'string', description: 'compute WCAG 2.1 contrast ratio against this background color' },
  'fail-below': { type: 'string', description: 'exit 1 if contrast ratio against --against is below this threshold (e.g. 4.5)' },
  'json': jsonOption('{input, hex, rgb, hsl, oklch, channels, luminance, contrast?}'),
} as const

function parseFailBelow(raw: string): number {
  const value = Number(raw)

  if (raw.trim() === '' || !Number.isFinite(value) || value < 1 || value > 21)
    badUsage(`--fail-below takes a contrast ratio between 1 and 21, not ${raw}`)

  return value
}

export function color(args: string[]): number {
  const { values, positionals } = parse(args, COLOR_USAGE, COLOR_OPTIONS, {
    exits: COLOR_EXITS,
    positionals: ['<value>'],
    replaces: 'online color converters and WCAG contrast checkers',
    examples: [
      'dev color "#3b82f6"',
      ['dev color "oklch(0.628 0.258 29.23)"', 'convert OKLCH to hex, rgb and hsl'],
      ['dev color "#ffffff" --against "#1d4ed8"', 'check WCAG AA/AAA contrast badges'],
      ['dev color "#777777" --against "#ffffff" --fail-below 4.5', 'enforce AA normal text contrast in scripts'],
    ],
  })

  if (values['fail-below'] !== undefined && values.against === undefined)
    badUsage('--fail-below requires --against')

  const threshold = values['fail-below'] === undefined ? undefined : parseFailBelow(values['fail-below'])

  let fg
  let info

  try {
    fg = parseColor(positionals[0])
    info = inspectColor(positionals[0])
  }
  catch (error) {
    badUsage(error instanceof Error ? error.message : String(error))
  }

  let bg

  if (values.against !== undefined) {
    try {
      bg = parseColor(values.against)
    }
    catch (error) {
      badUsage(`--against: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const contrast = bg === undefined ? undefined : evaluateContrast(fg, bg)
  const rawRatio = bg === undefined ? undefined : contrastRatio(fg, bg)
  const failed = threshold !== undefined && rawRatio !== undefined && rawRatio < threshold

  if (values.json === true) {
    printJson(contrast === undefined ? info : { ...info, contrast })

    return failed ? 1 : 0
  }

  const { green, red } = paint(process.stdout)
  const badge = (level: string, passed: boolean, min: string) => `${level} ${passed ? green('pass') : red('fail')} (${min})`

  const rows: [string, string][] = [
    ['hex', info.hex],
    ['rgb', info.rgb],
    ['hsl', info.hsl],
    ['oklch', info.oklch],
    ['luminance', String(info.luminance)],
  ]

  if (contrast !== undefined) {
    rows.push(
      ['against', contrast.against],
      ['contrast', `${contrast.ratio.toFixed(2)}:1`],
      ['normal', `${badge('AA', contrast.aa.normal, '4.5')}  ${badge('AAA', contrast.aaa.normal, '7.0')}`],
      ['large', `${badge('AA', contrast.aa.large, '3.0')}  ${badge('AAA', contrast.aaa.large, '4.5')}`],
    )
  }

  printRows(rows)

  return failed ? 1 : 0
}
