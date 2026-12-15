import type { Browser, BrowserContext, Page } from 'playwright-core'
import type { ViewportSpec } from './report'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { badUsage, cacheFolder, fail, wholeNumber } from '@kaynooo/cli-kit'
import { inPage } from './inpage'

const HTTP_URL = /^https?:\/\//
const HEADER_LINE = /^[\w!#$%&'*+.^`|~-]+:/
const HTML_EXT = /\.html?$/
const FILE_URL = /^file:\/\//
const FRAGMENT = /#[^/]*$/
const UNSAFE = /[^\w.-]+/g
const EDGE_DASHES = /^-+|-+$/g
const REGEX_SPECIAL = /[.+?^${}()|[\]\\]/g

// Below this width a page is laid out for a phone, where a finger needs 44px to hit a target.
export const PHONE_WIDTH = 600

const SYSTEM_CHROMES = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/brave', '/usr/bin/brave-browser']

// Playwright's own builds, newest revision first, the full browser before the headless shell: the shell resolves fonts unlike a desktop browser (system-ui to Adwaita Sans where Chrome draws Adwaita Mono).
function playwrightBuilds(cache: string): string[] {
  if (!existsSync(cache))
    return []

  const folders = readdirSync(cache).filter(name => name.startsWith('chromium')).toSorted((a, b) => Number(a.includes('headless')) - Number(b.includes('headless')) || revision(b) - revision(a))

  return folders.flatMap(folder => [join(cache, folder, 'chrome-headless-shell-linux64/chrome-headless-shell'), join(cache, folder, 'chrome-linux64/chrome'), join(cache, folder, 'chrome-linux/chrome')])
}

function revision(folder: string): number {
  return Number(folder.split('-').at(-1)) || 0
}

/** The Chromium to drive: `PAGE_CHROMIUM`, else the newest one Playwright downloaded, else a system install; none is ever downloaded. */
export function findChromium(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  if (env.PAGE_CHROMIUM !== undefined && env.PAGE_CHROMIUM !== '') {
    if (!existsSync(env.PAGE_CHROMIUM))
      fail(`PAGE_CHROMIUM points at ${env.PAGE_CHROMIUM}, which does not exist`)

    return env.PAGE_CHROMIUM
  }

  const cache = env.PLAYWRIGHT_BROWSERS_PATH ?? join(home, '.cache/ms-playwright')
  const found = [...playwrightBuilds(cache), ...SYSTEM_CHROMES].find(path => existsSync(path))

  if (found === undefined)
    fail(`no Chromium under ${cache} or /usr/bin`, 2, 'bunx playwright install chromium-headless-shell, or set PAGE_CHROMIUM to a Chrome or Chromium binary')

  return found
}

export async function launch(): Promise<Browser> {
  const { chromium } = await import('playwright-core')

  // Playwright hides scrollbars by default; a desktop draws them, and a 100vw element then scrolls the page sideways by their width.
  return chromium.launch({ executablePath: findChromium(), ignoreDefaultArgs: ['--hide-scrollbars'] })
}

export interface Target {
  // As given on the command line, shown in every finding.
  label: string
  url: string
  // The PNG path without `-<width>.png`.
  stem: string
}

/** Where a target loads from and where its shots go: into `out` when given, else the cache folder so local repos stay clean. */
export function targetOf(given: string, out: string | undefined): Target {
  const folder = out === undefined ? join(cacheFolder(), 'kaynooo-page') : resolve(out)

  if (HTTP_URL.test(given)) {
    const url = new URL(given)
    const name = `${url.host}${url.pathname}`.replace(UNSAFE, '-').replace(EDGE_DASHES, '')

    return { label: given, url: given, stem: join(folder, name) }
  }

  // A file:// URL or a path may end on a #fragment, kept for the page to scroll to.
  const url = FILE_URL.test(given) ? new URL(given) : undefined
  const fragment = url?.hash ?? (existsSync(resolve(given)) ? '' : FRAGMENT.exec(given)?.[0] ?? '')
  const path = url === undefined ? resolve(given.slice(0, given.length - fragment.length)) : fileURLToPath(url)

  if (!existsSync(path))
    fail(`${given} does not exist`)

  const name = basename(path).replace(HTML_EXT, '')
  const stemName = out === undefined ? `${name}-${createHash('sha1').update(path).digest('hex').slice(0, 8)}` : name

  return { label: given, url: `${pathToFileURL(path).href}${fragment}`, stem: join(folder, stemName) }
}

// Options controlling session, color scheme, load wait, and lightweight interactions, shared by check/diff/shift.
export const SESSION_OPTIONS = {
  'cookie': { type: 'string', multiple: true, description: 'name=value, a cookie for a URL target\'s site, repeatable' },
  'header': { type: 'string', short: 'H', multiple: true, description: '"Name: value", a header sent with every request to a URL target\'s origin and nowhere else, repeatable' },
  'storage-state': { type: 'string', description: 'a Playwright storage state file (cookies and localStorage) every page starts from' },
  'insecure': { type: 'boolean', short: 'k', description: 'ignore HTTPS certificate errors' },
  'dark': { type: 'boolean', description: 'emulate prefers-color-scheme: dark' },
  'scroll': { type: 'boolean', description: 'scroll through the page before measuring so lazy images and reveal sections load' },
  'block': { type: 'string', multiple: true, description: 'abort requests whose URL matches this substring or * glob, repeatable' },
  'wait-for': { type: 'string', description: 'CSS selector to wait for (visible) instead of waiting for networkidle' },
  'delay': { type: 'string', description: 'extra milliseconds to wait after load and interactions before measuring/shooting' },
  'click': { type: 'string', multiple: true, description: 'CSS selector to click after load, repeatable' },
  'hover': { type: 'string', multiple: true, description: 'CSS selector to hover after load, repeatable' },
  'fill': { type: 'string', multiple: true, description: 'selector=value to fill an input after load, repeatable' },
  'focus': { type: 'string', multiple: true, description: 'CSS selector to focus after load, repeatable' },
} as const

export type InteractionStep
  = | { kind: 'fill', selector: string, value: string }
    | { kind: 'click', selector: string }
    | { kind: 'hover', selector: string }
    | { kind: 'focus', selector: string }

export interface Session {
  cookies: { name: string, value: string }[]
  headers: Record<string, string>
  storageState?: string
  insecure: boolean
  dark: boolean
  scroll: boolean
  blocks: string[]
  waitFor?: string
  delay?: number
  fills: { selector: string, value: string }[]
  clicks: string[]
  hovers: string[]
  focuses: string[]
  steps: InteractionStep[]
}

/** Whether `url` matches any `--block` pattern (simple `*` glob or substring match). */
export function matchesBlock(url: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0)
    return false

  const lower = url.toLowerCase()

  return patterns.some((pattern) => {
    if (!pattern.includes('*'))
      return lower.includes(pattern.toLowerCase())

    return new RegExp(pattern.replace(REGEX_SPECIAL, '\\$&').replaceAll('*', '.*'), 'i').test(url)
  })
}

