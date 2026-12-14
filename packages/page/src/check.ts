import type { ExitRow } from '@kaynooo/cli-kit'
import type { Page } from 'playwright-core'
import type { NetworkTracker, PerfEntry } from './perf'
import type { Finding } from './report'
import type { DomFinding, InPagePerf } from './types'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { measureContrast } from '@kaynooo/audit-engine/contrast'
import { badUsage, jsonOption, marked, parse, printJson, problem, role } from '@kaynooo/cli-kit'
import { launch, matchesBlock, open, PHONE_WIDTH, redirectedTo, SESSION_OPTIONS, sessionOf, shoot, targetOf } from './browser'
import { fontFindings } from './fonts'
import { beforeLoad, inPage } from './inpage'
import { buildPerfEntry, perfLines, trackNetwork } from './perf'
import { findingLines, printLines, viewportsOf } from './report'

const KINDS = ['redirect', 'overflow', 'console', 'request', 'font', 'contrast', 'tap-target', 'padding', 'wrap', 'clip', 'spill', 'overlap', 'text-size', 'stretch', 'double-border', 'image', 'layout-shift', 'covered', 'blank-scroll', 'a11y', 'head'] as const
const DOM_KINDS = new Set(['overflow', 'tap-target', 'padding', 'wrap', 'clip', 'spill', 'overlap', 'text-size', 'stretch', 'double-border', 'image', 'layout-shift', 'covered', 'blank-scroll', 'a11y', 'head'])
// What a page does the same at every width, so it is reported once, at the first width it shows at.
const ONCE = new Set(['redirect', 'console', 'request', 'font', 'contrast', 'a11y', 'head'])
const URL_CAP = 160

const EXITS: ExitRow[] = [[0, 'nothing found'], [1, 'a defect was found'], [2, 'a usage error, or a target that would not load']]

const USAGE = `page check <file|url>...

Opens each HTML file or URL in a local Chromium at every viewport (parallel contexts per target), writes a full-page PNG per viewport (into the cache folder by default, or into --out; skip with --no-shots) and prints its path, then a <target> <width>px <kind> line per kind found with its defects under it.
Kinds: redirect, overflow, console, request, font, contrast, tap-target, padding, wrap, clip, spill, overlap, text-size, stretch, double-border, image (broken or oversized raster, broken/empty inline svg), layout-shift, covered (a control another element takes the click from), blank-scroll (the document scrolls past its last painted content: the blank height and the elements stretching it, an absolute one whose containing block lies outside the scroller holding it first; content inside a shadow tree counts as blank), a11y (missing img alt, unlabeled inputs, nameless buttons/links, skipped headings, multiple h1, duplicate ids, broken #anchor links), head (missing title, non-UTF-8 charset, missing or zoom-blocking viewport, empty meta description).
Viewports take W, WxH, or WxH@2x (default: 1440,400). Use --perf to also report Navigation Timing (TTFB, DCL, Load), LCP, CLS, asset transfer weight and render-blocking resources. Use --dark, -k/--insecure, --scroll, --block <pattern>, --ignore <selector>, --wait-for <selector>, --delay <ms>, and ordered --click/--hover/--fill/--focus to inspect interactive or dark-mode states.
Chromium comes from PAGE_CHROMIUM, ~/.cache/ms-playwright or /usr/bin, never downloaded.

Exits 0 when nothing is found, 1 when something is, 2 on a usage error or when a target would not load.`

const OPTIONS = {
  'widths': { type: 'string', short: 'w', description: 'viewports, comma separated: W, WxH, or WxH@2x (1440,400)' },
  'out': { type: 'string', short: 'o', description: 'folder the PNGs go to (default: cache folder)' },
  'no-shots': { type: 'boolean', description: 'skip writing screenshot PNGs' },
  'only': { type: 'string', description: `run only these kinds, comma separated: ${KINDS.join(', ')}` },
  'skip': { type: 'string', description: `kinds left out, comma separated: ${KINDS.join(', ')}` },
  'ignore': { type: 'string', multiple: true, description: 'CSS selector of elements (and descendants) excluded from DOM, font and contrast checks, repeatable' },
  'perf': { type: 'boolean', description: 'collect navigation timing (TTFB, DCL, Load), LCP, CLS, asset transfer weight and render-blocking resources' },
  'all': { type: 'boolean', description: 'print all findings per kind instead of capping at 10' },
  ...SESSION_OPTIONS,
  'json': jsonOption('{shots: [{target, width, path}], findings: [{target, width, kind, selector, message}], failed: [{target, error}], perf?: [{target, width, ...}]}'),
} as const

