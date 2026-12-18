import type { ConsoleEntry, DomBlockingResource, DomFinding, FontSample, InPagePerf, InPageResource, LayoutBox } from '../src/types'

// Runs in the page: src/inpage.ts sends this file's transpiled source with a call to one of its exports, so it may import types alone.

const NUMBERS = /[\d.]+/g
const NOT_SPACE = /\S/
const SPACES = /\s+/g
const QUOTES = /^["']|["']$/g
const WORDS = /\S{2,}/g
const WORD_CHAR = /[\p{L}\p{N}]/u
// Past this a word is shown cut, pieces and all.
const WORD_CAP = 60
const QUOTE_CAP = 30
const SMALLEST_TEXT = 12
// iOS zooms in on a field drawn under this size when it takes focus.
const SMALLEST_FIELD = 16
const FIELDS = 'textarea, select, input:not([type="hidden"], [type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="submit"], [type="button"], [type="reset"], [type="image"])'
const SVG_SOURCE = /^data:image\/svg|\.svg(?:[?#]|$)/i
// Longer text no longer names one element, a section holding a whole paragraph say.
const LABEL_CAP = 80
const UNBOXED = new Set(['head', 'script', 'style', 'noscript', 'template'])
const CONTROLS = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"]'
const INTERACTIVE = 'button, a[href], [role="button"], [role="link"]'
const SVG_DRAWABLE = 'path, circle, ellipse, rect, line, polyline, polygon, text, image, use, foreignObject'
const SVG_NON_RENDERED = 'defs, symbol, clipPath, mask, pattern, marker'
// Blank below the last content past which a scroll is reported, the padding of the page's own wrappers being fine.
const BLANK_SCROLL = 100
const SCROLLING = /auto|scroll|overlay/
const MEDIA = 'img, svg, canvas, video, iframe, object, embed, meter, progress, button, select, textarea, input:not([type="hidden"])'
const OVERSIZED_MIN_WIDTH = 1000
const OVERSIZED_RATIO = 3
const IGNORE_ATTR = 'data-page-ignore'
let anyIgnored = false

function ignored(element: Element): boolean {
  return anyIgnored && element.closest(`[${IGNORE_ATTR}]`) !== null
}

/** Marks every element matching any `--ignore` selector so DOM, font and contrast checks skip it and its descendants; returns the first invalid selector if any. */
export function markIgnored(selectors: string[]): string | undefined {
  for (const selector of selectors) {
    try {
      for (const element of document.querySelectorAll(selector))
        element.setAttribute(IGNORE_ATTR, '')
    }
    catch {
      return selector
    }
  }

  return undefined
}

/** Removes the markers `markIgnored` placed once measuring finishes. */
export function unmarkIgnored(): void {
  for (const element of document.querySelectorAll(`[${IGNORE_ATTR}]`))
    element.removeAttribute(IGNORE_ATTR)
}

/** For each CSS selector, whether its target element is currently marked as ignored (or inside one). */
export function ignoredSelectors(selectors: string[]): boolean[] {
  anyIgnored = document.querySelector(`[${IGNORE_ATTR}]`) !== null

  if (!anyIgnored)
    return selectors.map(() => false)

  return selectors.map((selector) => {
    try {
      const element = document.querySelector(selector)

      return element !== null && ignored(element)
    }
    catch {
      return false
    }
  })
}

interface ShiftState {
  score: number
  node: Node | null
}

interface PerfState {
  lcp: number | null
  lcpElement: string | null
  observer: PerformanceObserver | null
}

declare global {
  var __pageShifts: ShiftState | undefined
  var __pagePerf: PerfState | undefined
  var __pageConsole: ConsoleEntry[] | undefined
}

/** What Playwright's console event says of a call, spelled out so a message it never emitted compares equal to one it did. */
function consoleText(args: unknown[]): string {
  return args.map((arg) => {
    if (typeof arg === 'string')
      return arg

    if (arg instanceof Error)
      return arg.stack ?? String(arg)

    if (Array.isArray(arg))
      return `Array(${arg.length})`

    return typeof arg === 'object' && arg !== null ? (arg.constructor?.name ?? 'Object') : String(arg)
  }).join(' ')
}

/** Added before any script of every frame: records console.warn and console.error calls, which Playwright's console event drops when it does not know the frame or its context yet. */
export function watchConsole(): void {
  const own: ConsoleEntry[] = []
  let sink = own

  // A frame of the page's own origin writes to the top window's buffer, so a frame removed before the page is measured leaves its calls behind.
  try {
    const top = window.top as typeof globalThis | null

    if (top !== null && top !== window && top.__pageConsole !== undefined)
      sink = top.__pageConsole
  }
  catch {}

  globalThis.__pageConsole = sink === own ? own : undefined

  for (const [method, type] of [['warn', 'warning'], ['error', 'error']] as const) {
    const original = console[method]

    console[method] = function (...args: unknown[]): void {
      try {
        sink.push({ type, text: consoleText(args) })
      }
      catch {}

      original.apply(this, args)
    }
  }
}

/** The console calls recorded since the last read, which empties the buffer. */
export function drainConsole(): ConsoleEntry[] {
  return globalThis.__pageConsole?.splice(0) ?? []
}

/** Added before the page loads: keeps the cumulative layout shift score (its worst session window) and the node that moved most in it. */
export function watchShifts(): void {
  const state: ShiftState = { score: 0, node: null }
  let session = 0
  let first = 0
  let last = 0
  let biggest = 0
  let biggestNode: Node | null = null
  // When the last click, key or typing happened: Chromium's own hadRecentInput also marks every shift in a phone-emulated page's first half second.
  let input = Number.NEGATIVE_INFINITY

  globalThis.__pageShifts = state

  for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'input'])
    addEventListener(type, (event) => { input = event.timeStamp }, { capture: true, passive: true })

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number, sources?: { node?: Node | null }[] })[]) {
        if (entry.startTime - input < 500)
          continue

        // A window closes after a second without a shift, or five seconds after it opened.
        if (entry.startTime - last > 1000 || entry.startTime - first > 5000) {
          session = 0
          first = entry.startTime
          biggest = 0
          biggestNode = null
        }

        session += entry.value
        last = entry.startTime

        if (entry.value > biggest) {
          biggest = entry.value
          biggestNode = entry.sources?.find(source => source.node !== undefined && source.node !== null)?.node ?? null
        }

        if (session > state.score) {
          state.score = session
          state.node = biggestNode
        }
      }
    }).observe({ type: 'layout-shift', buffered: true })
  }
  catch {}
}

type LcpEntry = PerformanceEntry & { element?: Element | null }
type ResourceTimingEntry = PerformanceResourceTiming & { renderBlockingStatus?: string }

function recordLcp(state: PerfState, entries: PerformanceEntryList): void {
  for (const entry of entries as LcpEntry[]) {
    state.lcp = Math.round(entry.startTime)
    state.lcpElement = entry.element instanceof Element ? describe(entry.element) : null
  }
}

/** Added before the page loads: tracks the latest Largest Contentful Paint entry. */
export function watchPerf(): void {
  const state: PerfState = { lcp: null, lcpElement: null, observer: null }

  globalThis.__pagePerf = state

  try {
    const observer = new PerformanceObserver((list) => {
      recordLcp(state, list.getEntries())
    })

    observer.observe({ type: 'largest-contentful-paint', buffered: true })
    state.observer = observer
  }
  catch {}
}

