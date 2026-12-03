import type { ExitRow } from '@kaynooo/cli-kit'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { badUsage, fail, formatSize, jsonOption, parse, printJson, role, warn } from '@kaynooo/cli-kit'
import { launch, open, redirectedTo, SESSION_OPTIONS, sessionOf, targetOf } from './browser'
import { inPage } from './inpage'

const HTTP_URL = /^https?:\/\//
const FILE_URL = /^file:\/\//
const HTML_EXT = /\.html?$/i
const FRAGMENT = /#[^/]*$/
const UNSAFE = /[^\w.-]+/g
const EDGE_DASHES = /^-+|-+$/g
const MARGIN_TOKEN = /^(?:0|\d+(?:\.\d+)?(?:px|in|cm|mm))$/i
const SPACES = /\s+/

const PAPER_FORMATS = ['A4', 'Letter', 'Legal', 'Tabloid', 'Ledger', 'A0', 'A1', 'A2', 'A3', 'A5', 'A6'] as const
const DEFAULT_FORMAT = 'A4'

const EXITS: ExitRow[] = [
  [0, 'PDF written'],
  [1, 'the page would not load or PDF generation failed'],
  [2, 'a usage error'],
]

const USAGE = `page pdf <target> [out.pdf]

Opens an HTML file or URL in a local Chromium, emulates @media print (or screen with --screen) with print backgrounds enabled, and writes a PDF to [out.pdf] (default: <name>.pdf in the current directory).
Defaults to ${DEFAULT_FORMAT} portrait with Chromium's default margins. Use --format, --landscape, --margin, --dark, --wait-for, --delay, and session options as in page check.

Exits 0 when the PDF is written, 1 when the page would not load or PDF generation fails, 2 on a usage error.`

const OPTIONS = {
  format: { type: 'string', description: `paper format: ${PAPER_FORMATS.join(', ')} (${DEFAULT_FORMAT})` },
  landscape: { type: 'boolean', description: 'landscape page orientation' },
  margin: { type: 'string', description: 'page margin in CSS shorthand, 1 to 4 values in mm, cm, in, px or 0 (e.g. 12mm or "10mm 15mm")' },
  screen: { type: 'boolean', description: 'emulate screen media instead of @media print' },
  ...SESSION_OPTIONS,
  json: jsonOption('{target, path, bytes, format, landscape, media}'),
} as const

export interface PdfMargin {
  top: string
  right: string
  bottom: string
  left: string
}

/** Validates and canonicalises `--format` against Chromium's supported paper formats. */
export function parseFormat(given: string | undefined): string {
  if (given === undefined)
    return DEFAULT_FORMAT

  const lower = given.trim().toLowerCase()
  const matched = PAPER_FORMATS.find(format => format.toLowerCase() === lower)

  if (matched === undefined)
    badUsage(`--format takes ${PAPER_FORMATS.join(', ')}, not ${given}`)

  return matched
}

/** Parses CSS shorthand `--margin` (1 to 4 values in px, in, cm, mm, or 0) into top/right/bottom/left. */
export function parseMargin(given: string | undefined): PdfMargin | undefined {
  if (given === undefined)
    return undefined

  const tokens = given.trim().split(SPACES).filter(Boolean)

  if (tokens.length === 0 || tokens.length > 4)
    badUsage(`--margin takes 1 to 4 CSS lengths (e.g. 12mm or "10mm 15mm"), not ${given}`)

  const normalized = tokens.map((token) => {
    if (!MARGIN_TOKEN.test(token))
      badUsage(`--margin takes lengths in px, in, cm, mm or 0, not ${token}`)

    return token === '0' ? '0px' : token.toLowerCase()
  })

  if (normalized.length === 1)
    return { top: normalized[0]!, right: normalized[0]!, bottom: normalized[0]!, left: normalized[0]! }

  if (normalized.length === 2)
    return { top: normalized[0]!, right: normalized[1]!, bottom: normalized[0]!, left: normalized[1]! }

  if (normalized.length === 3)
    return { top: normalized[0]!, right: normalized[1]!, bottom: normalized[2]!, left: normalized[1]! }

  return { top: normalized[0]!, right: normalized[1]!, bottom: normalized[2]!, left: normalized[3]! }
}

/** Default PDF path in the current working directory derived from a file path or URL target. */
export function defaultPdfPath(given: string, cwd = process.cwd()): string {
  if (HTTP_URL.test(given)) {
    const url = new URL(given)
    const name = `${url.host}${url.pathname}`.replace(UNSAFE, '-').replace(EDGE_DASHES, '')

    return resolve(cwd, `${name === '' ? 'page' : name}.pdf`)
  }

  const url = FILE_URL.test(given) ? new URL(given) : undefined
  const fragment = url?.hash ?? (existsSync(resolve(cwd, given)) ? '' : FRAGMENT.exec(given)?.[0] ?? '')
  const filePath = url === undefined ? resolve(cwd, given.slice(0, given.length - fragment.length)) : fileURLToPath(url)
  const name = basename(filePath).replace(HTML_EXT, '')

  return resolve(cwd, `${name === '' ? 'page' : name}.pdf`)
}

export async function pdf(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    positionals: ['<target>', '[out.pdf]'],
    exits: EXITS,
    examples: [
      ['page pdf invoice.html', 'writes invoice.pdf in A4 portrait using @media print'],
      ['page pdf http://localhost:5173/report report.pdf --landscape --margin "10mm 15mm"', 'landscape A4 PDF with custom margins'],
      ['page pdf slide.html deck.pdf --screen --dark --format Letter', 'screen media in dark mode on US Letter'],
    ],
  })
  const [targetGiven, outGiven] = positionals
  const format = parseFormat(values.format)
  const landscape = values.landscape === true
  const margin = parseMargin(values.margin)
  const media = values.screen === true ? 'screen' : 'print'
  const target = targetOf(targetGiven, undefined)
  const outPath = outGiven === undefined ? defaultPdfPath(targetGiven) : resolve(outGiven)
  const session = sessionOf(values, args, OPTIONS)
  const browser = await launch()

  let bytes: number

  try {
    let loaded

    try {
      loaded = await open(browser, target.url, 1440, session)
    }
    catch (error) {
      const { message } = error as Error
      const firstLine = message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message

      fail(`${target.label} would not load: ${firstLine}`, 1)
    }

    const { context, page, landed } = loaded

    try {
      const redirect = redirectedTo(target.url, landed)

      if (redirect !== undefined)
        warn(`${target.label} landed on ${redirect}`, 'the PDF is of that page')

      await page.emulateMedia({ media, colorScheme: session.dark ? 'dark' : 'light' })
      await inPage(page, 'measure', 'fontsReady')
      mkdirSync(dirname(outPath), { recursive: true })

      const buffer = await page.pdf({
        path: outPath,
        format,
        landscape,
        printBackground: true,
        ...(margin === undefined ? {} : { margin }),
      })

      bytes = buffer.byteLength
    }
    catch (error) {
      const { message } = error as Error
      const firstLine = message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message

      fail(`could not write PDF ${outPath}: ${firstLine}`, 1)
    }
    finally {
      await context.close()
    }
  }
  finally {
    await browser.close()
  }

  if (values.json) {
    printJson({ target: target.label, path: outPath, bytes, format, landscape, media })
  }
  else {
    const pathText = role('path', process.stdout)
    const labelText = role('label', process.stdout)

    console.log(`${pathText(outPath)} ${labelText(`(${formatSize(bytes)})`)}`)
  }

  return 0
}