interface Shot {
  target: string
  width: number
  path: string
}

function shortUrl(url: string): string {
  return url.length > URL_CAP ? `${url.slice(0, URL_CAP - 3)}...` : url
}

// Console errors and warnings and failed requests, gathered while the page loads; a console line about a failed resource repeats the request one, so it is left out.
function listen(page: Page, into: Omit<Finding, 'target' | 'width'>[], blocks: readonly string[]): void {
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      into.push({ kind: 'console', message: message.text() })

    // Frameworks warn through the console, Vue on a bad prop or a hydration mismatch say.
    if (message.type() === 'warning')
      into.push({ kind: 'console', message: `warning: ${message.text()}` })
  })
  page.on('pageerror', error => into.push({ kind: 'console', message: `uncaught ${error.name}: ${error.message}` }))
  page.on('requestfailed', (request) => {
    if (matchesBlock(request.url(), blocks))
      return

    into.push({ kind: 'request', message: `${request.method()} ${shortUrl(request.url())} failed: ${request.failure()?.errorText ?? 'no answer'}` })
  })
  page.on('response', (response) => {
    if (response.status() >= 400)
      into.push({ kind: 'request', message: `${response.request().method()} ${shortUrl(response.url())} answered ${response.status()}` })
  })
}

async function contrastFindings(page: Page, filterIgnored: boolean): Promise<Omit<Finding, 'target' | 'width'>[]> {
  const { failures } = await measureContrast(page)
  let kept = failures

  if (filterIgnored && failures.length > 0) {
    const ignored = await inPage<boolean[]>(page, 'measure', 'ignoredSelectors', failures.map(failure => failure.selector))

    kept = failures.filter((_, index) => !ignored[index])
  }

  return kept.map(({ selector, fg, bg, ratio, required }) => ({ kind: 'contrast', selector, message: `${fg} on ${bg}, ${ratio.toFixed(2)}:1, needs ${required}:1` }))
}

function activeKinds(only: string | undefined, skip: string | undefined): Set<string> {
  const all = new Set<string>(KINDS)

  if (only !== undefined) {
    const picked = only.split(',').map(kind => kind.trim()).filter(Boolean)
    const unknown = picked.find(kind => !all.has(kind))

    if (unknown !== undefined)
      badUsage(`--only takes ${KINDS.join(', ')}, not ${unknown}`)

    all.clear()

    for (const kind of picked)
      all.add(kind)
  }

  for (const kind of skip?.split(',').map(item => item.trim()).filter(Boolean) ?? []) {
    if (!(KINDS as readonly string[]).includes(kind))
      badUsage(`--skip takes ${KINDS.join(', ')}, not ${kind}`)

    all.delete(kind)
  }

  return all
}