const JS_MIME = /^(?:text|application)\/(?:java|ecma)script$/i

function domBlockingResources(): DomBlockingResource[] {
  const blocking: DomBlockingResource[] = []
  const seen = new Set<string>()

  for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]')) {
    const el = link as HTMLLinkElement

    if (el.disabled || el.href === '' || seen.has(el.href))
      continue

    const media = el.media.trim()

    if (media !== '' && media.toLowerCase() !== 'all' && !matchMedia(media).matches)
      continue

    seen.add(el.href)
    blocking.push({ url: el.href, type: 'stylesheet' })
  }

  for (const script of document.head?.querySelectorAll('script[src]') ?? []) {
    const el = script as HTMLScriptElement

    if (el.async || el.defer || el.src === '' || seen.has(el.src))
      continue

    const type = el.type.trim()

    if (type !== '' && !JS_MIME.test(type))
      continue

    seen.add(el.src)
    blocking.push({ url: el.src, type: 'script' })
  }

  return blocking
}

/** Collects navigation timing, LCP, CLS, resource timing entries and DOM render-blocking assets. */
export async function measurePerf(): Promise<InPagePerf> {
  const state = globalThis.__pagePerf

  if (state?.observer !== null && state?.observer !== undefined)
    recordLcp(state, state.observer.takeRecords())

  // Give the browser two paint frames to emit an initial LCP entry if none has arrived yet.
  if (state !== undefined && state.lcp === null) {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

    if (state.observer !== null)
      recordLcp(state, state.observer.takeRecords())
  }

  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  const ttfb = nav === undefined ? null : Math.max(0, Math.round(nav.responseStart))
  const domContentLoaded = nav === undefined ? null : Math.max(0, Math.round(nav.domContentLoadedEventEnd))
  const load = nav === undefined ? null : Math.max(0, Math.round(nav.loadEventEnd > 0 ? nav.loadEventEnd : nav.domComplete))
  const cls = Math.round((globalThis.__pageShifts?.score ?? 0) * 1000) / 1000

  const resources: InPageResource[] = (performance.getEntriesByType('resource') as ResourceTimingEntry[]).map(entry => ({
    url: entry.name,
    initiatorType: entry.initiatorType,
    transferSize: Math.max(0, Math.round(entry.transferSize)),
    encodedBodySize: Math.max(0, Math.round(entry.encodedBodySize)),
    decodedBodySize: Math.max(0, Math.round(entry.decodedBodySize)),
    renderBlocking: entry.renderBlockingStatus === 'blocking',
  }))

  return {
    ttfb,
    domContentLoaded,
    load,
    lcp: state?.lcp ?? null,
    lcpElement: state?.lcpElement ?? null,
    cls,
    docTransferSize: nav === undefined ? 0 : Math.max(0, Math.round(nav.transferSize)),
    docEncodedSize: nav === undefined ? 0 : Math.max(0, Math.round(nav.encodedBodySize)),
    docDecodedSize: nav === undefined ? 0 : Math.max(0, Math.round(nav.decodedBodySize)),
    resources,
    domBlocking: domBlockingResources(),
  }
}

function describe(element: Element): string {
  const tag = element.tagName.toLowerCase()

  if (element.id !== '')
    return `${tag}#${element.id}`

  const classes = [...element.classList].slice(0, 2)
  const own = classes.length > 0 ? `${tag}.${classes.join('.')}` : tag
  const parent = element.parentElement

  if (classes.length > 0 || parent === null || parent === document.body || parent === document.documentElement || element === document.body)
    return own

  return `${describe(parent)} > ${own}`
}

// Whether a box keeps what runs past its edge from being drawn, clipped or scrolled.
function contains(element: Element): boolean {
  const style = getComputedStyle(element)

  return style.overflowX !== 'visible' || style.overflowY !== 'visible'
}

// The non-blank text nodes an element holds itself, not those of its children.
function ownTexts(element: Element): Text[] {
  return [...element.childNodes].filter((node): node is Text => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '')
}

function quote(text: string): string {
  const flat = text.replace(SPACES, ' ').trim()

  return `"${flat.length > QUOTE_CAP ? `${flat.slice(0, QUOTE_CAP - 3)}...` : flat}"`
}

// Drawn and seen: inside a closed <details> or under an ancestor at opacity 0 is neither.
function visible(element: Element): boolean {
  const rect = element.getBoundingClientRect()

  return rect.width > 0 && rect.height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
}

function alpha(color: string): number {
  if (color === 'transparent')
    return 0

  const parts = color.match(NUMBERS) ?? []

  return color.startsWith('rgba') || parts.length === 4 ? Number(parts[3] ?? 1) : 1
}

// The canvas colour painted behind the document when no ancestor sets an opaque background.
function defaultBackdrop(): string {
  const scheme = new Set(getComputedStyle(document.documentElement).colorScheme.split(SPACES))
  const dark = scheme.has('dark') && (!scheme.has('light') || matchMedia('(prefers-color-scheme: dark)').matches)

  if (!dark)
    return 'rgb(255, 255, 255)'

  const probe = document.createElement('div')

  probe.style.backgroundColor = 'Canvas'
  document.documentElement.append(probe)
  const color = getComputedStyle(probe).backgroundColor

  probe.remove()

  return alpha(color) > 0 ? color : 'rgb(18, 18, 18)'
}

// The colour painted behind an element by its nearest ancestor with an opaque enough background.
function backdrop(element: Element | null, fallback: string): string {
  for (let at = element; at !== null; at = at.parentElement) {
    const color = getComputedStyle(at).backgroundColor

    if (alpha(color) > 0)
      return color
  }

  return fallback
}

// The sides on which the element draws an edge of its own: each side with a visible border, or all four for a background unlike what is behind it.
function edgesOf(element: Element, pageBackdrop: string): string[] {
  const style = getComputedStyle(element)
  const sides = ['top', 'right', 'bottom', 'left']

  if (style.backgroundImage !== 'none' || (alpha(style.backgroundColor) > 0 && style.backgroundColor !== backdrop(element.parentElement, pageBackdrop)))
    return sides

  return sides.filter(side => Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && style.getPropertyValue(`border-${side}-style`) !== 'none' && alpha(style.getPropertyValue(`border-${side}-color`)) > 0)
}

