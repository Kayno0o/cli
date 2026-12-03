import type { Page, Response } from 'playwright-core'
import type { InPagePerf, InPageResource } from './types'
import process from 'node:process'
import { role } from '@kaynooo/cli-kit'

const TOP_LARGEST = 5
const URL_CAP = 120
const CSS_EXT = /\.css(?:[?#]|$)/i
const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i
const JS_EXT = /\.m?js(?:[?#]|$)/i

export interface NetworkAsset {
  url: string
  type: string
  bytes: number
}

export interface PerfAsset {
  url: string
  type: string
  bytes: number
}

export interface PerfBlocking {
  url: string
  type: 'script' | 'stylesheet'
  bytes: number
}

export interface PerfTypeSummary {
  count: number
  bytes: number
}

export interface PerfEntry {
  target: string
  width: number
  ttfb: number | null
  domContentLoaded: number | null
  load: number | null
  lcp: number | null
  lcpElement?: string
  cls: number
  requests: number
  totalBytes: number
  totalKb: number
  byType: Record<string, PerfTypeSummary>
  largest: PerfAsset[]
  renderBlocking: PerfBlocking[]
}

export interface NetworkTracker {
  collect: () => Promise<NetworkAsset[]>
}

function normalizeType(raw: string, url: string): string {
  const lower = raw.toLowerCase()

  if (lower === 'document' || lower === 'navigation')
    return 'document'

  if (lower === 'script')
    return 'script'

  if (lower === 'stylesheet' || lower === 'css')
    return 'stylesheet'

  if (lower === 'image' || lower === 'img')
    return 'image'

  if (lower === 'font')
    return 'font'

  if (lower === 'fetch' || lower === 'xhr' || lower === 'xmlhttprequest')
    return 'fetch'

  if (lower === 'media' || lower === 'audio' || lower === 'video')
    return 'media'

  if (lower === 'link') {
    if (CSS_EXT.test(url))
      return 'stylesheet'

    if (FONT_EXT.test(url))
      return 'font'
  }

  return 'other'
}

async function waitFinished(response: Response): Promise<void> {
  try {
    await response.finished()
  }
  catch {}
}

async function responseBytes(response: Response): Promise<number> {
  // Race against a short timeout so long-lived streams (SSE, polling) never block collection.
  await Promise.race([
    waitFinished(response),
    new Promise<void>(resolve => setTimeout(resolve, 500)),
  ])

  try {
    const sizes = await response.request().sizes()
    const wire = Math.max(0, sizes.responseBodySize) + Math.max(0, sizes.responseHeadersSize)

    if (wire > 0)
      return wire
  }
  catch {}

  const contentLength = Number(response.headers()['content-length'])

  if (Number.isFinite(contentLength) && contentLength > 0)
    return Math.round(contentLength)

  const status = response.status()

  if (status >= 200 && status < 300 && status !== 204) {
    try {
      return (await response.body()).byteLength
    }
    catch {}
  }

  return 0
}

/** Records every network response on `page` so transfer sizes can be collected after load. */
export function trackNetwork(page: Page): NetworkTracker {
  const responses: Response[] = []

  page.on('response', (response) => {
    responses.push(response)
  })

  return {
    collect: async () => Promise.all(responses.map(async response => ({
      url: response.url(),
      type: response.request().resourceType(),
      bytes: await responseBytes(response),
    }))),
  }
}

function resourceBytes(entry: InPageResource): number {
  return entry.transferSize || entry.encodedBodySize || entry.decodedBodySize
}

function blockingKind(rawType: string, url: string): 'script' | 'stylesheet' {
  return rawType === 'script' || JS_EXT.test(url) ? 'script' : 'stylesheet'
}

/** Merges in-page timing/resource entries and Playwright network sizes into a single performance report. */
export function buildPerfEntry(target: string, width: number, pageUrl: string, inPagePerf: InPagePerf, networkAssets: readonly NetworkAsset[]): PerfEntry {
  const unusedByUrl = new Map<string, InPageResource[]>()

  for (const resource of inPagePerf.resources) {
    const list = unusedByUrl.get(resource.url) ?? []

    list.push(resource)
    unusedByUrl.set(resource.url, list)
  }

  const assets: PerfAsset[] = []
  const docBytes = inPagePerf.docTransferSize || inPagePerf.docEncodedSize || inPagePerf.docDecodedSize

  for (const net of networkAssets) {
    const type = normalizeType(net.type, net.url)
    const matched = unusedByUrl.get(net.url)?.shift()
    let { bytes } = net

    if (bytes === 0) {
      if (type === 'document')
        bytes = docBytes
      else if (matched !== undefined)
        bytes = resourceBytes(matched)
    }

    assets.push({ url: net.url, type, bytes })
  }

  if (!assets.some(asset => asset.type === 'document'))
    assets.unshift({ url: pageUrl, type: 'document', bytes: docBytes })

  for (const list of unusedByUrl.values()) {
    for (const resource of list) {
      if (resource.url.startsWith('data:'))
        continue

      assets.push({
        url: resource.url,
        type: normalizeType(resource.initiatorType, resource.url),
        bytes: resourceBytes(resource),
      })
    }
  }

  const totalBytes = assets.reduce((sum, asset) => sum + asset.bytes, 0)
  const totalKb = Math.round(totalBytes / 102.4) / 10
  const typeTotals = new Map<string, PerfTypeSummary>()
  const bytesByUrl = new Map<string, number>()

  for (const asset of assets) {
    const summary = typeTotals.get(asset.type) ?? { count: 0, bytes: 0 }

    summary.count += 1
    summary.bytes += asset.bytes
    typeTotals.set(asset.type, summary)

    if ((bytesByUrl.get(asset.url) ?? 0) < asset.bytes)
      bytesByUrl.set(asset.url, asset.bytes)
  }

  const byType: Record<string, PerfTypeSummary> = {}

  for (const [type, summary] of [...typeTotals.entries()].toSorted((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0])))
    byType[type] = summary

  const largest = [...assets]
    .toSorted((a, b) => b.bytes - a.bytes || a.url.localeCompare(b.url))
    .slice(0, TOP_LARGEST)

  const blockingMap = new Map<string, PerfBlocking>()

  for (const resource of inPagePerf.resources) {
    if (!resource.renderBlocking)
      continue

    blockingMap.set(resource.url, {
      url: resource.url,
      type: blockingKind(normalizeType(resource.initiatorType, resource.url), resource.url),
      bytes: bytesByUrl.get(resource.url) ?? resourceBytes(resource),
    })
  }

  for (const item of inPagePerf.domBlocking) {
    if (blockingMap.has(item.url))
      continue

    blockingMap.set(item.url, {
      url: item.url,
      type: item.type,
      bytes: bytesByUrl.get(item.url) ?? 0,
    })
  }

  const renderBlocking = [...blockingMap.values()].toSorted((a, b) => b.bytes - a.bytes || a.url.localeCompare(b.url))

  return {
    target,
    width,
    ttfb: inPagePerf.ttfb,
    domContentLoaded: inPagePerf.domContentLoaded,
    load: inPagePerf.load,
    lcp: inPagePerf.lcp,
    ...(inPagePerf.lcpElement === null ? {} : { lcpElement: inPagePerf.lcpElement }),
    cls: inPagePerf.cls,
    requests: assets.length,
    totalBytes,
    totalKb,
    byType,
    largest,
    renderBlocking,
  }
}

function formatMs(value: number | null): string {
  return value === null ? '-' : `${value}ms`
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function shortUrl(url: string): string {
  return url.length > URL_CAP ? `${url.slice(0, URL_CAP - 3)}...` : url
}

/** Compact human-readable performance summary lines for one or more viewport measurements. */
export function perfLines(entries: readonly PerfEntry[], stream: { isTTY?: boolean } = process.stdout): string[] {
  const label = role('label', stream)
  const accent = role('accent', stream)
  const warn = role('warn', stream)
  const lines: string[] = []

  for (const entry of entries) {
    lines.push(`${entry.target} ${label(`${entry.width}px`)} ${accent('perf')}`)

    const lcpText = entry.lcp === null ? '-' : `${entry.lcp}ms${entry.lcpElement === undefined ? '' : ` (${entry.lcpElement})`}`

    lines.push(`  timing: TTFB ${formatMs(entry.ttfb)} · DCL ${formatMs(entry.domContentLoaded)} · Load ${formatMs(entry.load)} · LCP ${lcpText} · CLS ${entry.cls.toFixed(3)}`)

    const breakdown = Object.entries(entry.byType)
      .map(([type, summary]) => `${type} ${formatKb(summary.bytes)}`)
      .join(', ')
    const reqLabel = entry.requests === 1 ? 'request' : 'requests'

    lines.push(`  weight: ${formatKb(entry.totalBytes)} across ${entry.requests} ${reqLabel}${breakdown === '' ? '' : ` (${breakdown})`}`)

    if (entry.largest.length > 0) {
      lines.push('  largest:')

      for (const asset of entry.largest)
        lines.push(`    ${formatKb(asset.bytes).padStart(9)}  ${asset.type.padEnd(10)}  ${shortUrl(asset.url)}`)
    }

    if (entry.renderBlocking.length === 0) {
      lines.push('  render-blocking: none')
    }
    else {
      lines.push(`  ${warn(`render-blocking (${entry.renderBlocking.length}):`)}`)

      for (const item of entry.renderBlocking) {
        const size = item.bytes > 0 ? ` ${label(`(${formatKb(item.bytes)})`)}` : ''

        lines.push(`    ${item.type.padEnd(10)}  ${shortUrl(item.url)}${size}`)
      }
    }
  }

  return lines
}