export async function check(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    positionals: ['<file|url>...'],
    exits: EXITS,
    examples: [
      ['page check mockup.html', 'checks at 1440 and 400px, screenshots cached unless -o is passed'],
      ['page check http://localhost:5173/ --dark --only contrast --no-shots', 'dark-mode contrast check without writing files'],
      ['page check http://localhost:5173/ -w 1280x800@2x,390x844@2x --wait-for main', 'HiDPI viewports with SPA selector wait'],
    ],
  })
  const viewports = viewportsOf(values.widths)
  const active = activeKinds(values.only, values.skip)
  const runDom = [...active].some(kind => DOM_KINDS.has(kind))
  const runFont = active.has('font')
  const runContrast = active.has('contrast')
  const runPerf = values.perf === true
  const noShots = values['no-shots'] === true
  const ignores = values.ignore ?? []
  const targets = positionals.map(given => targetOf(given, values.out))
  const session = sessionOf(values, args, OPTIONS)
  const shots: Shot[] = []
  const findings: Finding[] = []
  const failed: { target: string, error: string }[] = []
  const perf: PerfEntry[] = []
  const path = role('path', process.stdout)
  const browser = await launch()

  try {
    for (const target of targets) {
      const perViewport = await Promise.all(viewports.map(async (vp) => {
        const heard: Omit<Finding, 'target' | 'width'>[] = []
        let network: NetworkTracker | undefined
        let loaded

        try {
          loaded = await open(browser, target.url, vp, session, async (page) => {
            listen(page, heard, session.blocks)
            await beforeLoad(page, 'measure', 'watchShifts')

            if (runPerf) {
              network = trackNetwork(page)
              await beforeLoad(page, 'measure', 'watchPerf')
            }
          })
        }
        catch (error) {
          const { message } = error as Error

          return { ok: false as const, error: message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message }
        }

        const { context, page, landed } = loaded

        try {
          const redirect = redirectedTo(target.url, landed)

          if (redirect !== undefined)
            heard.unshift({ kind: 'redirect', message: `landed on ${shortUrl(redirect)}` })

          if (ignores.length > 0) {
            const bad = await inPage<string | undefined>(page, 'measure', 'markIgnored', ignores)

            if (bad !== undefined)
              badUsage(`--ignore takes a valid CSS selector, not ${bad}`)
          }

          let measured: Omit<Finding, 'target' | 'width'>[]

          try {
            // Measured before the shot: a full-page shot resizes the window and leaves it without its scrollbar.
            measured = [
              ...(runDom ? await inPage<DomFinding[]>(page, 'measure', 'measureDom', vp.width < PHONE_WIDTH) : []),
              ...(runFont ? await fontFindings(page) : []),
              ...(runContrast ? await contrastFindings(page, ignores.length > 0) : []),
            ]
          }
          finally {
            if (ignores.length > 0)
              await inPage(page, 'measure', 'unmarkIgnored')
          }
          let perfEntry: PerfEntry | undefined

          if (runPerf && network !== undefined) {
            const [inPagePerf, networkAssets] = await Promise.all([
              inPage<InPagePerf>(page, 'measure', 'measurePerf'),
              network.collect(),
            ])

            perfEntry = buildPerfEntry(target.label, vp.width, landed, inPagePerf, networkAssets)
          }

          let shot: Shot | undefined

          if (!noShots) {
            const file = `${target.stem}-${vp.suffix}.png`

            mkdirSync(dirname(file), { recursive: true })
            await shoot(page, file)
            shot = { target: target.label, width: vp.width, path: file }
          }

          return { ok: true as const, width: vp.width, shot, found: [...heard, ...measured], perf: perfEntry }
        }
        finally {
          await context.close()
        }
      }))

      const once = new Set<string>()
      let recordedFailure = false

      for (const entry of perViewport) {
        if (!entry.ok) {
          if (!recordedFailure) {
            failed.push({ target: target.label, error: entry.error })
            recordedFailure = true
          }

          continue
        }

        if (entry.shot !== undefined) {
          shots.push(entry.shot)

          if (!values.json)
            console.log(path(entry.shot.path))
        }

        if (entry.perf !== undefined)
          perf.push(entry.perf)

        for (const finding of entry.found) {
          const key = `${finding.kind}|${finding.selector ?? ''}|${finding.message}`

          if (!active.has(finding.kind) || (ONCE.has(finding.kind) && once.has(key)))
            continue

          once.add(key)
          findings.push({ target: target.label, width: entry.width, ...finding })
        }
      }
    }
  }
  finally {
    await browser.close()
  }

  if (values.json) {
    printJson(runPerf ? { shots, findings, failed, perf } : { shots, findings, failed })
  }
  else {
    printLines(findingLines(findings, process.stdout, values.all === true))

    if (runPerf)
      printLines(perfLines(perf, process.stdout))

    for (const { target, error } of failed)
      problem(`${target} would not load`, error)

    if (findings.length === 0 && failed.length === 0)
      console.log(marked('ok', `no defect at ${viewports.map(vp => vp.width).join(', ')}px`, process.stdout))
  }

  if (failed.length > 0)
    return 2

  return findings.length > 0 ? 1 : 0
}