/** Every DOM-measured defect at the current width; `phone` raises the smallest tap target from 24px to 44px. */
export function measureDom(phone: boolean): DomFinding[] {
  anyIgnored = document.querySelector(`[${IGNORE_ATTR}]`) !== null
  const pageBackdrop = defaultBackdrop()
  const findings: DomFinding[] = []
  const root = document.scrollingElement ?? document.documentElement
  const viewport = root.clientWidth
  const px = (value: number): string => `${Math.round(value)}px`

  // Overflow: the page scrolls sideways; name the elements where it starts, not every descendant riding along.
  const by = root.scrollWidth - viewport

  if (by > 0) {
    const escapes = (element: Element): boolean => {
      for (let at: Element | null = element; at !== null && at !== document.body; at = at.parentElement) {
        const style = getComputedStyle(at)

        if (style.position === 'fixed')
          return false

        if (at !== element && style.overflowX !== 'visible')
          return false
      }

      return true
    }
    const rawCulprits = [...document.body.querySelectorAll('*')]
      .filter((element) => {
        const right = element.getBoundingClientRect().right
        const parent = element.parentElement

        return right > viewport + 0.5 && escapes(element) && (parent === null || parent === document.body || parent.getBoundingClientRect().right <= viewport + 0.5)
      })
    const culprits = rawCulprits
      .filter(element => !ignored(element))
      .toSorted((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)
      .slice(0, 3)

    for (const element of culprits) {
      const right = element.getBoundingClientRect().right

      findings.push({ kind: 'overflow', selector: describe(element), message: `right edge at ${px(right)}, ${px(right - viewport)} past the ${px(viewport)} viewport` })
    }

    if (rawCulprits.length === 0 && !ignored(document.documentElement))
      findings.push({ kind: 'overflow', selector: 'html', message: `the page scrolls ${px(by)} sideways` })
  }

  // Tap targets: a control smaller than a finger at phone widths, or than WCAG 2.5.8's 24px elsewhere; a link inside a sentence is exempt.
  const least = phone ? 44 : 24
  const controls = document.querySelectorAll(CONTROLS)

  for (const control of controls) {
    if (ignored(control) || !visible(control) || (control as HTMLButtonElement).disabled)
      continue

    let rect = control.getBoundingClientRect()

    // Visually hidden helpers such as skip links are 1px squares until focused.
    if (rect.width <= 1 || rect.height <= 1)
      continue

    const style = getComputedStyle(control)
    const own = (control.textContent ?? '').trim().length
    let parent = control.parentElement

    // An inline wrapper holding nothing but the link is no sentence, so the test goes up to the first ancestor holding more.
    while (parent !== null && getComputedStyle(parent).display === 'inline' && (parent.textContent ?? '').trim().length <= own)
      parent = parent.parentElement

    if (style.display === 'inline' && parent !== null && (parent.textContent ?? '').trim().length > own)
      continue

    // A checkbox or radio is hit through its label too.
    const labels = (control as HTMLInputElement).labels

    if (labels !== null && labels !== undefined) {
      for (const label of labels) {
        const area = label.getBoundingClientRect()

        if (area.width * area.height > rect.width * rect.height)
          rect = area
      }
    }

    if (rect.width < least || rect.height < least)
      findings.push({ kind: 'tap-target', selector: describe(control), message: `${Math.round(rect.width)}×${Math.round(rect.height)}px, under ${least}px` })
  }

  // Padding: text flush against the border or background edge of the box drawing it.
  // Spill: text running past such an edge, with nothing between clipping or scrolling it.
  const touched = new Map<Element, Set<string>>()
  const spilled = new Map<Element, { side: string, by: number }>()
  const range = document.createRange()

  for (const element of document.body.querySelectorAll('*')) {
    const texts = ownTexts(element)

    if (texts.length === 0 || ignored(element) || !visible(element) || ['MARK', 'SCRIPT', 'STYLE', 'NOSCRIPT'].includes(element.tagName))
      continue

    let box: Element | null = element
    let edges: string[] = []

    for (; box !== null && box !== document.body; box = box.parentElement) {
      edges = edgesOf(box, pageBackdrop)

      if (edges.length > 0)
        break
    }

    if (box === null || box === document.body || ignored(box))
      continue

    let left = Infinity
    let right = -Infinity
    let top = Infinity
    let bottom = -Infinity

    for (const node of texts) {
      const content = node.textContent ?? ''

      range.setStart(node, content.search(NOT_SPACE))
      range.setEnd(node, content.trimEnd().length)

      for (const rect of range.getClientRects()) {
        left = Math.min(left, rect.left)
        right = Math.max(right, rect.right)
        top = Math.min(top, rect.top)
        bottom = Math.max(bottom, rect.bottom)
      }
    }

    if (left === Infinity)
      continue

    const outer = box.getBoundingClientRect()
    const style = getComputedStyle(box)
    const border = (side: string): number => Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) || 0
    const gaps: Record<string, number> = { top: top - outer.top - border('top'), right: outer.right - border('right') - right, bottom: outer.bottom - border('bottom') - bottom, left: left - outer.left - border('left') }

    let clipped = false

    for (let at: Element | null = element; at !== null && !clipped; at = at === box ? null : at.parentElement)
      clipped = contains(at)

    for (const side of edges) {
      // An inline box is exactly as tall as its text, so only its sides can lack padding.
      if (style.display === 'inline' && (side === 'top' || side === 'bottom'))
        continue

      const gap = gaps[side] ?? Infinity

      if (gap < -1 && !clipped && -gap > (spilled.get(box)?.by ?? 0))
        spilled.set(box, { side, by: -gap })

      if (Math.abs(gap) < 1) {
        const sides = touched.get(box) ?? new Set<string>()

        sides.add(side)
        touched.set(box, sides)
      }
    }
  }

  for (const [box, sides] of touched) {
    const order = ['top', 'right', 'bottom', 'left'].filter(side => sides.has(side))
    const named = order.length === 1 ? order[0] : `${order.slice(0, -1).join(', ')} and ${order.at(-1)}`

    findings.push({ kind: 'padding', selector: describe(box), message: `text touches its ${named} edge, no padding` })
  }

  for (const [box, { side, by }] of spilled)
    findings.push({ kind: 'spill', selector: describe(box), message: `text runs ${px(by)} past its ${side} edge` })

  // Wrap: a word broken between two letters or digits, in a column too narrow for it; a break at a hyphen or slash is the browser's own.
  for (const element of document.body.querySelectorAll('*')) {
    if (ignored(element) || !visible(element) || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'TEXTAREA'].includes(element.tagName))
      continue

    for (const node of element.childNodes) {
      const content = node.nodeType === Node.TEXT_NODE ? node.textContent ?? '' : ''

      range.selectNodeContents(node)

      // Text on one line has nothing broken, and that is most of a page.
      if (content.trim() === '' || new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size < 2)
        continue

      const broken = [...content.matchAll(WORDS)].map(({ 0: word, index }) => {
        range.setStart(node, index)
        range.setEnd(node, index + word.length)

        // A word on one line is skipped before its letters are measured one by one.
        if (new Set([...range.getClientRects()].filter(({ width }) => width > 0).map(rect => Math.round(rect.top))).size < 2)
          return undefined

        const pieces: string[] = []
        let top: number | undefined
        let inside = false

        for (let at = 0; at < word.length; at++) {
          range.setStart(node, index + at)
          range.setEnd(node, index + at + 1)

          const rect = [...range.getClientRects()].find(({ width }) => width > 0)

          if (rect !== undefined && top !== undefined && Math.abs(rect.top - top) > 1) {
            inside ||= WORD_CHAR.test(word[at - 1] ?? '') && WORD_CHAR.test(word[at] ?? '')
            pieces.push('')
          }

          top = rect?.top ?? top
          pieces[Math.max(pieces.length - 1, 0)] = (pieces.at(-1) ?? '') + word[at]
        }

        return inside ? { word, pieces } : undefined
      }).find(found => found !== undefined)

      if (broken !== undefined) {
        const shown = broken.pieces.join('|')

        findings.push({ kind: 'wrap', selector: describe(element), message: `"${broken.word}" wraps inside the word: ${shown.length > WORD_CAP ? `${shown.slice(0, WORD_CAP - 3)}...` : shown}` })

        break
      }
    }
  }

  findings.push(...clippedText(range), ...overlappingText(range), ...smallText(phone), ...stretchedImages(), ...doubleBorders(), ...coveredControls(), ...blankScroll(range), ...imageChecks(), ...a11yChecks(), ...headChecks())

  const shifts = globalThis.__pageShifts

  if (shifts !== undefined && shifts.score > 0.1) {
    const node = shifts.node
    const element = node instanceof Element ? node : node?.parentElement ?? null

    if (element === null ? !ignored(document.documentElement) : !ignored(element))
      findings.push({ kind: 'layout-shift', selector: element === null ? 'html' : describe(element), message: `layout shift score ${shifts.score.toFixed(2)}, over 0.1` })
  }

  return findings
}