function parseFill(entry: string): { selector: string, value: string } {
  const at = entry.indexOf('=')

  if (at < 1)
    badUsage('--fill takes selector=value')

  return { selector: entry.slice(0, at), value: entry.slice(at + 1) }
}

function orderedSteps(args: readonly string[], options: Record<string, { type: string, short?: string }>): InteractionStep[] {
  const stringFlags = new Set<string>(['--color'])

  for (const [name, option] of Object.entries(options)) {
    if (option.type !== 'string')
      continue

    stringFlags.add(`--${name}`)

    if (option.short !== undefined)
      stringFlags.add(`-${option.short}`)
  }

  const steps: InteractionStep[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!

    if (arg === '--')
      break

    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)

    if (flag === '--fill' || flag === '--click' || flag === '--hover' || flag === '--focus') {
      const value = inline ?? args[++i]

      if (value === undefined)
        continue

      if (flag === '--fill')
        steps.push({ kind: 'fill', ...parseFill(value) })
      else if (flag === '--click')
        steps.push({ kind: 'click', selector: value })
      else if (flag === '--hover')
        steps.push({ kind: 'hover', selector: value })
      else
        steps.push({ kind: 'focus', selector: value })

      continue
    }

    if (eq === -1 && stringFlags.has(flag))
      i++
  }

  return steps
}

