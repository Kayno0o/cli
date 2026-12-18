import type { BrowserContext, Locator, Page } from 'playwright-core'
import type { Session } from './browser'
import type { Found } from './findings'
import type { ViewportSpec } from './report'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { Exit, UsageError } from '@kaynooo/cli-kit'
import { launch, load, newContext, shoot } from './browser'
import { drainConsole, KINDS, listen, measureLoaded } from './findings'
import { beforeLoad, inPage } from './inpage'

const REF = /^@?(e\d+)$/
const ACTION_TIMEOUT = 5_000
const ALL_KINDS: ReadonlySet<string> = new Set(KINDS)

export type Action
  = | { kind: 'click' | 'hover', target: string }
    | { kind: 'fill' | 'select', target: string, value: string }
    | { kind: 'press', key: string }

export type Command
  = | { op: 'open', url: string, viewport: ViewportSpec, session: Session }
    | { op: 'snapshot' }
    | { op: 'act', action: Action }
    | { op: 'measure', kinds: string[], ignores: string[], shot?: string }
    | { op: 'state', path: string }
    | { op: 'close' }

// What a command changed: the URL the page is at, the console and request errors since the last command, and the defects that appeared and went away.
export interface Change {
  url: string
  moved: boolean
  heard: Found[]
  appeared: Found[]
  gone: Found[]
}

export interface Measured {
  url: string
  viewport: ViewportSpec
  heard: Found[]
  found: Found[]
  shot?: string
}

export type Reply
  = | { ok: true, change?: Change, snapshot?: string, measured?: Measured }
    | { ok: false, error: string, code?: number, usage?: boolean }

interface Live {
  context: BrowserContext
  page: Page
  viewport: ViewportSpec
  // The options a context is made with: another set needs a new context, the same set navigates the page it has.
  key: string
  heard: Found[]
  last: Found[]
}

class Refused extends Error {}

function keyOf(finding: Found): string {
  return `${finding.kind}|${finding.selector ?? ''}|${finding.message}`
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)

  return message.includes('\n') ? message.slice(0, message.indexOf('\n')) : message
}

async function settle(page: Page): Promise<void> {
  // A click following a link is answered once the next page has loaded; a page polling never goes idle, so idle is waited for only so long.
  try {
    await page.waitForLoadState('load', { timeout: 10_000 })
    await page.waitForLoadState('networkidle', { timeout: 2_000 })
  }
  catch {}

  await inPage(page, 'measure', 'fontsReady')
  await inPage(page, 'measure', 'animationsDone', 1_000)
}

// Measured scrolled to the top left, where a one-shot check measures: an overflow's right edge is read in the window, so a click scrolling sideways would otherwise move it.
async function measureAtTop(live: Live, active: ReadonlySet<string>, ignores: readonly string[]): Promise<Found[]> {
  const [left, top] = await live.page.evaluate<[number, number]>('(() => { const at = [scrollX, scrollY]; scrollTo({ left: 0, top: 0, behavior: "instant" }); return at })()')

  try {
    return await measureLoaded(live.page, live.viewport.width, active, ignores)
  }
  finally {
    await live.page.evaluate(`scrollTo({ left: ${left}, top: ${top}, behavior: "instant" })`)
  }
}

async function changeOf(live: Live, from: string | undefined): Promise<Change> {
  const now = await measureAtTop(live, ALL_KINDS, [])

  await drainConsole(live.page, live.heard)

  const before = new Set(live.last.map(keyOf))
  const after = new Set(now.map(keyOf))
  const url = live.page.url()
  const change = { url, moved: url !== from, heard: live.heard.splice(0), appeared: now.filter(finding => !before.has(keyOf(finding))), gone: live.last.filter(finding => !after.has(keyOf(finding))) }

  live.last = now

  return change
}

async function locate(page: Page, target: string): Promise<Locator> {
  const ref = REF.exec(target)
  const locator = ref === null ? page.locator(target).first() : page.locator(`aria-ref=${ref[1]}`)

  // A ref from before the page changed would otherwise be waited for until the timeout.
  if (await locator.count() === 0)
    throw new Refused(ref === null ? `${target} matches nothing on the page` : `${target} is not on the page any more: run page snapshot again`)

  return locator
}

async function act(page: Page, action: Action): Promise<void> {
  if (action.kind === 'press') {
    await page.keyboard.press(action.key)

    return
  }

  const locator = await locate(page, action.target)

  if (action.kind === 'fill') {
    await locator.fill(action.value, { timeout: ACTION_TIMEOUT })

    return
  }

  if (action.kind === 'select') {
    await locator.selectOption(action.value, { timeout: ACTION_TIMEOUT })

    return
  }

  await locator.evaluate((element: { setAttribute: (name: string, value: string) => void }) => element.setAttribute('data-page-target', ''), undefined, { timeout: ACTION_TIMEOUT })

  const cover = await inPage<string | undefined>(page, 'measure', 'coverOf')

  if (cover !== undefined)
    throw new Refused(`${action.target} is covered by ${cover}, which would take the ${action.kind === 'click' ? 'click' : 'pointer'}`)

  if (action.kind === 'click')
    await locator.click({ timeout: ACTION_TIMEOUT })
  else
    await locator.hover({ timeout: ACTION_TIMEOUT })
}