// The extent of an element's own text, undefined when nothing of it is laid out.
function textExtent(element: Element, range: Range): { left: number, right: number, top: number, bottom: number } | undefined {
  const extent = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity }

  for (const node of ownTexts(element)) {
    range.selectNodeContents(node)

    for (const rect of range.getClientRects()) {
      if (rect.width === 0)
        continue

      extent.left = Math.min(extent.left, rect.left)
      extent.right = Math.max(extent.right, rect.right)
      extent.top = Math.min(extent.top, rect.top)
      extent.bottom = Math.max(extent.bottom, rect.bottom)
    }
  }

  return extent.left === Infinity ? undefined : extent
}

const LAYOUT_OR_PAINT = /layout|paint/
const CONTAINING_WILL_CHANGE = /transform|perspective|filter|translate|rotate|scale|contain/

// Whether a box is the containing block of its absolute descendants without being positioned: a transform, a filter, a perspective, layout or paint containment or a container query box.
function holdsAbsolute(style: CSSStyleDeclaration): boolean {
  return [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.filter, style.backdropFilter].some(value => value !== 'none' && value !== '')
    || LAYOUT_OR_PAINT.test(style.contain)
    || (style.containerType !== 'normal' && style.containerType !== '')
    || CONTAINING_WILL_CHANGE.test(style.willChange)
}

// Where an element ends in the document, cut by the boxes clipping it; undefined for a fixed one, which does not scroll.
// `escapes` is the scroller an absolutely positioned element sits in without its containing block being inside it, so the scroller neither clips it nor holds it.
// Inside a scroller, positions are measured in its own scrolled content, and the climb stops at it.
function reach(element: Element, scroller?: Element): { top: number, bottom: number, escapes?: Element } | undefined {
  if (getComputedStyle(element).position === 'fixed')
    return undefined

  const offset = scroller === undefined ? window.scrollY : scroller.scrollTop - scroller.getBoundingClientRect().top
  const rect = element.getBoundingClientRect()
  const top = rect.top + offset
  let bottom = rect.bottom + offset
  let escapes: Element | undefined
  let pending = getComputedStyle(element).position === 'absolute'

  for (let at = element.parentElement; at !== null && at !== scroller && at !== document.body && at !== document.documentElement; at = at.parentElement) {
    const style = getComputedStyle(at)

    if (style.position === 'fixed')
      return undefined

    if (pending && style.position === 'static' && !holdsAbsolute(style)) {
      if (style.overflowY !== 'visible')
        escapes ??= at

      continue
    }

    pending = style.position === 'absolute'

    if (style.overflowY !== 'visible')
      bottom = Math.min(bottom, at.getBoundingClientRect().bottom + offset)
  }

  return escapes === undefined ? { top, bottom } : { top, bottom, escapes }
}

// A ::before or ::after with content and a background, a border or a size paints inside its host's box; one in a shadow tree is out of reach.
function paintsPseudo(element: Element): boolean {
  return ['::before', '::after'].some((pseudo) => {
    const style = getComputedStyle(element, pseudo)

    if (style.content === 'none' || style.content === 'normal' || style.display === 'none')
      return false

    return style.backgroundImage !== 'none'
      || alpha(style.backgroundColor) > 0
      || ['top', 'right', 'bottom', 'left'].some(side => Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && style.getPropertyValue(`border-${side}-style`) !== 'none')
      || (Number.parseFloat(style.width) > 0 && Number.parseFloat(style.height) > 0)
  })
}

// Blank scroll: the document or an inner scroller scrolls further than its last painted content (text, media, a control, a border or a background) reaches, what stretches it being named.
function blankScroll(range: Range): DomFinding[] {
  const root = document.scrollingElement ?? document.documentElement
  const scrollers = [...document.body.querySelectorAll('*')].filter(element => element !== root && !ignored(element) && element.clientHeight > 0 && element.scrollHeight > element.clientHeight + BLANK_SCROLL && SCROLLING.test(getComputedStyle(element).overflowY))

  return [undefined, ...scrollers].flatMap(scroller => blankIn(range, scroller) ?? [])
}

function blankIn(range: Range, scroller?: Element): DomFinding | undefined {
  const holder = scroller ?? document.scrollingElement ?? document.documentElement
  const height = holder.scrollHeight
  // A phone zooms a page wider than the window out, which makes the window taller in CSS pixels.
  const view = scroller === undefined ? Math.max(holder.clientHeight, window.innerHeight) : holder.clientHeight

  if (height <= view + BLANK_SCROLL)
    return undefined

  const { scrollX, scrollY } = window
  const scrolled = holder.scrollTop
  const pageBackdrop = defaultBackdrop()
  const elements = scroller === undefined ? [document.body, ...document.body.querySelectorAll('*')] : [...scroller.querySelectorAll('*')]
  const stretchers: { element: Element, bottom: number, escapes?: Element }[] = []
  let painted = 0

  // A sticky footer sits at its place in the flow only once the page is scrolled to its end.
  if (scroller === undefined)
    window.scrollTo({ top: height, behavior: 'instant' })
  else
    scroller.scrollTop = height

  // The scroller's own text is content too, its box is not.
  if (scroller !== undefined) {
    const own = textExtent(scroller, range)

    if (own !== undefined)
      painted = own.bottom + scroller.scrollTop - scroller.getBoundingClientRect().top
  }

  for (const element of elements.filter(element => !ignored(element))) {
    const reached = reach(element, scroller)
    const rect = element.getBoundingClientRect()

    if (reached === undefined || (rect.width === 0 && rect.height === 0))
      continue

    if (reached.bottom >= height - 1)
      stretchers.push({ element, bottom: reached.bottom, ...(reached.escapes === undefined ? {} : { escapes: reached.escapes }) })

    // A box with no painted side or a 1px square, a visually hidden helper, draws nothing.
    if (!visible(element) || (rect.width <= 1 && rect.height <= 1) || reached.bottom <= reached.top)
      continue

    if (element.matches(MEDIA) || edgesOf(element, pageBackdrop).length > 0 || paintsPseudo(element))
      painted = Math.max(painted, reached.bottom)

    const text = textExtent(element, range)

    if (text !== undefined)
      painted = Math.max(painted, Math.min(text.bottom + (scroller === undefined ? window.scrollY : scroller.scrollTop - scroller.getBoundingClientRect().top), reached.bottom))
  }

  if (scroller === undefined)
    window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' })
  else
    scroller.scrollTop = scrolled

  const blank = height - Math.max(painted, view)

  if (blank <= BLANK_SCROLL)
    return undefined

  const named = stretchers
    .filter(({ element }) => !stretchers.some(other => other.element !== element && element.contains(other.element)))
    .toSorted((a, b) => Number(b.escapes !== undefined) - Number(a.escapes !== undefined) || b.bottom - a.bottom)
    .slice(0, 3)
    .map(({ element, escapes }) => escapes === undefined ? describe(element) : `${describe(element)} (absolute, its containing block outside its scroller ${describe(escapes)})`)

  return { kind: 'blank-scroll', selector: scroller === undefined ? 'html' : describe(scroller), message: `${scroller === undefined ? 'the page' : 'the scroller'} scrolls ${Math.round(blank)}px past its last content into blank space${named.length === 0 ? '' : `, stretched by ${named.join(', ')}`}` }
}

