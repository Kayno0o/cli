import type { Finding } from '../src/report'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const FIXTURES = new URL('fixtures/', import.meta.url).pathname
const KINDS = ['overflow', 'console', 'request', 'font', 'contrast', 'tap-target', 'padding', 'wrap', 'clip', 'spill', 'overlap', 'text-size', 'stretch', 'double-border', 'image', 'layout-shift', 'covered', 'blank-scroll']
const BLANK_SCROLL = ['contained', 'hidden', 'transparent', 'empty', 'long', 'padding', 'contained-filter', 'nested', 'body-text', 'body-background', 'pseudo', 'smooth', 'inner', 'inner-content']
const temp = tempDirs()

interface Report {
  shots: { target: string, width: number, path: string }[]
  findings: Finding[]
  failed: { target: string, error: string }[]
}

async function page(args: string[]): Promise<{ code: number, out: string, err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: FIXTURES, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

describe('page check', () => {
  const out = temp('page-check-')
  let report: Report
  let code: number

  // One run over every fixture, starting Chromium being the slow part.
  beforeAll(async () => {
    const run = await page(['check', 'clean.html', 'webfont.html', 'scrollbar.html', 'no-viewport.html', 'covered-modal.html', 'covered-dialog.html', 'console-frame.html', 'tap-target-links.html', ...BLANK_SCROLL.map(name => `blank-scroll-${name}.html`), ...KINDS.map(kind => `${kind}.html`), '-o', out, '--json'])

    code = run.code
    report = JSON.parse(run.out) as Report
  }, 120_000)

  function lines(target: string): string[] {
    return report.findings.filter(finding => finding.target === target).map(({ width, kind, selector, message }) => `${width} ${kind} ${selector ?? '-'}: ${message}`)
  }

  test('shoots each target at 1440 and 400 into --out and exits 1 on a finding', () => {
    expect(code).toBe(1)
    expect(report.failed).toEqual([])
    expect(report.shots.filter(shot => shot.target === 'clean.html')).toEqual([{ target: 'clean.html', width: 1440, path: `${out}/clean-1440.png` }, { target: 'clean.html', width: 400, path: `${out}/clean-400.png` }])
    expect(report.shots.every(shot => existsSync(shot.path))).toBe(true)
  })

  test('a clean page has nothing to report', () => {
    expect(lines('clean.html')).toEqual([])
  })

  test('a console call is reported once, one from a frame the page removed too, after the others', () => {
    expect(lines('console-frame.html')).toEqual(['1440 console -: warning: main warning', '1440 console -: main error', '1440 console -: frame error'])
  })

  test('overflow names the element where the sideways scroll starts', () => {
    expect(lines('overflow.html')).toEqual(['400 overflow div.wide: right edge at 716px, 316px past the 400px viewport'])
  })

  test('a 100vw element overflows by the scrollbar a desktop draws and a phone does not', () => {
    expect(lines('scrollbar.html')).toEqual(['1440 overflow div.full: right edge at 1440px, 15px past the 1425px viewport'])
  })

  test('a page without a viewport meta is said so, and a phone lays it out 980px wide', () => {
    expect(lines('no-viewport.html')).toEqual(['1440 head head: missing <meta name="viewport">, so a phone lays the page out 980px wide and zooms it out'])
  })

  test('a control another element takes the click from, not one under a sticky header it scrolls clear of, its own label, a modal dialog or a backdrop over the whole window', () => {
    expect(lines('covered.html')).toEqual(['1440 covered button.save: covered by div.bar, which takes the click', '400 covered button.save: covered by div.bar, which takes the click'])
    expect(lines('covered-modal.html')).toEqual([])
    expect(lines('covered-dialog.html')).toEqual([])
  })

  test('a page scrolling past its last content names what stretches it, a span its scroller does not hold first, at every width', () => {
    const span = 'the page scrolls NNNpx past its last content into blank space, stretched by span.sr-only (absolute, its containing block outside its scroller div.pane)'

    expect(lines('blank-scroll-contained.html')).toEqual([])
    expect(lines('blank-scroll-contained-filter.html').map(line => line.replace(/\d+px past/, 'NNNpx past'))).toEqual(['1440', '400'].map(width => `${width} blank-scroll html: the page scrolls NNNpx past its last content into blank space, stretched by div.spacer`))
    expect(lines('blank-scroll.html').map(line => line.replace(/\d+px past/, 'NNNpx past'))).toEqual([`1440 blank-scroll html: ${span}`, `400 blank-scroll html: ${span}`])
  })

  test('a scroller other than the document scrolling into blank is named with what stretches it, one scrolling over real content is not', () => {
    expect(lines('blank-scroll-inner.html').map(line => line.replace(/\d+px past/, 'NNNpx past'))).toEqual(['1440', '400'].map(width => `${width} blank-scroll div.root: the scroller scrolls NNNpx past its last content into blank space, stretched by span.sr-only (absolute, its containing block outside its scroller div#list)`))
    expect(lines('blank-scroll-inner-content.html')).toEqual([])
  })

  test('an invisible, transparent or empty element holding the page open is named', () => {
    const blank = (what: string): string[] => ['1440', '400'].map(width => `${width} blank-scroll html: the page scrolls NNNpx past its last content into blank space, stretched by ${what}`)

    const rounded = (target: string): string[] => lines(target).map(line => line.replace(/\d+px past/, 'NNNpx past'))

    expect(rounded('blank-scroll-hidden.html')).toEqual(blank('div.ghost'))
    expect(rounded('blank-scroll-transparent.html')).toEqual(blank('div.ghost'))
    expect(rounded('blank-scroll-empty.html')).toEqual(blank('div.spacer'))
  })

  test('a long page whose content reaches the bottom, a sticky or fixed bar and the wrappers\' own padding are no blank scroll', () => {
    expect(lines('blank-scroll-long.html')).toEqual([])
    expect(lines('blank-scroll-padding.html')).toEqual([])
  })

  test('the page is named by the innermost element holding it open, not its app-root wrapper', () => {
    expect(lines('blank-scroll-nested.html').map(line => line.replace(/\d+px past/, 'NNNpx past'))).toEqual(['1440', '400'].map(width => `${width} blank-scroll html: the page scrolls NNNpx past its last content into blank space, stretched by div.spacer`))
  })

  test('text directly in body is painted content', () => {
    expect(lines('blank-scroll-body-text.html')).toEqual([])
  })

  test('the background of body itself is painted content', () => {
    expect(lines('blank-scroll-body-background.html')).toEqual([])
  })

  test('a block painted by a pseudo-element is painted content', () => {
    expect(lines('blank-scroll-pseudo.html')).toEqual([])
  })

  test('a smooth-scrolling page with a sticky footer is no blank scroll', () => {
    expect(lines('blank-scroll-smooth.html')).toEqual([])
  })

  test('console errors, warnings and uncaught exceptions, once for every width', () => {
    expect(lines('console.html')).toEqual(['1440 console -: boom', '1440 console -: warning: careful', '1440 console -: uncaught Error: bad'])
  })

  test('a request that fails', () => {
    expect(lines('request.html')).toEqual([`1440 request -: GET file://${FIXTURES}missing.css failed: net::ERR_FILE_NOT_FOUND`])
  })

  test('text drawn in a fallback font names the font drawn', () => {
    const [line, ...rest] = lines('font.html')

    expect(rest).toEqual([])
    expect(line).toMatch(/^1440 font p\.lead: font-family "No Such Font Zz", monospace drawn in .+: No Such Font Zz is not available$/)
  })

  test('a web font whose face is named for its weight, and an element drawn in it holding a child in another font, are no fallback', () => {
    expect(lines('webfont.html')).toEqual([])
  })

  test('text under WCAG AA contrast, once for every width', () => {
    expect(lines('contrast.html')).toEqual(['1440 contrast body > p:nth-of-type(2): rgb(153, 153, 153) on rgb(255, 255, 255), 2.84:1, needs 4.5:1'])
  })

  test('a tap target under 44px at a phone width, 24px is enough wider', () => {
    expect(lines('tap-target.html')).toEqual(['400 tap-target button.close: 30×30px, under 44px'])
  })

  test('a link alone in inline wrappers mid-sentence is exempt from the tap target size, one filling its block is not', () => {
    expect(lines('tap-target-links.html').map(line => line.replace(/\d+×\d+px/, 'SIZE'))).toEqual([
      '1440 tap-target a.alone: SIZE, under 24px',
      '1440 tap-target a.alone-wrapped: SIZE, under 24px',
      '400 tap-target a.alone: SIZE, under 44px',
      '400 tap-target a.alone-wrapped: SIZE, under 44px',
    ])
  })

  test('text touching the edge of its box', () => {
    expect(lines('padding.html')).toEqual(['1440 padding span.chip: text touches its top, right, bottom and left edge, no padding', '400 padding span.chip: text touches its top, right, bottom and left edge, no padding'])
  })

  test('a word wrapped inside itself, not text wrapping between words', () => {
    expect(lines('wrap.html')).toEqual(['1440 wrap b.env: "Production" wraps inside the word: P|r|o|d|u|c|t|i|o|n', '1440 wrap code.host: "prod-web-01.example.com" wraps inside the word: prod-web-01.example.co|m', '400 wrap b.env: "Production" wraps inside the word: P|r|o|d|u|c|t|i|o|n', '400 wrap code.host: "prod-web-01.example.com" wraps inside the word: prod-web-01.example.co|m'])
  })

  test('text cut by its box with nothing holding it whole, not text that fits or has a title', () => {
    expect(lines('clip.html')).toEqual(['1440 clip div.name: text cut to 96px of 163px wide, no title', '1440 clip div.cut: text cut to 20px of 60px tall, no title', '400 clip div.name: text cut to 96px of 163px wide, no title', '400 clip div.cut: text cut to 20px of 60px tall, no title'])
  })

  test('text running past the edge its box draws', () => {
    expect(lines('spill.html')).toEqual(['1440 spill span.tag: text runs 54px past its right edge', '400 spill span.tag: text runs 54px past its right edge'])
  })

  test('text drawn over other text, not text under an opaque panel', () => {
    expect(lines('overlap.html')).toEqual(['1440 overlap span.second: "Second label" drawn over "First label" (span.first)', '400 overlap span.second: "Second label" drawn over "First label" (span.first)'])
  })

  test('text under 12px, and a form field under 16px at a phone width', () => {
    expect(lines('text-size.html')).toEqual(['1440 text-size p.fine: 10px text, under 12px', '400 text-size p.fine: 10px text, under 12px', '400 text-size input.search: 14px text in a field, under 16px: iOS zooms in on focus'])
  })

  test('an image drawn at another aspect ratio than its file, not one scaled or covered', () => {
    expect(lines('stretch.html')).toEqual(['1440 stretch img.hero: drawn 100×100px, the file is 40×20: stretched', '400 stretch img.hero: drawn 100×100px, the file is 40×20: stretched'])
  })

  test('a border drawn against another with nothing between, not one padded, merged by a negative margin or collapsed', () => {
    expect(lines('double-border.html')).toEqual(['1440 double-border table.grid: its top, right, bottom and left border sit against div.card\'s, nothing between', '1440 double-border li.row: its bottom border sits against the top border of the next li.row', '400 double-border table.grid: its top, right, bottom and left border sit against div.card\'s, nothing between', '400 double-border li.row: its bottom border sits against the top border of the next li.row'])
  })

  test('an image that did not load', () => {
    expect(lines('image.html')).toEqual(['1440 image img.hero: data:image/png;base64,AAAA did not load', '400 image img.hero: data:image/png;base64,AAAA did not load'])
  })

  test('a layout shift score over 0.1 names what moved', () => {
    const found = lines('layout-shift.html')

    expect(found).toHaveLength(2)
    expect(found.every(line => (/^\d+ layout-shift div\.content: layout shift score \d\.\d\d, over 0\.1$/).test(line))).toBe(true)
  })
})

describe('page check output', () => {
  test('prints the PNG paths, then each target, width and kind with its findings under it', async () => {
    const out = temp('page-check-')
    const { code, out: printed } = await page(['check', 'tap-target.html', '-w', '375', '-o', out])

    expect(code).toBe(1)
    expect(printed).toBe(`${out}/tap-target-375.png\ntap-target.html 375px tap-target\n  button.close: 30×30px, under 44px\n`)
  }, 60_000)

  test('exits 0 on a clean page and --skip leaves a kind out', async () => {
    const out = temp('page-check-')

    expect((await page(['check', 'clean.html', '-w', '1024', '-o', out])).code).toBe(0)
    expect((await page(['check', 'tap-target.html', '-w', '375', '-o', out, '--skip', 'tap-target'])).code).toBe(0)
  }, 60_000)

  test('content a --click pushes down is the page answering it, not a layout shift', async () => {
    const file = `${temp('page-check-')}/menu.html`

    await Bun.write(file, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Menu</title><style>body{font-family:monospace;margin:16px}button{font:inherit;min-width:48px;min-height:48px}</style><button id="more" onclick="document.body.insertAdjacentHTML(\'afterbegin\', \'<div style=&quot;height:300px&quot;>Menu</div>\')">More</button><div style="height:600px">Content</div>')

    expect((await page(['check', file, '-w', '400', '--click', '#more', '--delay', '300', '--only', 'layout-shift', '--no-shots'])).code).toBe(0)
  }, 60_000)

  test('a missing file and an unknown kind are usage errors', async () => {
    expect((await page(['check', 'nope.html'])).code).toBe(2)
    expect((await page(['check', 'clean.html', '--skip', 'colour'])).code).toBe(2)
  })
})

describe('page check behind a login', () => {
  const thirdParty: (string | null)[] = []
  const assets = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
    thirdParty.push(request.headers.get('authorization'))

    return new Response(null, { status: 204 })
  } })
  // The app lets in a session cookie or a bearer token and sends anyone else to its login page.
  const app = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
    const url = new URL(request.url)
    const signedIn = (request.headers.get('cookie') ?? '').includes('session=ok') || request.headers.get('authorization') === 'Bearer t'

    if (url.pathname === '/login')
      return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>login</title><style>body{font-family:monospace}</style><p>Sign in</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } })

    if (!signedIn)
      return Response.redirect(`${url.origin}/login`, 302)

    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>app</title><style>body{font-family:monospace}</style><p>Dashboard</p><script>fetch('${assets.url.href}beacon', { mode: 'no-cors' })</script>`, { headers: { 'content-type': 'text/html; charset=utf-8' } })
  } })
  const home = `${app.url.href}home`

  afterAll(async () => {
    await app.stop(true)
    await assets.stop(true)
  })

  test('a page sent to its login page says where it landed', async () => {
    const { code, out } = await page(['check', home, '-w', '1024', '-o', temp('page-auth-'), '--json'])

    expect(code).toBe(1)
    expect((JSON.parse(out) as Report).findings).toEqual([{ target: home, width: 1024, kind: 'redirect', message: `landed on ${app.url.href}login` }])
  }, 60_000)

  test('a session cookie gets the page itself', async () => {
    expect((await page(['check', home, '-w', '1024', '-o', temp('page-auth-'), '--cookie', 'session=ok'])).code).toBe(0)
  }, 60_000)

  test('a header reaches the target\'s origin and no other', async () => {
    thirdParty.length = 0

    expect((await page(['check', home, '-w', '1024', '-o', temp('page-auth-'), '-H', 'Authorization: Bearer t'])).code).toBe(0)
    expect(thirdParty).toEqual([null])
  }, 60_000)

  test('a storage state file starts every page signed in', async () => {
    const state = `${temp('page-auth-')}/state.json`

    await Bun.write(state, JSON.stringify({ cookies: [{ name: 'session', value: 'ok', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }))

    expect((await page(['check', home, '-w', '1024', '-o', temp('page-auth-'), '--storage-state', state])).code).toBe(0)
  }, 60_000)

  test('a malformed cookie or header is a usage error that does not echo it', async () => {
    const cookie = await page(['check', home, '--cookie', 'secretvalue'])
    const header = await page(['check', home, '-H', 'Bearer secretvalue'])

    expect([cookie.code, header.code]).toEqual([2, 2])
    expect(cookie.err + header.err).not.toContain('secretvalue')
  })
})

describe('page check dark mode, --only, --no-shots, interactions, a11y, head', () => {
  test('--dark, --only, --no-shots, --click, --fill, and semantic a11y/head checks', async () => {
    const dir = temp('page-features-')
    const darkFile = `${dir}/dark.html`
    const a11yFile = `${dir}/a11y.html`
    const interactiveFile = `${dir}/modal.html`

    await Bun.write(darkFile, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Dark</title><style>body{font-family:monospace;background:#fff;color:#111}@media(prefers-color-scheme:dark){body{background:#111;color:#222}}</style><p class="msg">Dark contrast fail</p>')
    await Bun.write(a11yFile, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, maximum-scale=1"><style>body{font-family:monospace}</style><h1>One</h1><h3>Skipped</h3><img src="data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'20\' height=\'20\'></svg>"><input type="text">')
    await Bun.write(interactiveFile, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Modal</title><style>body{font-family:monospace}#panel{display:none}#panel.open{display:block;width:700px}</style><input id="name" aria-label="Name"><button id="open" onclick="document.getElementById(\'panel\').classList.add(\'open\')">Open</button><div id="panel">Opened panel overflowing phone</div>')

    const dark = await page(['check', darkFile, '-w', '800x600@2x', '--dark', '--only', 'contrast', '--no-shots', '--json'])
    const darkReport = JSON.parse(dark.out) as Report

    expect(dark.code).toBe(1)
    expect(darkReport.shots).toEqual([])
    expect(darkReport.findings.some(f => f.kind === 'contrast')).toBe(true)

    const a11y = await page(['check', a11yFile, '-w', '800', '--only', 'a11y,head', '--no-shots', '--json'])
    const a11yReport = JSON.parse(a11y.out) as Report

    expect(a11y.code).toBe(1)
    expect(a11yReport.findings.some(f => f.kind === 'a11y' && f.message.includes('no alt'))).toBe(true)
    expect(a11yReport.findings.some(f => f.kind === 'a11y' && f.message.includes('no <label>'))).toBe(true)
    expect(a11yReport.findings.some(f => f.kind === 'a11y' && f.message.includes('skips heading'))).toBe(true)
    expect(a11yReport.findings.some(f => f.kind === 'head' && f.message.includes('<title>'))).toBe(true)
    expect(a11yReport.findings.some(f => f.kind === 'head' && f.message.includes('pinch-to-zoom'))).toBe(true)

    const modal = await page(['check', interactiveFile, '-w', '400', '--fill', '#name=Alice', '--click', '#open', '--wait-for', '#open', '--delay', '10', '--only', 'overflow', '--no-shots', '--json'])
    const modalReport = JSON.parse(modal.out) as Report

    expect(modal.code).toBe(1)
    expect(modalReport.findings.some(f => f.kind === 'overflow' && f.selector === 'div#panel')).toBe(true)
  }, 60_000)
})

function solidPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n

    for (let k = 0; k < 8; k++)
      c = (c & 1) !== 0 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1

    return c >>> 0
  })
  const crc32 = (buf: Buffer): number => {
    let c = 0xFFFFFFFF

    for (const byte of buf)
      c = crcTable[(c ^ byte) & 0xFF]! ^ (c >>> 8)

    return (c ^ 0xFFFFFFFF) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8)

    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 4, 'ascii')
    const tail = Buffer.alloc(4)

    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)

    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)

  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // grayscale
  const raw = Buffer.alloc(height * (1 + width))

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('page check new DOM checks and workflow options', () => {
  test('a11y catches nameless buttons/links, duplicate ids and broken #anchor links', async () => {
    const { code, out } = await page(['check', 'a11y-extra.html', '-w', '800', '--only', 'a11y', '--no-shots', '--json'])
    const report = JSON.parse(out) as Report
    const found = report.findings.map(({ selector, message }) => `${selector}: ${message}`)

    expect(code).toBe(1)
    expect(found).toEqual([
      'button.empty-btn: button has no accessible name (add text, aria-label, or title)',
      'a.empty-link: link has no accessible name (add text, aria-label, or title)',
      'div.empty-role-btn: button has no accessible name (add text, aria-label, or title)',
      'div.empty-role-link: link has no accessible name (add text, aria-label, or title)',
      'div#dup: duplicate id "dup" appears 3 times',
      'a.broken-anchor: broken anchor link "#missing-section" (no matching id or name in document)',
    ])
  }, 60_000)

  test('image catches broken inline svg <use>, empty <svg>, and oversized raster images', async () => {
    const svgRun = await page(['check', 'svg-broken.html', '-w', '800', '--only', 'image', '--no-shots', '--json'])
    const svgReport = JSON.parse(svgRun.out) as Report

    expect(svgRun.code).toBe(1)
    expect(svgReport.findings.map(({ selector, message }) => `${selector}: ${message}`)).toEqual([
      'svg.broken-use: broken <use href="#missing-icon">: target id not found',
      'svg.broken-xlink: broken <use href="#missing-xlink">: target id not found',
      'svg.empty-svg: empty <svg> has no drawable elements',
      'svg.defs-only: empty <svg> has no drawable elements',
    ])

    const dir = temp('page-oversized-')
    const pngPath = `${dir}/huge.png`
    const htmlPath = `${dir}/oversized.html`

    await Bun.write(pngPath, solidPng(1200, 1200))
    await Bun.write(htmlPath, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Oversized</title><style>body{font-family:monospace;margin:16px}</style><img class="tiny" src="huge.png" alt="Tiny" style="width:100px;height:100px"><img class="large" src="huge.png" alt="Large" style="width:500px;height:500px"><img class="vector" src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='1200' height='1200'><rect width='1200' height='1200'/></svg>" alt="Svg" style="width:50px;height:50px">`)

    const imgRun = await page(['check', htmlPath, '-w', '800', '--only', 'image', '--no-shots', '--json'])
    const imgReport = JSON.parse(imgRun.out) as Report

    expect(imgRun.code).toBe(1)
    expect(imgReport.findings.map(({ selector, message }) => `${selector}: ${message}`)).toEqual([
      'img.tiny: oversized image: 1200×1200px drawn at 100×100px',
    ])
  }, 60_000)

  test('dark-mode backdrop uses dark canvas rather than assuming white', async () => {
    const { code, out } = await page(['check', 'dark-backdrop.html', '-w', '800', '--dark', '--only', 'padding', '--no-shots', '--json'])
    const report = JSON.parse(out) as Report

    expect(code).toBe(1)
    expect(report.findings.map(({ selector }) => selector)).toEqual(['span.white-chip'])
  }, 60_000)

  test('--ignore excludes matching elements and descendants from DOM, font and contrast checks', async () => {
    const dir = temp('page-ignore-')
    const file = `${dir}/ignore.html`

    await Bun.write(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Ignore</title><style>body{font-family:monospace;margin:16px;background:#fff;color:#111}.third-party{font-family:"No Such Font Zz",monospace}.third-party .faint{color:#999}.third-party .wide{width:700px}.third-party button{width:16px;height:16px}</style><div class="third-party"><p class="faint">Faint widget text</p><div class="wide">Wide widget</div><button></button></div><main><p>Clean app content</p></main>`)

    const withoutIgnore = await page(['check', file, '-w', '400', '--no-shots', '--json'])
    const withoutReport = JSON.parse(withoutIgnore.out) as Report

    expect(withoutIgnore.code).toBe(1)
    expect(new Set(withoutReport.findings.map(f => f.kind))).toEqual(new Set(['overflow', 'tap-target', 'a11y', 'font', 'contrast']))

    const withIgnore = await page(['check', file, '-w', '400', '--ignore', '.third-party', '--no-shots', '--json'])
    const withReport = JSON.parse(withIgnore.out) as Report

    expect(withIgnore.code).toBe(0)
    expect(withReport.findings).toEqual([])

    const invalid = await page(['check', file, '-w', '400', '--ignore', '[[[', '--no-shots'])

    expect(invalid.code).toBe(2)
  }, 60_000)

  test('--block aborts matching requests without reporting them as request failures', async () => {
    const hits: string[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const { pathname } = new URL(request.url)

        hits.push(pathname)

        if (pathname === '/analytics/beacon.js')
          return new Response('broken', { status: 500 })

        return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Block</title><style>body{font-family:monospace;margin:16px}</style><p>Page</p><script src="/analytics/beacon.js"></script>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })

    try {
      const unblocked = await page(['check', server.url.href, '-w', '800', '--no-shots', '--json'])
      const unblockedReport = JSON.parse(unblocked.out) as Report

      expect(unblocked.code).toBe(1)
      expect(unblockedReport.findings.some(f => f.kind === 'request' && f.message.includes('/analytics/beacon.js'))).toBe(true)

      hits.length = 0
      const blocked = await page(['check', server.url.href, '-w', '800', '--block', '*analytics*', '--no-shots', '--json'])
      const blockedReport = JSON.parse(blocked.out) as Report

      expect(blocked.code).toBe(0)
      expect(blockedReport.findings).toEqual([])
      expect(hits).toEqual(['/'])
    }
    finally {
      await server.stop(true)
    }
  }, 60_000)

  test('--scroll scrolls down to trigger lazy images and scroll-reveal sections then returns to top', async () => {
    const requested: string[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const { pathname } = new URL(request.url)

        requested.push(pathname)

        if (pathname === '/lazy-missing.png')
          return new Response('nope', { status: 404 })

        return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Scroll</title><style>body{font-family:monospace;margin:16px}.spacer{height:10000px}#reveal{display:none}#reveal.shown{display:block;width:900px}</style><p>Top</p><div class="spacer"></div><img class="lazy" loading="lazy" src="/lazy-missing.png" alt="Lazy" width="100" height="100"><div id="sentinel" style="height:20px"></div><div id="reveal">Revealed</div><script>new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) document.getElementById("reveal").classList.add("shown") }).observe(document.getElementById("sentinel"))</script>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })

    try {
      const withoutScroll = await page(['check', server.url.href, '-w', '800x600', '--only', 'request,image,overflow', '--no-shots', '--json'])

      expect((JSON.parse(withoutScroll.out) as Report).findings).toEqual([])
      expect(withoutScroll.code).toBe(0)
      expect(requested).not.toContain('/lazy-missing.png')

      requested.length = 0
      const withScroll = await page(['check', server.url.href, '-w', '800x600', '--scroll', '--only', 'request,image,overflow', '--no-shots', '--json'])
      const report = JSON.parse(withScroll.out) as Report

      expect(withScroll.code).toBe(1)
      expect(requested).toContain('/lazy-missing.png')
      expect(report.findings.some(f => f.kind === 'image' && f.selector === 'img.lazy')).toBe(true)
      expect(report.findings.some(f => f.kind === 'overflow' && f.selector === 'div#reveal')).toBe(true)
    }
    finally {
      await server.stop(true)
    }
  }, 60_000)

  test('interactions execute in exact CLI order (--click then --fill then --click)', async () => {
    const dir = temp('page-order-')
    const file = `${dir}/order.html`

    await Bun.write(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Order</title><style>body{font-family:monospace;margin:16px}#form,#result{display:none}#form.open{display:block}#result.shown{display:block;width:700px}</style><button id="open" onclick="document.getElementById('form').classList.add('open')">Open</button><div id="form"><input id="name" aria-label="Name"><button id="save" onclick="if(document.getElementById('name').value==='hi')document.getElementById('result').classList.add('shown')">Save</button></div><div id="result">Saved</div>`)

    const run = await page(['check', file, '-w', '400', '--click', '#open', '--fill', '#name=hi', '--click', '#save', '--only', 'overflow', '--no-shots', '--json'])
    const report = JSON.parse(run.out) as Report

    expect(run.code).toBe(1)
    expect(report.findings.some(f => f.kind === 'overflow' && f.selector === 'div#result')).toBe(true)
  }, 60_000)

  test.skipIf(Bun.which('openssl') === null)('-k / --insecure allows self-signed HTTPS certificates', async () => {
    const dir = temp('page-tls-')
    const keyPath = `${dir}/key.pem`
    const certPath = `${dir}/cert.pem`
    const certProc = Bun.spawnSync([Bun.which('openssl') ?? 'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1'])

    expect(certProc.exitCode).toBe(0)

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: {
        key: Bun.file(keyPath),
        cert: Bun.file(certPath),
      },
      fetch() {
        return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>TLS</title><style>body{font-family:monospace;margin:16px}</style><p>Secure dev</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })

    try {
      const strict = await page(['check', server.url.href, '-w', '800', '--no-shots', '--json'])

      expect(strict.code).toBe(2)

      const insecure = await page(['check', server.url.href, '-w', '800', '-k', '--no-shots', '--json'])

      expect(insecure.code).toBe(0)
    }
    finally {
      await server.stop(true)
    }
  }, 60_000)
})
