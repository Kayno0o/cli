import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { defaultPdfPath, parseFormat, parseMargin } from '../src/pdf'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const FIXTURES = new URL('fixtures/', import.meta.url).pathname
const temp = tempDirs()

async function page(args: string[], cwd = FIXTURES): Promise<{ code: number, out: string, err: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

function pdfMediaBox(pdfBytes: Buffer): { width: number, height: number } | null {
  const text = pdfBytes.toString('latin1')
  const match = (/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/).exec(text)

  return match === null ? null : { width: Number(match[1]), height: Number(match[2]) }
}

function pdfPageCount(pdfBytes: Buffer): number {
  const text = pdfBytes.toString('latin1')

  return [...text.matchAll(/\/Type\s*\/Page\b/g)].length
}

describe('pdf option helpers', () => {
  test('parseFormat defaults to A4, matches case-insensitively and rejects unknown formats', () => {
    expect(parseFormat(undefined)).toBe('A4')
    expect(parseFormat('letter')).toBe('Letter')
    expect(parseFormat('a5')).toBe('A5')
    expect(parseFormat('Tabloid')).toBe('Tabloid')
    expect(() => parseFormat('B5')).toThrow('--format takes')
  })

  test('parseMargin handles 1 to 4 CSS lengths and rejects invalid values', () => {
    expect(parseMargin(undefined)).toBeUndefined()
    expect(parseMargin('12mm')).toEqual({ top: '12mm', right: '12mm', bottom: '12mm', left: '12mm' })
    expect(parseMargin('10mm 15mm')).toEqual({ top: '10mm', right: '15mm', bottom: '10mm', left: '15mm' })
    expect(parseMargin('1cm 2cm 3cm')).toEqual({ top: '1cm', right: '2cm', bottom: '3cm', left: '2cm' })
    expect(parseMargin('0 10px 0.5in 12MM')).toEqual({ top: '0px', right: '10px', bottom: '0.5in', left: '12mm' })
    expect(() => parseMargin('10em')).toThrow('--margin takes lengths')
    expect(() => parseMargin('1mm 2mm 3mm 4mm 5mm')).toThrow('--margin takes 1 to 4')
  })

  test('defaultPdfPath derives <name>.pdf from file paths, file:// URLs and HTTP URLs', () => {
    expect(defaultPdfPath('invoice.html', '/work')).toBe('/work/invoice.pdf')
    expect(defaultPdfPath('dir/report.htm#summary', '/work')).toBe('/work/report.pdf')
    expect(defaultPdfPath(`${pathToFileURL('/tmp/deck.html').href}#s2`, '/work')).toBe('/work/deck.pdf')
    expect(defaultPdfPath('http://localhost:5173/invoices/42', '/work')).toBe('/work/localhost-5173-invoices-42.pdf')
    expect(defaultPdfPath('https://example.com/', '/work')).toBe('/work/example.com.pdf')
  })
})

describe('page pdf', () => {
  test('renders a PDF starting with %PDF- to an explicit path and prints path + size', async () => {
    const outDir = temp('page-pdf-')
    const outFile = join(outDir, 'nested', 'clean.pdf')
    const run = await page(['pdf', 'clean.html', outFile])

    expect(run.code).toBe(0)
    expect(existsSync(outFile)).toBe(true)

    const bytes = readFileSync(outFile)

    expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(run.out.trim()).toMatch(new RegExp(`^${outFile.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(\\d+(?:\\.\\d)?[BKMG]\\)$`))

    const box = pdfMediaBox(bytes)

    expect(box).not.toBeNull()
    // Default A4 portrait: ~595.4 x 842.4 pt (8.27 x 11.7 in)
    expect(box!.height).toBeGreaterThan(box!.width)
    expect(box!.width).toBeGreaterThanOrEqual(595)
    expect(box!.width).toBeLessThanOrEqual(596)
    expect(box!.height).toBeGreaterThanOrEqual(841)
    expect(box!.height).toBeLessThanOrEqual(843)
  }, 60_000)

  test('defaults output path to <name>.pdf in cwd when [out.pdf] is omitted', async () => {
    const dir = temp('page-pdf-default-')
    const html = join(dir, 'invoice.html')

    await Bun.write(html, '<!doctype html><meta charset="utf-8"><title>Invoice</title><p>Hello PDF</p>')

    const run = await page(['pdf', 'invoice.html'], dir)
    const expected = join(dir, 'invoice.pdf')

    expect(run.code).toBe(0)
    expect(existsSync(expected)).toBe(true)
    expect(readFileSync(expected).subarray(0, 5).toString('ascii')).toBe('%PDF-')
  }, 60_000)

  test('supports --format, --landscape, --margin, --dark, --wait-for, --delay and --json', async () => {
    const dir = temp('page-pdf-opts-')
    const html = join(dir, 'async.html')
    const outFile = join(dir, 'letter-landscape.pdf')

    await Bun.write(html, `<!doctype html><meta charset="utf-8"><title>Async</title><style>body{background:#fff;color:#111}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style><div id="root"></div><script>setTimeout(() => { document.getElementById('root').innerHTML = '<h1 id="ready">Loaded</h1>' }, 30)</script>`)

    const run = await page([
      'pdf',
      html,
      outFile,
      '--format',
      'Letter',
      '--landscape',
      '--margin',
      '10mm 15mm',
      '--dark',
      '--wait-for',
      '#ready',
      '--delay',
      '20',
      '--json',
    ])

    expect(run.code).toBe(0)

    const payload = JSON.parse(run.out) as { target: string, path: string, bytes: number, format: string, landscape: boolean, media: string }
    const fileBytes = readFileSync(outFile)

    expect(payload).toEqual({
      target: html,
      path: outFile,
      bytes: fileBytes.byteLength,
      format: 'Letter',
      landscape: true,
      media: 'print',
    })
    expect(fileBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')

    const box = pdfMediaBox(fileBytes)

    expect(box).not.toBeNull()
    // Letter landscape: 792 x 612 pt
    expect(box!.width).toBeGreaterThan(box!.height)
    expect(Math.round(box!.width)).toBe(792)
    expect(Math.round(box!.height)).toBe(612)
  }, 60_000)

  test('emulates @media print by default and screen media when --screen is passed', async () => {
    const dir = temp('page-pdf-media-')
    const html = join(dir, 'media.html')
    const printOut = join(dir, 'print.pdf')
    const screenOut = join(dir, 'screen.pdf')

    await Bun.write(html, `<!doctype html>
<meta charset="utf-8">
<title>Media</title>
<style>
  .screen-tall { height: 2600px; background: #222; color: #fff; }
  .print-short { display: none; }
  @media print {
    .screen-tall { display: none; }
    .print-short { display: block; }
  }
</style>
<div class="screen-tall">Screen content spanning multiple pages</div>
<div class="print-short">Compact print summary</div>`)

    const printRun = await page(['pdf', html, printOut, '--margin', '12mm', '--json'])
    const screenRun = await page(['pdf', html, screenOut, '--screen', '--margin', '12mm', '--json'])

    expect(printRun.code).toBe(0)
    expect(screenRun.code).toBe(0)

    const printJson = JSON.parse(printRun.out) as { media: string }
    const screenJson = JSON.parse(screenRun.out) as { media: string }

    expect(printJson.media).toBe('print')
    expect(screenJson.media).toBe('screen')

    const printPages = pdfPageCount(readFileSync(printOut))
    const screenPages = pdfPageCount(readFileSync(screenOut))

    expect(printPages).toBe(1)
    expect(screenPages).toBeGreaterThan(1)
  }, 60_000)

  test('--help exits 0 and usage errors exit 2', async () => {
    const help = await page(['pdf', '--help'])

    expect(help.code).toBe(0)
    expect(help.out).toContain('page pdf <target> [out.pdf]')
    expect(help.out).toContain('Exits')

    expect((await page(['pdf', 'clean.html', '--no-such-flag'])).code).toBe(2)
    expect((await page(['pdf', 'clean.html', '--format', 'B5'])).code).toBe(2)
    expect((await page(['pdf', 'clean.html', '--margin', '10em'])).code).toBe(2)
    expect((await page(['pdf', 'does-not-exist.html'])).code).toBe(2)
  })
})