// Clip: text cut by the box hiding what runs past it, an ellipsis included, with no title giving it whole; a 1px visually-hidden box is meant to hide.
function clippedText(range: Range): DomFinding[] {
  const cut = new Map<Element, string>()

  for (const element of document.body.querySelectorAll('*')) {
    if (ignored(element) || !visible(element) || ownTexts(element).length === 0 || element.closest('[title]') !== null)
      continue

    let box: Element | null = element

    while (box !== null && box !== document.body && !['hidden', 'clip'].includes(getComputedStyle(box).overflowX) && !['hidden', 'clip'].includes(getComputedStyle(box).overflowY))
      box = box.parentElement

    if (box === null || box === document.body || ignored(box) || cut.has(box))
      continue

    const outer = box.getBoundingClientRect()

    if (outer.width <= 1 || outer.height <= 1)
      continue

    const style = getComputedStyle(box)
    const ellipsis = getComputedStyle(element).textOverflow === 'ellipsis' && box.scrollWidth > box.clientWidth + 1
    const extent = textExtent(element, range)

    if (extent === undefined)
      continue

    // clientWidth and clientHeight are rounded, so the inside is measured from the box's own fractional size.
    const left = outer.left + box.clientLeft
    const top = outer.top + box.clientTop
    const width = box.clientWidth + outer.width - (box as HTMLElement).offsetWidth
    const height = box.clientHeight + outer.height - (box as HTMLElement).offsetHeight
    const wide = ellipsis || (style.overflowX !== 'visible' && (extent.right > left + width + 1 || extent.left < left - 1))
    const tall = style.overflowY !== 'visible' && (extent.bottom > top + height + 1 || extent.top < top - 1)
    // Text wholly outside the box is a slide or a panel put away, not text cut.
    const seen = extent.right > left && extent.left < left + width && extent.bottom > top && extent.top < top + height

    if (!seen)
      continue

    if (wide)
      cut.set(box, `text cut to ${Math.round(width)}px of ${Math.round(ellipsis ? box.scrollWidth : extent.right - extent.left)}px wide, no title`)
    else if (tall)
      cut.set(box, `text cut to ${Math.round(height)}px of ${Math.max(box.scrollHeight, Math.round(extent.bottom - extent.top))}px tall, no title`)
  }

  return [...cut].map(([box, message]) => ({ kind: 'clip', selector: describe(box), message }))
}

interface Run {
  element: Element
  node: Text
  rects: DOMRect[]
}

function runsOf(element: Element, range: Range): Run[] {
  return ownTexts(element).map((node) => {
    range.selectNodeContents(node)

    return { element, node, rects: [...range.getClientRects()].filter(({ width, height }) => width > 0 && height > 0) }
  })
}

// How much of the smaller rectangle the two share.
function shared(a: DOMRect, b: DOMRect): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)

  return width <= 0 || height <= 0 ? 0 : width * height / Math.min(a.width * a.height, b.width * b.height)
}

function intersection(runs: [Run, Run]): DOMRect | undefined {
  for (const a of runs[0].rects) {
    for (const b of runs[1].rects) {
      // Lines set tight share a sliver; text drawn over text shares a good part of a line.
      if (shared(a, b) >= 0.25)
        return new DOMRect(Math.max(a.left, b.left), Math.max(a.top, b.top), Math.min(a.right, b.right) - Math.max(a.left, b.left), Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
    }
  }

  return undefined
}

// Overlap: two runs of text drawn over each other with nothing opaque between them, a panel laid over text being fine.
function overlappingText(range: Range): DomFinding[] {
  const runs = [...document.body.querySelectorAll('*')].filter(element => !ignored(element) && visible(element) && !['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA'].includes(element.tagName)).flatMap(element => runsOf(element, range)).filter(run => run.rects.length > 0)
  const candidates: [Run, Run][] = []
  const sorted = runs.flatMap(run => run.rects.map(rect => ({ run, rect }))).toSorted((a, b) => a.rect.top - b.rect.top)

  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!

    for (let j = i + 1; j < sorted.length && sorted[j]!.rect.top < a.rect.bottom; j++) {
      const b = sorted[j]!

      if (a.run.element !== b.run.element && !candidates.some(([x, y]) => (x === a.run && y === b.run) || (x === b.run && y === a.run)) && shared(a.rect, b.rect) >= 0.25)
        candidates.push([a.run, b.run])
    }
  }

  const findings: DomFinding[] = []
  const reported = new Set<Element>()
  const { scrollX, scrollY } = window

  for (const pair of candidates) {
    const first = intersection(pair)

    if (first === undefined)
      continue

    // The stack under a point is only known in the viewport, so the overlap is brought into it and measured again.
    window.scrollTo({ top: Math.max(0, window.scrollY + first.top - window.innerHeight / 2), behavior: 'instant' })

    const fresh = pair.map(run => ({ ...run, rects: runsOf(run.element, range).find(other => other.node === run.node)?.rects ?? [] })) as [Run, Run]
    const at = intersection(fresh)

    if (at === undefined)
      continue

    const stack = document.elementsFromPoint(at.left + at.width / 2, at.top + at.height / 2)
    const [upper, lower] = pair.map(run => stack.indexOf(run.element)).toSorted((a, b) => a - b)

    // An element left out of the stack (pointer-events: none) cannot be ordered.
    if (upper === undefined || lower === undefined || upper < 0)
      continue

    const covered = stack.slice(upper + 1, lower).some((element) => {
      const style = getComputedStyle(element)

      return style.backgroundImage !== 'none' || alpha(style.backgroundColor) >= 1
    })
    const top = stack[upper]!
    const below = pair.find(run => run.element !== top)!

    if (covered || reported.has(top))
      continue

    reported.add(top)
    findings.push({ kind: 'overlap', selector: describe(top), message: `${quote(pair.find(run => run.element === top)!.node.textContent ?? '')} drawn over ${quote(below.node.textContent ?? '')} (${describe(below.element)})` })
  }

  window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' })

  return findings
}

// What paints over a point: the nearest positioned box holding the element hit, the element itself when none is.
function layerOf(hit: Element): Element {
  for (let at: Element | null = hit; at !== null && at !== document.body; at = at.parentElement) {
    if (getComputedStyle(at).position !== 'static')
      return at
  }

  return hit
}