/** The session the options describe, refusing a malformed cookie, header, fill or block pattern without echoing secrets. */
export function sessionOf(values: {
  'cookie'?: string[] | undefined
  'header'?: string[] | undefined
  'storage-state'?: string | undefined
  'insecure'?: boolean | undefined
  'dark'?: boolean | undefined
  'scroll'?: boolean | undefined
  'block'?: string[] | undefined
  'wait-for'?: string | undefined
  'delay'?: string | undefined
  'click'?: string[] | undefined
  'hover'?: string[] | undefined
  'fill'?: string[] | undefined
  'focus'?: string[] | undefined
}, args?: readonly string[], options: Record<string, { type: string, short?: string }> = SESSION_OPTIONS): Session {
  const cookies = (values.cookie ?? []).map((cookie) => {
    const at = cookie.indexOf('=')

    if (at < 1)
      badUsage('--cookie takes name=value')

    return { name: cookie.slice(0, at), value: cookie.slice(at + 1) }
  })
  const headers: Record<string, string> = {}

  for (const header of values.header ?? []) {
    if (!HEADER_LINE.test(header))
      badUsage('-H takes "Name: value"')

    const at = header.indexOf(':')

    headers[header.slice(0, at).trim().toLowerCase()] = header.slice(at + 1).trim()
  }

  const blocks = (values.block ?? []).map((pattern) => {
    if (pattern.trim() === '')
      badUsage('--block takes a non-empty URL pattern')

    return pattern
  })

  const fills = (values.fill ?? []).map(parseFill)
  const clicks = values.click ?? []
  const hovers = values.hover ?? []
  const focuses = values.focus ?? []

  const storageState = values['storage-state']

  if (storageState !== undefined && !existsSync(storageState))
    fail(`--storage-state ${storageState} does not exist`)

  const delay = values.delay === undefined ? undefined : wholeNumber(values.delay, 'delay', 0, 0)
  const steps: InteractionStep[] = args === undefined
    ? [
      ...fills.map(fill => ({ kind: 'fill' as const, ...fill })),
      ...clicks.map(selector => ({ kind: 'click' as const, selector })),
      ...hovers.map(selector => ({ kind: 'hover' as const, selector })),
      ...focuses.map(selector => ({ kind: 'focus' as const, selector })),
    ]
    : orderedSteps(args, options)

  return {
    cookies,
    headers,
    ...(storageState === undefined ? {} : { storageState: resolve(storageState) }),
    insecure: values.insecure === true,
    dark: values.dark === true,
    scroll: values.scroll === true,
    blocks,
    ...(values['wait-for'] === undefined ? {} : { waitFor: values['wait-for'] }),
    ...(delay === undefined ? {} : { delay }),
    fills,
    clicks,
    hovers,
    focuses,
    steps,
  }
}

export interface Loaded {
  context: BrowserContext
  page: Page
  // Where the page ended up, which differs from the URL asked for after a redirect, to a login page say.
  landed: string
}

function specOf(viewport: ViewportSpec | number): ViewportSpec {
  return typeof viewport === 'number'
    ? { width: viewport, height: 900, scale: 1, suffix: String(viewport), label: `${viewport}px` }
    : viewport
}

