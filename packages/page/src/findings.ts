import type { Page } from 'playwright-core'
import type { Finding } from './report'
import type { DomFinding } from './types'
import { measureContrast } from '@kaynooo/audit-engine/contrast'
import { badUsage } from '@kaynooo/cli-kit'
import { matchesBlock, PHONE_WIDTH } from './browser'
import { fontFindings } from './fonts'
import { inPage } from './inpage'

export const KINDS = ['redirect', 'overflow', 'console', 'request', 'font', 'contrast', 'tap-target', 'padding', 'wrap', 'clip', 'spill', 'overlap', 'text-size', 'stretch', 'double-border', 'image', 'layout-shift', 'covered', 'blank-scroll', 'a11y', 'head'] as const
const DOM_KINDS = new Set(['overflow', 'tap-target', 'padding', 'wrap', 'clip', 'spill', 'overlap', 'text-size', 'stretch', 'double-border', 'image', 'layout-shift', 'covered', 'blank-scroll', 'a11y', 'head'])

// What a page does the same at every width, so it is reported once, at the first width it shows at.
export const ONCE = new Set(['redirect', 'console', 'request', 'font', 'contrast', 'a11y', 'head'])
const URL_CAP = 160

export type Found = Omit<Finding, 'target' | 'width'>

export function shortUrl(url: string): string {
  return url.length > URL_CAP ? `${url.slice(0, URL_CAP - 3)}...` : url
}

/** Gathers the page's console errors and warnings and failed requests into `into`; a console line about a failed resource repeats the request one, so it is left out. */
export function listen(page: Page, into: Found[], blocks: readonly string[]): void {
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

async function contrastFindings(page: Page, filterIgnored: boolean): Promise<Found[]> {
  const { failures } = await measureContrast(page)
  let kept = failures

  if (filterIgnored && failures.length > 0) {
    const ignored = await inPage<boolean[]>(page, 'measure', 'ignoredSelectors', failures.map(failure => failure.selector))

    kept = failures.filter((_, index) => !ignored[index])
  }

  return kept.map(({ selector, fg, bg, ratio, required }) => ({ kind: 'contrast', selector, message: `${fg} on ${bg}, ${ratio.toFixed(2)}:1, needs ${required}:1` }))
}

/** The kinds `--only` and `--skip` leave, every kind when neither is given. */
export function activeKinds(only: string | undefined, skip: string | undefined): Set<string> {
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

/** The layout, font and contrast defects of a loaded page at its width, for the active kinds, leaving out elements under the `--ignore` selectors. */
export async function measureLoaded(page: Page, width: number, active: ReadonlySet<string>, ignores: readonly string[]): Promise<Found[]> {
  if (ignores.length > 0) {
    const bad = await inPage<string | undefined>(page, 'measure', 'markIgnored', ignores)

    if (bad !== undefined)
      badUsage(`--ignore takes a valid CSS selector, not ${bad}`)
  }

  try {
    return [
      ...([...active].some(kind => DOM_KINDS.has(kind)) ? await inPage<DomFinding[]>(page, 'measure', 'measureDom', width < PHONE_WIDTH) : []),
      ...(active.has('font') ? await fontFindings(page) : []),
      ...(active.has('contrast') ? await contrastFindings(page, ignores.length > 0) : []),
    ]
  }
  finally {
    if (ignores.length > 0)
      await inPage(page, 'measure', 'unmarkIgnored')
  }
}