// Covered: a control another element takes the click from, even with the control scrolled to the middle of the window, so a sticky header it scrolls clear of is fine.
// A modal and a backdrop over the whole window are meant to take every click under them.
function coveredControls(): DomFinding[] {
  const findings: DomFinding[] = []
  const { scrollX, scrollY } = window
  // Bringing a control into view scrolls the boxes holding it too: each is put back as it was.
  const scrolled = new Map<Element, [number, number]>()

  for (const control of document.querySelectorAll(CONTROLS)) {
    const first = control.getClientRects()[0]

    if (ignored(control) || first === undefined || first.width <= 1 || first.height <= 1 || !visible(control) || getComputedStyle(control).pointerEvents === 'none' || control.closest('[inert]') !== null)
      continue

    for (let at = control.parentElement; at !== null; at = at.parentElement) {
      if (!scrolled.has(at) && (at.scrollTop !== 0 || at.scrollLeft !== 0 || at.scrollHeight > at.clientHeight || at.scrollWidth > at.clientWidth))
        scrolled.set(at, [at.scrollLeft, at.scrollTop])
    }

    control.scrollIntoView({ block: 'center', inline: 'center' })

    // A link wrapping over two lines is hit on its first.
    const rect = control.getClientRects()[0]!
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const hit = x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight ? document.elementFromPoint(x, y) : null

    if (hit === null || control.contains(hit) || hit.contains(control) || [...(control as HTMLInputElement).labels ?? []].some(label => label.contains(hit)) || hit.closest('dialog[open], [aria-modal="true"]') !== null)
      continue

    const layer = layerOf(hit)
    const box = layer.getBoundingClientRect()

    if (box.left <= 0 && box.top <= 0 && box.right >= window.innerWidth && box.bottom >= window.innerHeight)
      continue

    findings.push({ kind: 'covered', selector: describe(control), message: `covered by ${describe(layer)}, which takes the click` })
  }

  for (const [element, [left, top]] of scrolled)
    element.scrollTo(left, top)

  window.scrollTo(scrollX, scrollY)

  return findings
}

// Text-size: text under 12px anywhere, and at a phone width a form field under 16px.
function smallText(phone: boolean): DomFinding[] {
  const lines = new Map<string, DomFinding>()
  const add = (finding: DomFinding): void => {
    lines.set(`${finding.selector}|${finding.message}`, finding)
  }

  for (const element of document.body.querySelectorAll('*')) {
    if (ignored(element) || !visible(element) || ownTexts(element).length === 0 || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(element.tagName))
      continue

    const size = Number.parseFloat(getComputedStyle(element).fontSize)

    if (size > 0 && size < SMALLEST_TEXT)
      add({ kind: 'text-size', selector: describe(element), message: `${Math.round(size * 10) / 10}px text, under ${SMALLEST_TEXT}px` })
  }

  if (phone) {
    for (const field of document.querySelectorAll(FIELDS)) {
      const size = Number.parseFloat(getComputedStyle(field).fontSize)

      if (!ignored(field) && visible(field) && size < SMALLEST_FIELD)
        add({ kind: 'text-size', selector: describe(field), message: `${Math.round(size * 10) / 10}px text in a field, under ${SMALLEST_FIELD}px: iOS zooms in on focus` })
    }
  }

  return [...lines.values()]
}