/** A context at one viewport with the session's cookies, headers and blocked URLs, for pages of the target's site. */
export async function newContext(browser: Browser, url: string, viewport: ViewportSpec | number, session: Session): Promise<BrowserContext> {
  const spec = specOf(viewport)
  const context = await browser.newContext({
    viewport: { width: spec.width, height: spec.height },
    deviceScaleFactor: spec.scale,
    colorScheme: session.dark ? 'dark' : 'light',
    ignoreHTTPSErrors: session.insecure,
    hasTouch: spec.width < PHONE_WIDTH,
    // A phone honours the viewport meta, laying out a page without one 980px wide.
    isMobile: spec.width < PHONE_WIDTH,
    ...(session.storageState === undefined ? {} : { storageState: session.storageState }),
  })

  if (HTTP_URL.test(url)) {
    // A bare origin gives the cookie the path `/`, where the full URL would scope it to the target's own path.
    if (session.cookies.length > 0)
      await context.addCookies(session.cookies.map(cookie => ({ ...cookie, url: new URL(url).origin })))

    // A token must not reach the third-party scripts, fonts and images the page loads.
    if (Object.keys(session.headers).length > 0) {
      const { origin } = new URL(url)

      await context.route(requested => requested.origin === origin, async route => route.continue({ headers: { ...route.request().headers(), ...session.headers } }))
    }
  }

  // Registered after headers (Playwright runs routes LIFO) so blocked URLs abort before headers are attached.
  if (session.blocks.length > 0)
    await context.route(requested => matchesBlock(requested.href, session.blocks), async route => route.abort('blockedbyclient'))

  return context
}

/** Loads `url` in the page, waits for load/wait-for/fonts, optionally scrolls, and runs any requested interactions. */
export async function load(page: Page, url: string, session: Session): Promise<void> {
  await page.goto(url, { waitUntil: 'load', timeout: 30_000 })

  if (session.waitFor !== undefined) {
    await page.waitForSelector(session.waitFor, { state: 'visible', timeout: 15_000 })
  }
  else {
    // A page polling or streaming never goes idle, so idle is waited for only so long.
    try {
      await page.waitForLoadState('networkidle', { timeout: 5_000 })
    }
    catch {}
  }

  await inPage(page, 'measure', 'fontsReady')

  if (session.scroll)
    await inPage(page, 'measure', 'scrollPage')

  const interacted = session.steps.length > 0

  for (const step of session.steps) {
    if (step.kind === 'fill')
      await page.locator(step.selector).first().fill(step.value, { timeout: 10_000 })
    else if (step.kind === 'click')
      await page.locator(step.selector).first().click({ timeout: 10_000 })
    else if (step.kind === 'hover')
      await page.locator(step.selector).first().hover({ timeout: 10_000 })
    else
      await page.locator(step.selector).first().focus({ timeout: 10_000 })
  }

  const waitMs = session.delay ?? (interacted ? 50 : 0)

  if (waitMs > 0)
    await page.waitForTimeout(waitMs)
}

/** Opens the target at one viewport in a context of its own, ready to measure. */
export async function open(browser: Browser, url: string, viewport: ViewportSpec | number, session: Session, prepare?: (page: Page) => Promise<void>): Promise<Loaded> {
  const context = await newContext(browser, url, viewport, session)
  const page = await context.newPage()

  await prepare?.(page)
  await load(page, url, session)

  return { context, page, landed: page.url() }
}

/** The URL a page landed on when it is not the one asked for, the fragment aside. */
export function redirectedTo(asked: string, landed: string): string | undefined {
  const bare = (url: string): string => {
    const parsed = new URL(url)

    parsed.hash = ''

    return parsed.href
  }

  return bare(asked) === bare(landed) ? undefined : landed
}

/** A full-page PNG with animations stopped and the caret hidden, optionally masking dynamic selectors, retried once. */
export async function shoot(page: Page, path?: string, masks: readonly string[] = []): Promise<Buffer> {
  const mask = masks.map(selector => page.locator(selector))
  const options = {
    ...(path === undefined ? {} : { path }),
    ...(mask.length === 0 ? {} : { mask, maskColor: '#000000' }),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  } as const

  try {
    return await page.screenshot(options)
  }
  catch {
    return page.screenshot(options)
  }
}
