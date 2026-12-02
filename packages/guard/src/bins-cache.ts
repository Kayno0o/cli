import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { CLI_FOLDER, xdgFolder } from '@kaynooo/cli-kit'
import { BINS } from './bins'

const WHITESPACE = /\s+/g

interface CachedEntry {
  bin?: string
  description?: { synopsis?: string, summary?: string, replaces?: string }
}

function shorten(text: string, max: number): string {
  const clean = text.replace(WHITESPACE, ' ').trim()

  if (clean.length <= max)
    return clean

  const cut = clean.slice(0, max)
  const sep = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(', '), cut.lastIndexOf(' '))

  return `${(sep > max * 0.5 ? cut.slice(0, sep) : cut).trimEnd()}…`
}

function binNameOf(entry: CachedEntry): string {
  if (typeof entry.bin === 'string' && entry.bin !== '')
    return entry.bin

  const synopsis = entry.description?.synopsis

  return typeof synopsis === 'string' ? synopsis.trim().split(WHITESPACE)[0] ?? '' : ''
}

// Reads the cached KIT_HELP=json descriptions written by `cli list` when available, keyed by bin name.
export function cachedBriefs(home = homedir()): Record<string, string> {
  const cacheBase = xdgFolder(process.env.XDG_CACHE_HOME, join(home, '.cache'))
  const file = join(cacheBase, CLI_FOLDER, 'bins-cache.json')

  if (!existsSync(file))
    return {}

  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, CachedEntry>
    const result: Record<string, string> = {}

    for (const entry of Object.values(raw)) {
      const summary = entry.description?.summary

      if (typeof summary !== 'string' || summary === '')
        continue

      const replaces = typeof entry.description?.replaces === 'string' ? shorten(entry.description.replaces, 48) : undefined
      const bin = binNameOf(entry)

      if (bin !== '' && bin in BINS)
        result[bin] = `\`${bin}\`: ${shorten(summary, 110)}${replaces === undefined ? '' : ` (instead of ${replaces})`}`
    }

    return result
  }
  catch {
    return {}
  }
}