// Stretch: a raster image drawn at another aspect ratio than its file, object-fit left at fill; an svg letterboxes through its viewBox instead.
function stretchedImages(): DomFinding[] {
  const findings: DomFinding[] = []

  for (const image of document.images) {
    const source = image.currentSrc || image.src
    const style = getComputedStyle(image)

    if (ignored(image) || !image.complete || image.naturalWidth === 0 || image.naturalHeight === 0 || SVG_SOURCE.test(source) || style.objectFit !== 'fill' || !visible(image))
      continue

    const rect = image.getBoundingClientRect()
    const inset = (a: string, b: string): number => ['padding', 'border'].reduce((sum, kind) => sum + (Number.parseFloat(style.getPropertyValue(`${kind}-${a}${kind === 'border' ? '-width' : ''}`)) || 0) + (Number.parseFloat(style.getPropertyValue(`${kind}-${b}${kind === 'border' ? '-width' : ''}`)) || 0), 0)
    const width = rect.width - inset('left', 'right')
    const height = rect.height - inset('top', 'bottom')

    if (width <= 1 || height <= 1)
      continue

    const drawn = width / height
    const file = image.naturalWidth / image.naturalHeight

    // A pixel of rounding moves the ratio of a small image, so a few percent are let through.
    if (Math.abs(drawn - file) / file > 0.03)
      findings.push({ kind: 'stretch', selector: describe(image), message: `drawn ${Math.round(width)}×${Math.round(height)}px, the file is ${image.naturalWidth}×${image.naturalHeight}: stretched` })
  }

  return findings
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const
const OPPOSITE = { top: 'bottom', right: 'left', bottom: 'top', left: 'right' } as const
// Borders this far apart or closer draw one thick line; one laid over the other by a -1px margin draws a single line.
const TOUCHING = 1
const MERGED = -0.5

type Side = typeof SIDES[number]

// The sides on which an element draws a border line.
function borderSides(element: Element): Side[] {
  const style = getComputedStyle(element)

  return SIDES.filter(side => Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && !['none', 'hidden'].includes(style.getPropertyValue(`border-${side}-style`)) && alpha(style.getPropertyValue(`border-${side}-color`)) > 0)
}

// Two borders of one colour read as one thick line; an accent against a hairline, a selected tab's say, is drawn on purpose.
function sameColour(a: Element, aSide: Side, b: Element, bSide: Side): boolean {
  const channels = (element: Element, side: Side): number[] => (getComputedStyle(element).getPropertyValue(`border-${side}-color`).match(NUMBERS) ?? []).map(Number)
  const [x, y] = [channels(a, aSide), channels(b, bSide)]

  return x.slice(0, 3).every((value, i) => Math.abs(value - (y[i] ?? 0)) <= 32)
}

// How far apart two edges facing the same way are, inward from `side`.
function gapInward(side: Side, outer: number, inner: number): number {
  return side === 'top' || side === 'left' ? inner - outer : outer - inner
}

function joinSides(sides: Side[]): string {
  return sides.length === 1 ? sides[0]! : `${sides.slice(0, -1).join(', ')} and ${sides.at(-1)}`
}

// Parts of one collapsed table share their borders, drawn once.
function collapsedTogether(a: Element, b: Element): boolean {
  const table = a.closest('table')

  return table !== null && table === (b.closest('table') ?? (b.tagName === 'TABLE' ? b : null)) && getComputedStyle(table).borderCollapse === 'collapse'
}

// Double-border: a border drawn against its container's or the next sibling's in the same colour, nothing between, so the eye reads one thick line.
function doubleBorders(): DomFinding[] {
  const findings: DomFinding[] = []

  for (const element of document.body.querySelectorAll('*')) {
    const own = borderSides(element)

    if (ignored(element) || own.length === 0 || !visible(element))
      continue

    const rect = element.getBoundingClientRect()
    let container = element.parentElement

    while (container !== null && container !== document.body && borderSides(container).length === 0)
      container = container.parentElement

    if (container !== null && container !== document.body && !collapsedTogether(element, container)) {
      const outer = container.getBoundingClientRect()
      const style = getComputedStyle(container)
      const inner = { top: outer.top + Number.parseFloat(style.borderTopWidth), right: outer.right - Number.parseFloat(style.borderRightWidth), bottom: outer.bottom - Number.parseFloat(style.borderBottomWidth), left: outer.left + Number.parseFloat(style.borderLeftWidth) }
      const theirs = borderSides(container)
      const sides = own.filter((side) => {
        const gap = gapInward(side, inner[side], rect[side])

        return theirs.includes(side) && gap > MERGED && gap <= TOUCHING && sameColour(element, side, container, side)
      })

      if (sides.length > 0)
        findings.push({ kind: 'double-border', selector: describe(element), message: `its ${joinSides(sides)} border ${sides.length === 1 ? 'sits' : 'sit'} against ${describe(container)}'s, nothing between` })
    }

    const next = element.nextElementSibling

    if (next === null || !visible(next) || collapsedTogether(element, next))
      continue

    const after = next.getBoundingClientRect()
    const theirs = borderSides(next)

    for (const side of ['bottom', 'right'] as const) {
      const gap = side === 'bottom' ? after.top - rect.bottom : after.left - rect.right
      const along = side === 'bottom' ? Math.min(rect.right, after.right) - Math.max(rect.left, after.left) : Math.min(rect.bottom, after.bottom) - Math.max(rect.top, after.top)

      if (own.includes(side) && theirs.includes(OPPOSITE[side]) && gap > MERGED && gap <= TOUCHING && along > 0 && sameColour(element, side, next, OPPOSITE[side]))
        findings.push({ kind: 'double-border', selector: describe(element), message: `its ${side} border sits against the ${OPPOSITE[side]} border of the next ${describe(next)}` })
    }
  }

  return findings
}

// Images that failed to load, oversized rasters, and broken or empty inline SVGs.
function imageChecks(): DomFinding[] {
  const findings: DomFinding[] = []
  const dpr = window.devicePixelRatio || 1

  for (const image of document.images) {
    if (ignored(image))
      continue

    const source = image.currentSrc || image.src

    if (source !== '' && image.complete && image.naturalWidth === 0) {
      findings.push({ kind: 'image', selector: describe(image), message: `${source.length > 120 ? `${source.slice(0, 117)}...` : source} did not load` })

      continue
    }

    if (image.complete && image.naturalWidth >= OVERSIZED_MIN_WIDTH && !SVG_SOURCE.test(source) && visible(image)) {
      const rect = image.getBoundingClientRect()

      if (image.naturalWidth > rect.width * dpr * OVERSIZED_RATIO)
        findings.push({ kind: 'image', selector: describe(image), message: `oversized image: ${image.naturalWidth}×${image.naturalHeight}px drawn at ${Math.round(rect.width)}×${Math.round(rect.height)}px` })
    }
  }

  for (const use of document.querySelectorAll('svg use')) {
    const svg = use.closest('svg')

    if (svg === null || ignored(use) || !visible(svg) || use.closest('defs, symbol') !== null)
      continue

    const href = use.getAttribute('href') ?? use.getAttribute('xlink:href') ?? use.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? ''

    if (!href.startsWith('#'))
      continue

    const targetId = href.slice(1)

    if (targetId === '' || document.getElementById(targetId) === null)
      findings.push({ kind: 'image', selector: describe(svg), message: `broken <use href="${href}">: target id not found` })
  }

  for (const svg of document.querySelectorAll('svg')) {
    if (ignored(svg) || !visible(svg) || svg.closest('[aria-hidden="true"]') !== null || svg.closest('defs, symbol') !== null)
      continue

    const hasDrawable = [...svg.querySelectorAll(SVG_DRAWABLE)].some(element => element.closest(SVG_NON_RENDERED) === null)

    if (!hasDrawable)
      findings.push({ kind: 'image', selector: describe(svg), message: 'empty <svg> has no drawable elements' })
  }

  return findings
}

const ZOOM_DISABLED = /user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?(?:\D|$)/i

// Semantic accessibility checks: missing img alt, unlabeled form controls, nameless buttons/links, heading hierarchy jumps, multiple h1s, duplicate ids, broken #anchor links.
function a11yChecks(): DomFinding[] {
  const findings: DomFinding[] = []

  for (const image of document.images) {
    if (ignored(image) || !visible(image) || image.getAttribute('aria-hidden') === 'true' || image.getAttribute('role') === 'presentation' || image.getAttribute('role') === 'none')
      continue

    if (!image.hasAttribute('alt'))
      findings.push({ kind: 'a11y', selector: describe(image), message: '<img> has no alt attribute (use alt="" for decorative images)' })
  }

  const controls = document.querySelectorAll('input:not([type="hidden"], [type="submit"], [type="button"], [type="reset"], [type="image"]), select, textarea')

  for (const control of controls) {
    if (ignored(control) || !visible(control) || (control as HTMLInputElement).disabled || control.closest('[aria-hidden="true"]') !== null)
      continue

    const labels = (control as HTMLInputElement).labels
    const hasLabel = (labels !== null && labels !== undefined && labels.length > 0)
      || (control.getAttribute('aria-label') ?? '').trim() !== ''
      || (control.getAttribute('aria-labelledby') ?? '').trim() !== ''
      || (control.getAttribute('title') ?? '').trim() !== ''

    if (!hasLabel)
      findings.push({ kind: 'a11y', selector: describe(control), message: 'form field has no <label> or aria-label' })
  }

  for (const control of document.querySelectorAll(INTERACTIVE)) {
    if (ignored(control) || !visible(control) || (control as HTMLButtonElement).disabled || control.closest('[aria-hidden="true"]') !== null)
      continue

    const hasName = (control.textContent ?? '').trim() !== ''
      || (control.getAttribute('aria-label') ?? '').trim() !== ''
      || (control.getAttribute('aria-labelledby') ?? '').trim() !== ''
      || (control.getAttribute('title') ?? '').trim() !== ''
      || [...control.querySelectorAll('img[alt]')].some(img => (img.getAttribute('alt') ?? '').trim() !== '')
      || [...control.querySelectorAll('svg title')].some(title => (title.textContent ?? '').trim() !== '')

    if (!hasName) {
      const isLink = control.tagName === 'A' || control.getAttribute('role') === 'link'

      findings.push({ kind: 'a11y', selector: describe(control), message: `${isLink ? 'link' : 'button'} has no accessible name (add text, aria-label, or title)` })
    }
  }

  let prevLevel = 0
  let h1Count = 0

  for (const heading of document.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    if (ignored(heading) || !visible(heading) || heading.closest('[aria-hidden="true"]') !== null)
      continue

    const level = Number(heading.tagName[1])

    if (level === 1) {
      h1Count++

      if (h1Count > 1)
        findings.push({ kind: 'a11y', selector: describe(heading), message: 'multiple <h1> headings on the page' })
    }

    if (prevLevel > 0 && level > prevLevel + 1)
      findings.push({ kind: 'a11y', selector: describe(heading), message: `<h${level}> skips heading level after <h${prevLevel}>` })

    prevLevel = level
  }

  const ids = new Map<string, { first: Element, count: number }>()

  for (const element of document.querySelectorAll('[id]')) {
    if (ignored(element) || element.id === '')
      continue

    const entry = ids.get(element.id)

    if (entry === undefined)
      ids.set(element.id, { first: element, count: 1 })
    else
      entry.count++
  }

  for (const [id, { first, count }] of ids) {
    if (count > 1)
      findings.push({ kind: 'a11y', selector: describe(first), message: `duplicate id "${id}" appears ${count} times` })
  }

  const namedAnchors = new Set([...document.querySelectorAll('a[name]')].map(anchor => anchor.getAttribute('name') ?? '').filter(Boolean))

  for (const link of document.querySelectorAll('a[href^="#"]')) {
    if (ignored(link) || !visible(link) || link.closest('[aria-hidden="true"]') !== null)
      continue

    const href = link.getAttribute('href') ?? ''
    const fragment = href.slice(1)

    if (fragment === '' || fragment.toLowerCase() === 'top')
      continue

    let decoded = fragment

    try {
      decoded = decodeURIComponent(fragment)
    }
    catch {}

    if (document.getElementById(fragment) === null && document.getElementById(decoded) === null && !namedAnchors.has(fragment) && !namedAnchors.has(decoded))
      findings.push({ kind: 'a11y', selector: describe(link), message: `broken anchor link "${href}" (no matching id or name in document)` })
  }

  return findings
}

// Document head hygiene: title, charset, zoom-blocking viewport, empty meta description.
function headChecks(): DomFinding[] {
  const findings: DomFinding[] = []

  if (ignored(document.head))
    return findings

  if (document.title.trim() === '')
    findings.push({ kind: 'head', selector: 'head', message: 'missing or empty <title>' })

  if (document.querySelector('meta[charset], meta[http-equiv="content-type" i]') === null && document.characterSet.toLowerCase() !== 'utf-8')
    findings.push({ kind: 'head', selector: 'head', message: `missing <meta charset="utf-8"> (decoded as ${document.characterSet})` })

  const viewport = document.querySelector('meta[name="viewport"]')
  const content = viewport?.getAttribute('content') ?? ''

  if (viewport === null)
    findings.push({ kind: 'head', selector: 'head', message: 'missing <meta name="viewport">, so a phone lays the page out 980px wide and zooms it out' })

  if (viewport !== null && !ignored(viewport) && content !== '' && ZOOM_DISABLED.test(content))
    findings.push({ kind: 'head', selector: 'meta[name="viewport"]', message: 'viewport meta blocks pinch-to-zoom' })

  const description = document.querySelector('meta[name="description"]')

  if (description !== null && !ignored(description) && (description.getAttribute('content') ?? '').trim() === '')
    findings.push({ kind: 'head', selector: 'meta[name="description"]', message: 'empty meta description' })

  return findings
}

// Marks a few elements per family, weight and style holding text of their own, so CDP can find them by selector.
export function markFontSamples({ mark, perStyle, max }: { mark: string, perStyle: number, max: number }): FontSample[] {
  anyIgnored = document.querySelector(`[${IGNORE_ATTR}]`) !== null
  const counts = new Map<string, number>()
  const samples: FontSample[] = []

  for (const element of document.body.querySelectorAll('*')) {
    if (ignored(element) || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName))
      continue

    const hasText = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '')
    const rect = element.getBoundingClientRect()

    if (!hasText || rect.width === 0 || rect.height === 0)
      continue

    const style = getComputedStyle(element)
    const key = `${style.fontFamily}|${style.fontWeight}|${style.fontStyle}`
    const count = (counts.get(key) ?? 0) + 1

    counts.set(key, count)

    if (count <= perStyle && samples.length < max) {
      element.setAttribute(mark, String(samples.length))
      samples.push({ index: samples.length, stack: style.fontFamily, selector: describe(element), style: key, count: 0 })
    }
  }

  return samples.map(sample => ({ ...sample, count: counts.get(sample.style) ?? 1 }))
}

