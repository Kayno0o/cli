import type { ExitRow } from '@kaynooo/cli-kit'
import type { Found } from './findings'
import type { NetworkTracker, PerfEntry } from './perf'
import type { Finding } from './report'
import type { InPagePerf } from './types'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, cacheFolder, jsonOption, marked, parse, printJson, problem, role } from '@kaynooo/cli-kit'
import { launch, open, redirectedTo, SESSION_OPTIONS, sessionOf, shoot, targetOf } from './browser'
import { activeKinds, drainConsole, KINDS, listen, measureLoaded, ONCE, shortUrl } from './findings'
import { beforeLoad, inPage } from './inpage'
import { CHECK_SESSION_OPTION, mustAsk, sessionName } from './live'
import { buildPerfEntry, perfLines, trackNetwork } from './perf'
import { findingLines, printLines, viewportsOf } from './report'

const EXITS: ExitRow[] = [[0, 'nothing found'], [1, 'a defect was found'], [2, 'a usage error, or a target that would not load']]

const USAGE = `page check <file|url>...

Opens each HTML file or URL in a local Chromium at every viewport (parallel contexts per target), writes a full-page PNG per viewport (into the cache folder by default, or into --out; skip with --no-shots) and prints its path, then a <target> <width>px <kind> line per kind found with its defects under it.
Kinds: redirect, overflow, console, request, font, contrast, tap-target, padding, wrap, clip, spill, overlap, text-size, stretch, double-border, image (broken or oversized raster, broken/empty inline svg), layout-shift, covered (a control another element takes the click from), blank-scroll (the document or any inner scroller scrolls past its last painted content, an inner one named by its selector: the blank height and the elements stretching it, an absolute one whose containing block lies outside the scroller holding it first; content inside a shadow tree counts as blank), a11y (missing img alt, unlabeled inputs, nameless buttons/links, skipped headings, multiple h1, duplicate ids, broken #anchor links), head (missing title, non-UTF-8 charset, missing or zoom-blocking viewport, empty meta description).
Viewports take W, WxH, or WxH@2x (default: 1440,400). Use --perf to also report Navigation Timing (TTFB, DCL, Load), LCP, CLS, asset transfer weight and render-blocking resources. Use --dark, -k/--insecure, --scroll, --block <pattern>, --ignore <selector>, --wait-for <selector>, --delay <ms>, and ordered --click/--hover/--fill/--focus to inspect interactive or dark-mode states.
With --session and no target, measures the page a session holds as it stands, at the session's viewport, after the steps page open and the actions took it through; console and request errors are those since the session's last command.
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
  ...CHECK_SESSION_OPTION,
  ...SESSION_OPTIONS,
  'json': jsonOption('{shots: [{target, width, path}], findings: [{target, width, kind, selector, message}], failed: [{target, error}], perf?: [{target, width, ...}]}'),
} as const

interface Shot {
  target: string
  width: number
  path: string
}

type Measured
  = | { ok: true, width: number, shot: Shot | undefined, found: Found[], perf?: PerfEntry | undefined }
    | { ok: false, error: string }

// The target's label and what each viewport measured, in the order the viewports were given.
interface Run {
  label: string
  measured: Measured[]
}

// A session's page as it stands, its shot named after the session.
async function sessionRun(given: string, values: { 'out'?: string | undefined, 'no-shots'?: boolean | undefined, 'widths'?: string | undefined, 'perf'?: boolean | undefined }, active: ReadonlySet<string>, ignores: string[]): Promise<Run> {
  if (values.widths !== undefined || values.perf === true)
    badUsage('--session measures at the session\'s viewport, without -w or --perf')

  const name = sessionName(given)
  const shot = values['no-shots'] === true ? undefined : join(values.out === undefined ? join(cacheFolder(), 'kaynooo-page') : resolve(values.out), `session-${name}.png`)
  const { measured } = await mustAsk(name, { op: 'measure', kinds: [...active], ignores, ...(shot === undefined ? {} : { shot }) })
  const { url, viewport, heard, found } = measured!

  return { label: url, measured: [{ ok: true, width: viewport.width, shot: shot === undefined ? undefined : { target: url, width: viewport.width, path: shot }, found: [...heard, ...found] }] }
}

export async function check(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, OPTIONS, {
    positionals: ['[file|url...]'],
    exits: EXITS,
    examples: [
      ['page check mockup.html', 'checks at 1440 and 400px, screenshots cached unless -o is passed'],
      ['page check http://localhost:5173/ --dark --only contrast --no-shots', 'dark-mode contrast check without writing files'],
      ['page check http://localhost:5173/ -w 1280x800@2x,390x844@2x --wait-for main', 'HiDPI viewports with SPA selector wait'],
      ['page check --session', 'the page the default session holds, after page open and the actions'],
    ],
  })
  const active = activeKinds(values.only, values.skip)
  const runPerf = values.perf === true
  const noShots = values['no-shots'] === true
  const ignores = values.ignore ?? []
  const runs: Run[] = []
  const path = role('path', process.stdout)

  if (values.session !== undefined) {
    if (positionals.length > 0)
      badUsage('--session measures the session\'s page: give no target')

    if (Object.keys(SESSION_OPTIONS).some(option => values[option as keyof typeof SESSION_OPTIONS] !== undefined))
      badUsage('--session measures the page as the session holds it: its options go to page open')

    runs.push(await sessionRun(values.session, values, active, ignores))
  }
  else {
    if (positionals.length === 0)
      badUsage('missing <file|url>')

    const session = sessionOf(values, args, OPTIONS)

    const viewports = viewportsOf(values.widths)
    const browser = await launch()

    try {
      for (const target of positionals.map(given => targetOf(given, values.out))) {
        runs.push({ label: target.label, measured: await Promise.all(viewports.map(async (vp): Promise<Measured> => {
          const heard: Found[] = []
          let network: NetworkTracker | undefined
          let loaded

          try {
            loaded = await open(browser, target.url, vp, session, async (page) => {
              listen(page, heard, session.blocks)
              await beforeLoad(page, 'measure', 'watchConsole')
              await beforeLoad(page, 'measure', 'watchShifts')

              if (runPerf) {
                network = trackNetwork(page)
                await beforeLoad(page, 'measure', 'watchPerf')
              }
            })
          }
          catch (error) {
            const { message } = error as Error

            return { ok: false, error: message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message }
          }

          const { context, page, landed } = loaded

          try {
            const redirect = redirectedTo(target.url, landed)

            if (redirect !== undefined)
              heard.unshift({ kind: 'redirect', message: `landed on ${shortUrl(redirect)}` })

            // Measured before the shot: a full-page shot resizes the window and leaves it without its scrollbar.
            const measured = await measureLoaded(page, vp.width, active, ignores)

            await drainConsole(page, heard)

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

            return { ok: true, width: vp.width, shot, found: [...heard, ...measured], perf: perfEntry }
          }
          finally {
            await context.close()
          }
        })) })
      }
    }
    finally {
      await browser.close()
    }
  }

  const shots: Shot[] = []
  const findings: Finding[] = []
  const failed: { target: string, error: string }[] = []
  const perf: PerfEntry[] = []

  for (const { label, measured } of runs) {
    const once = new Set<string>()
    let recordedFailure = false

    for (const entry of measured) {
      if (!entry.ok) {
        if (!recordedFailure) {
          failed.push({ target: label, error: entry.error })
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
        findings.push({ target: label, width: entry.width, ...finding })
      }
    }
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

    if (findings.length === 0 && failed.length === 0) {
      const widths = runs.flatMap(run => run.measured.flatMap(entry => entry.ok ? [entry.width] : []))

      console.log(marked('ok', `no defect at ${[...new Set(widths)].join(', ')}px`, process.stdout))
    }
  }

  if (failed.length > 0)
    return 2

  return findings.length > 0 ? 1 : 0
}