/** Runs a session: one browser held for the page commands, answering them one at a time over a unix socket, until `page close` or `idleMs` without a command. */
export async function serve(socket: string, idleMs: number): Promise<void> {
  mkdirSync(dirname(socket), { recursive: true })
  rmSync(socket, { force: true })

  const browser = await launch()
  let live: Live | undefined
  let timer: Timer | undefined
  let turn: Promise<unknown> = Promise.resolve()
  let stopping = false

  const server = Bun.serve({
    unix: socket,
    fetch: async (incoming, srv) => {
      // A page open with --wait-for or --delay can run past Bun's 10s default request timeout.
      srv.timeout(incoming, 0)

      let request: Command

      try {
        request = await incoming.json() as Command
      }
      catch (error) {
        return Response.json({ ok: false, error: firstLine(error) } satisfies Reply)
      }

      const { promise, resolve } = Promise.withResolvers<Reply>()
      const previous = turn

      turn = promise
      await previous
      clearTimeout(timer)

      try {
        resolve(await answer(request))
      }
      catch (error) {
        if (error instanceof Refused)
          resolve({ ok: false, error: error.message })
        else if (error instanceof UsageError)
          resolve({ ok: false, error: error.message, usage: true })
        else if (error instanceof Exit)
          resolve({ ok: false, error: error.message, code: error.code })
        else
          resolve({ ok: false, error: firstLine(error) })
      }
      finally {
        if (!stopping && request.op !== 'close' && turn === promise)
          timer = setTimeout(() => void stop(), idleMs)
      }

      return Response.json(await promise)
    },
  })

  // Closing the browser disconnects it, which calls this again.
  async function stop(): Promise<void> {
    if (stopping)
      return

    stopping = true
    clearTimeout(timer)
    await server.stop()

    try {
      await browser.close()
    }
    catch {}

    process.exit(0)
  }

  async function answer(request: Command): Promise<Reply> {
    if (request.op === 'close') {
      queueMicrotask(() => void stop())

      return { ok: true }
    }

    if (request.op === 'open') {
      const origin = request.session.cookies.length > 0 || Object.keys(request.session.headers).length > 0 ? new URL(request.url).origin : ''
      const key = JSON.stringify([request.viewport, origin, request.session.cookies, request.session.headers, request.session.storageState, request.session.insecure, request.session.dark, request.session.blocks])

      if (live?.key !== key) {
        const closing = live

        live = undefined
        await closing?.context.close()

        const context = await newContext(browser, request.url, request.viewport, request.session)

        try {
          const page = await context.newPage()
          const heard: Found[] = []

          listen(page, heard, request.session.blocks)
          await beforeLoad(page, 'measure', 'watchConsole')
          await beforeLoad(page, 'measure', 'watchShifts')
          live = { context, page, viewport: request.viewport, key, heard, last: [] }
        }
        catch (error) {
          await context.close()

          throw error
        }
      }
      else {
        // What the page recorded is read first, so a call heard by the event alone is not counted again against the next page's.
        await drainConsole(live.page, live.heard)
        live.heard.length = 0
        live.last = []
      }

      await load(live.page, request.url, request.session)

      return { ok: true, change: await changeOf(live, undefined) }
    }

    if (live === undefined)
      return { ok: false, error: 'the session has no page open: run page open <target>' }

    if (request.op === 'snapshot')
      return { ok: true, snapshot: await live.page.ariaSnapshot({ mode: 'ai' }) }

    if (request.op === 'state') {
      await live.context.storageState({ path: request.path })

      return { ok: true }
    }

    if (request.op === 'measure') {
      const active = new Set(request.kinds)
      const found = await measureAtTop(live, active, request.ignores)

      // Measured before the shot: a full-page shot resizes the window and leaves it without its scrollbar.
      if (request.shot !== undefined) {
        mkdirSync(dirname(request.shot), { recursive: true })
        await shoot(live.page, request.shot)
      }

      await drainConsole(live.page, live.heard)

      const heard: Found[] = []
      const kept: Found[] = []

      for (const finding of live.heard) {
        if (active.has(finding.kind))
          heard.push(finding)
        else
          kept.push(finding)
      }

      live.heard.splice(0, live.heard.length, ...kept)

      return { ok: true, measured: { url: live.page.url(), viewport: live.viewport, heard, found, ...(request.shot === undefined ? {} : { shot: request.shot }) } }
    }

    const from = live.page.url()

    await act(live.page, request.action)
    await settle(live.page)

    return { ok: true, change: await changeOf(live, from) }
  }

  browser.on('disconnected', () => void stop())
  timer = setTimeout(() => void stop(), idleMs)
  process.stdout.write('ready\n')
}