// The families of the web fonts the page loaded, lowercase and unquoted.
export function loadedWebFonts(): string[] {
  return [...document.fonts].filter(face => face.status === 'loaded').map(face => face.family.replace(QUOTES, '').toLowerCase())
}

// Whether the browser draws `family` with every glyph the same width.
export function monospaced(family: string): boolean {
  const context = document.createElement('canvas').getContext('2d')

  if (context === null)
    return false

  context.font = `32px "${family}"`

  return Math.abs(context.measureText('iiiiii').width - context.measureText('MMMMMM').width) < 0.5
}

export async function fontsReady(): Promise<void> {
  await document.fonts.ready
}

/** Scrolls through the page in viewport-height steps so lazy images and scroll-reveal sections load, waits for media/fonts, then returns to top. */
export async function scrollPage(): Promise<void> {
  const step = Math.max(100, window.innerHeight)
  const maxSteps = 50
  let y = 0

  for (let i = 0; i < maxSteps; i++) {
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)

    if (y >= maxY)
      break

    y = Math.min(y + step, maxY)
    window.scrollTo(0, y)
    await new Promise(resolve => setTimeout(resolve, 50))
  }

  const pending = [...document.images]
    .filter(image => (image.currentSrc || image.src) !== '' && !image.complete && image.checkVisibility({ visibilityProperty: true }))
    .map(async image => new Promise<void>((resolve) => {
      const done = (): void => resolve()

      image.addEventListener('load', done, { once: true })
      image.addEventListener('error', done, { once: true })
    }))

  if (pending.length > 0)
    await Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, 3000))])

  await document.fonts.ready
  window.scrollTo(0, 0)
}

// Takes off the marks markFontSamples left once CDP has read them.
export function unmarkFontSamples(mark: string): void {
  for (const element of document.querySelectorAll(`[${mark}]`))
    element.removeAttribute(mark)
}

// The accessible name or the text an element shows, when short enough to tell it from the others.
function labelOf(element: Element): string {
  const named = element.getAttribute('aria-label') ?? element.getAttribute('alt') ?? element.getAttribute('title') ?? element.getAttribute('placeholder')
  const text = (named ?? element.textContent ?? '').replace(SPACES, ' ').trim()

  return text.length <= LABEL_CAP ? text : ''
}

/** Every element drawn with a box, parents before children, its parent being the nearest one drawn; an svg is one box. */
export function layoutBoxes(): LayoutBox[] {
  const boxes: LayoutBox[] = []
  const round = (value: number): number => Math.round(value * 100) / 100

  const walk = (element: Element, parent: number): void => {
    const tag = element.localName

    if (UNBOXED.has(tag))
      return

    let own = parent

    if (visible(element)) {
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      const sides = ['top', 'right', 'bottom', 'left']

      own = boxes.length
      boxes.push({
        parent,
        id: element.id,
        selector: describe(element),
        tag,
        label: labelOf(element),
        x: round(rect.left + scrollX),
        y: round(rect.top + scrollY),
        width: round(rect.width),
        height: round(rect.height),
        padding: sides.map(side => round(Number.parseFloat(style.getPropertyValue(`padding-${side}`)))),
        border: sides.map(side => round(Number.parseFloat(style.getPropertyValue(`border-${side}-width`)))),
      })
    }

    if (tag !== 'svg') {
      for (const child of element.children)
        walk(child, own)
    }
  }

  walk(document.documentElement, -1)

  return boxes
}

/** What takes the click from the element marked `data-page-target` at its centre, scrolled to the middle of the window: unlike a check, a backdrop over the whole window counts, since the click would land on it. */
export function coverOf(): string | undefined {
  const target = document.querySelector('[data-page-target]')

  target?.removeAttribute('data-page-target')

  if (target === null)
    return undefined

  target.scrollIntoView({ block: 'center', inline: 'center' })

  const rect = target.getClientRects()[0]

  if (rect === undefined)
    return undefined

  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  const hit = x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight ? document.elementFromPoint(x, y) : null

  if (hit === null || target.contains(hit) || hit.contains(target) || [...(target as HTMLInputElement).labels ?? []].some(label => label.contains(hit)))
    return undefined

  return describe(layerOf(hit))
}

async function ended(animation: Animation): Promise<void> {
  // A cancelled animation rejects instead.
  try {
    await animation.finished
  }
  catch {}
}

/** Resolves once the finite animations and transitions running now have ended, or after `cap` milliseconds: a spinner loops forever. */
export async function animationsDone(cap: number): Promise<void> {
  const finite = document.getAnimations().filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)

  await Promise.race([Promise.all(finite.map(ended)), new Promise(resolve => setTimeout(resolve, cap))])
}
