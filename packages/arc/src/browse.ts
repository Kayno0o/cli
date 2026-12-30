import type { ExitRow, TreeNode } from '@kaynooo/cli-kit'
import type { Entry, Format } from './entries'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { badUsage, fail, formatSize, jsonOption, paint, parse, printJson, tree, wholeNumber } from '@kaynooo/cli-kit'
import { progressLine } from '@kaynooo/cli-kit/progress'
import { assertSafeEntries, cleanPath, formatOf, readEntries, tarFlags, under, zipPattern } from './entries'
import { byteProgress, probe } from './proc'
import { streamTar } from './tar-stream'

const MAX_GREP_BYTES = 16 * 1024 * 1024
const MAX_NATIVE_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_NATIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
const ZIP_EOCD_SIG = 0x06054B50
const ZIP_CD_SIG = 0x02014B50
const ZIP64_LOCATOR_SIG = 0x07064B50
const ZIP64_EOCD_SIG = 0x06064B50
const UINT16_MAX = 0xFFFF
const UINT32_MAX = 0xFFFFFFFF

function isNativeArchive(archive: string): boolean {
  const lower = archive.toLowerCase()

  return lower.endsWith('.zip') || lower.endsWith('.tar') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz')
}

// Sums uncompressed entry sizes from a ZIP central directory without decompressing, returning undefined for invalid or truncated ZIPs.
export function zipUncompressedBytes(bytes: Uint8Array): number | undefined {
  const len = bytes.byteLength

  if (len < 22)
    return undefined

  const view = new DataView(bytes.buffer, bytes.byteOffset, len)
  const minPos = Math.max(0, len - 22 - UINT16_MAX)
  let eocdPos = -1

  for (let pos = len - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG && pos + 22 + view.getUint16(pos + 20, true) === len) {
      eocdPos = pos

      break
    }
  }

  if (eocdPos === -1)
    return undefined

  let entryCount = view.getUint16(eocdPos + 10, true)
  let cdSize = view.getUint32(eocdPos + 12, true)
  let cdOffset = view.getUint32(eocdPos + 16, true)

  if (entryCount === UINT16_MAX || cdSize === UINT32_MAX || cdOffset === UINT32_MAX) {
    const locatorPos = eocdPos - 20

    if (locatorPos < 0 || view.getUint32(locatorPos, true) !== ZIP64_LOCATOR_SIG)
      return undefined

    const zip64Pos = Number(view.getBigUint64(locatorPos + 8, true))

    if (!Number.isSafeInteger(zip64Pos) || zip64Pos < 0 || zip64Pos + 56 > locatorPos || view.getUint32(zip64Pos, true) !== ZIP64_EOCD_SIG)
      return undefined

    entryCount = Number(view.getBigUint64(zip64Pos + 32, true))
    cdSize = Number(view.getBigUint64(zip64Pos + 40, true))
    cdOffset = Number(view.getBigUint64(zip64Pos + 48, true))
  }

  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize) || cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdPos)
    return undefined

  let total = 0
  let pos = cdOffset
  const cdEnd = cdOffset + cdSize

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== ZIP_CD_SIG)
      return undefined

    const compressed = view.getUint32(pos + 20, true)
    let uncompressed = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const extraStart = pos + 46 + nameLen
    const nextPos = extraStart + extraLen + commentLen

    if (nextPos > cdEnd)
      return undefined

    if (uncompressed === UINT32_MAX) {
      let extraPos = extraStart
      const extraEnd = extraStart + extraLen
      let resolved: number | undefined

      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true)
        const fieldSize = view.getUint16(extraPos + 2, true)

        if (extraPos + 4 + fieldSize > extraEnd)
          return undefined

        if (headerId === 0x0001 && fieldSize >= 8) {
          resolved = Number(view.getBigUint64(extraPos + 4, true))

          break
        }

        extraPos += 4 + fieldSize
      }

      if (resolved === undefined || !Number.isSafeInteger(resolved))
        return undefined

      uncompressed = resolved
    }

    // Reject entries whose local-file size or total overflows safe bounds.
    if (compressed < 0 || uncompressed < 0)
      return undefined

    total += uncompressed

    if (!Number.isSafeInteger(total))
      return Number.MAX_SAFE_INTEGER

    pos = nextPos
  }

  return total
}

// Decompresses a gzip stream up to `maxBytes`, aborting early if uncompressed output exceeds the cap.
export async function gunzipBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | undefined> {
  const reader = stream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>).getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()

      if (done)
        break

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel()

        return undefined
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 1)
    return chunks[0]!

  const out = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }

  return out
}

// Loads a small archive into memory with Bun.Archive only when both compressed and uncompressed sizes fit within safe limits.
export async function readNativeArchive(archive: string, maxUncompressedBytes = MAX_NATIVE_UNCOMPRESSED_BYTES): Promise<Map<string, File> | undefined> {
  if (!isNativeArchive(archive) || !existsSync(archive))
    return undefined

  const stat = statSync(archive)

  if (!stat.isFile() || stat.size > MAX_NATIVE_ARCHIVE_BYTES)
    return undefined

  const lower = archive.toLowerCase()

  try {
    if (lower.endsWith('.zip')) {
      const bytes = await Bun.file(archive).bytes()
      const total = zipUncompressedBytes(bytes)

      return total === undefined || total > maxUncompressedBytes ? undefined : await new Bun.Archive(bytes).files()
    }

    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      const tarBytes = await gunzipBounded(Bun.file(archive).stream(), maxUncompressedBytes)

      return tarBytes === undefined ? undefined : await new Bun.Archive(tarBytes).files()
    }

    return stat.size > maxUncompressedBytes ? undefined : await new Bun.Archive(Bun.file(archive)).files()
  }
  catch {
    return undefined
  }
}

async function readEntriesWithProgress(archive: string): Promise<Entry[]> {
  const progress = progressLine()
  const name = basename(archive)
  const size = formatOf(archive) === 'tar' && existsSync(archive) && statSync(archive).isFile() ? statSync(archive).size : undefined
  const started = performance.now()

  try {
    progress.update({ step: `reading ${name}`, ...byteProgress(0, size) })

    return await readEntries(archive, size === undefined
      ? undefined
      : bytes => progress.update({ step: `reading ${name}`, ...byteProgress(bytes, size, performance.now() - started) }))
  }
  finally {
    progress.stop()
  }
}

function catArgv(archive: string, entry: Entry): string[] {
  const format: Format | undefined = formatOf(archive)

  if (format === 'zip')
    return ['unzip', '-p', archive, zipPattern(entry.raw)]

  if (format === '7z')
    return ['7z', 'x', '-so', archive, '--', entry.raw]

  if (format === 'rar')
    return ['unrar', 'p', '-inul', archive, '--', entry.raw]

  return ['tar', '-xOf', archive, ...tarFlags(archive), '--', entry.raw]
}

function label(entry: Entry, shown: string): string {
  if (entry.kind === 'dir')
    return `${shown}/`

  return entry.target === undefined ? shown : `${shown} -> ${entry.target}`
}

const LS_USAGE = `arc ls [-r] [--json] <archive> [path]: lists what an archive holds, the way ls -l would, without extracting it

Reads .tar, .tar.gz, .tgz, .tar.bz2, .tar.xz, .tar.zst, .zip, .7z and .rar. Without a path it lists the top level; with a folder in the archive, what is directly in it; -r lists every level below. Folders that only their files' paths imply are listed too.`

const LS_EXITS: ExitRow[] = [[0, 'it listed them'], [1, 'the archive or the path in it cannot be read'], [2, 'a usage error']]

export async function ls(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, LS_USAGE, { recursive: { type: 'boolean', short: 'r', description: 'every level below the path' }, json: jsonOption('[{path, kind, size, mode, modified, target?}]') }, {
    exits: LS_EXITS,
    positionals: ['<archive>', '[path]'],
    replaces: 'tar -tvf and unzip -l, whose listings are the whole archive in their own format',
    examples: ['arc ls backup.tar.zst', ['arc ls -r backup.tar.zst src', 'everything under src'], ['arc ls site.zip --json', 'for a script']],
  })
  const [archive, prefix = ''] = positionals as [string, string | undefined]
  const entries = await readEntriesWithProgress(archive)
  const shown = under(entries, prefix, values.recursive === true)

  if (shown === undefined)
    return fail(`no '${cleanPath(prefix)}' in '${archive}'`, 1)

  if (values.json === true) {
    printJson(shown.map(({ raw: _raw, ...entry }) => entry))

    return 0
  }

  const { dim } = paint(process.stdout)
  const base = cleanPath(prefix)
  const width = Math.max(0, ...shown.map(entry => formatSize(entry.size).length))

  for (const entry of shown) {
    const name = values.recursive === true || base === '' ? entry.path : entry.path.slice(base.length + 1)

    console.log(`${dim(entry.mode.padEnd(10))} ${formatSize(entry.size).padStart(width)} ${dim(entry.modified.padEnd(16))} ${label(entry, entry.kind !== 'dir' && base !== '' && entry.path === base ? entry.path : name)}`)
  }

  return 0
}

const TREE_USAGE = `arc tree [-L <depth>] [--json] <archive> [path]: the files of an archive as a tree, without extracting it

Without a path it draws the whole archive; with a folder in the archive, what is under it. -L limits how many levels are drawn.`

const TREE_EXITS: ExitRow[] = [[0, 'it drew the tree'], [1, 'the archive or the path in it cannot be read'], [2, 'a usage error']]

interface JsonTreeNode {
  name: string
  path: string
  kind: Entry['kind']
  size: number
  target?: string
  children?: JsonTreeNode[]
}

function directChildren(entries: Entry[], base: string): Entry[] {
  return entries.filter(entry => (base === '' ? !entry.path.includes('/') : entry.path.startsWith(`${base}/`) && !entry.path.slice(base.length + 1).includes('/')))
}

function nodesOf(entries: Entry[], base: string, depth: number): TreeNode[] {
  return directChildren(entries, base).map((entry) => {
    const name = base === '' ? entry.path : entry.path.slice(base.length + 1)
    const children = entry.kind === 'dir' && depth > 1 ? nodesOf(entries, entry.path, depth - 1) : []

    return children.length === 0 ? { label: label(entry, name) } : { label: name, children }
  })
}

function jsonNodesOf(entries: Entry[], base: string, depth: number): JsonTreeNode[] {
  return directChildren(entries, base).map((entry) => {
    const name = base === '' ? entry.path : entry.path.slice(base.length + 1)
    const children = entry.kind === 'dir' && depth > 1 ? jsonNodesOf(entries, entry.path, depth - 1) : undefined

    return {
      name,
      path: entry.path,
      kind: entry.kind,
      size: entry.size,
      ...entry.target === undefined ? {} : { target: entry.target },
      ...children === undefined ? {} : { children },
    }
  })
}

export async function treeCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, TREE_USAGE, {
    level: { type: 'string', short: 'L', description: 'how many levels to draw (default all)' },
    json: jsonOption('[{name, path, kind, size, target?, children?}]'),
  }, {
    exits: TREE_EXITS,
    positionals: ['<archive>', '[path]'],
    replaces: 'listing an archive with tar -tf and reading the paths by eye',
    examples: ['arc tree backup.tar.zst', ['arc tree -L 2 site.zip', 'two levels deep'], ['arc tree backup.tar.zst --json', 'as nested JSON']],
  })
  const [archive, prefix = ''] = positionals as [string, string | undefined]
  const entries = await readEntriesWithProgress(archive)
  const base = cleanPath(prefix)

  if (under(entries, base, true) === undefined)
    return fail(`no '${base}' in '${archive}'`, 1)

  const depth = wholeNumber(values.level, 'level', Number.MAX_SAFE_INTEGER)

  if (values.json === true) {
    printJson(jsonNodesOf(entries, base, depth))

    return 0
  }

  console.log(tree(nodesOf(entries, base, depth)))

  return 0
}

const CAT_USAGE = `arc cat <archive> <file>: prints a file of an archive on stdout, without extracting it

The file is named as arc ls shows it. Its bytes go to stdout as they are, so it can be piped or redirected.`

const CAT_EXITS: ExitRow[] = [[0, 'it printed the file'], [1, 'the archive cannot be read, the file is not in it or is a folder'], [2, 'a usage error']]

export async function cat(args: string[]): Promise<number> {
  const { positionals } = parse(args, CAT_USAGE, {}, {
    exits: CAT_EXITS,
    positionals: ['<archive>', '<file>'],
    replaces: 'tar -xOf and unzip -p, which each want the archive\'s own spelling of the path',
    examples: ['arc cat backup.tar.zst project/package.json', ['arc cat site.zip index.html | head', 'the start of a file']],
  })
  const [archive, file] = positionals
  const target = cleanPath(file)

  const files = await readNativeArchive(archive)

  if (files !== undefined) {
    const matched = [...files.entries()].find(([raw]) => !raw.endsWith('/') && cleanPath(raw.replaceAll('\\', '/')) === target)

    if (matched !== undefined) {
      await Bun.write(Bun.stdout, await matched[1].bytes())

      return 0
    }

    const isDir = [...files.keys()].some((raw) => {
      const normalized = cleanPath(raw.replaceAll('\\', '/'))

      return normalized === target || normalized.startsWith(`${target}/`)
    })

    return isDir ? fail(`'${target}' is a folder, arc ls lists it`, 1) : fail(`no '${target}' in '${archive}'`, 1)
  }

  const entries = await readEntriesWithProgress(archive)
  const found = entries.find(entry => entry.path === target)

  if (found === undefined)
    return fail(`no '${target}' in '${archive}'`, 1)

  if (found.kind === 'dir')
    return fail(`'${found.path}' is a folder, arc ls lists it`, 1)

  return Bun.spawn(catArgv(archive, found), { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited
}

const GREP_USAGE = `arc grep [options] <pattern> <archive> [path]: searches text files inside an archive without extracting it

Skips binary files (containing NUL bytes) and files over 16 MiB. Searches a regex by default, or a literal string with -F.`

const GREP_EXITS: ExitRow[] = [[0, 'at least one line matched'], [1, 'no line matched or the archive could not be read'], [2, 'a usage error']]

const GREP_OPTIONS = {
  'ignore-case': { type: 'boolean', short: 'i', description: 'match without regard to case' },
  'fixed-strings': { type: 'boolean', short: 'F', description: 'match the pattern as literal text' },
  'files-with-matches': { type: 'boolean', short: 'l', description: 'print only the paths of matching files' },
  'json': jsonOption('[{path, line, text}] or [path] with -l'),
} as const

interface GrepHit {
  path: string
  line: number
  text: string
}

function searchText(path: string, text: string, matcher: (line: string) => boolean, filesOnly: boolean, hits: GrepHit[], matchedFiles: Set<string>): void {
  for (const [index, line] of text.split('\n').entries()) {
    if (!matcher(line))
      continue

    matchedFiles.add(path)
    hits.push({ path, line: index + 1, text: line })

    if (filesOnly)
      break
  }
}

function tempExtractArgv(format: Exclude<Format, 'tar'>, archive: string, dir: string): string[] {
  const resolved = resolve(archive)

  if (format === 'zip')
    return ['unzip', '-qq', '-o', resolved, '-d', dir]

  if (format === '7z')
    return ['7z', 'x', '-y', '-bd', `-o${dir}`, resolved]

  return ['unrar', 'x', '-y', '-inul', resolved, `${dir}/`]
}

async function grepTarArchive(archive: string, base: string, matcher: (line: string) => boolean, filesOnly: boolean, hits: GrepHit[], matchedFiles: Set<string>): Promise<void> {
  const decoder = new TextDecoder()
  const size = statSync(archive).size
  const step = `searching ${basename(archive)}`
  const started = performance.now()
  const progress = progressLine()
  let prefixFound = base === ''

  try {
    progress.update({ step, ...byteProgress(0, size) })

    await streamTar(archive, async (entry, body) => {
      if (entry.path === '' || entry.path === '.')
        return

      if (base !== '') {
        if (entry.path === base || entry.path.startsWith(`${base}/`))
          prefixFound = true
        else
          return
      }

      // Only regular files with data (not dirs, symlinks, hardlinks or sparse files) within the byte limit.
      if ((entry.type !== '0' && entry.type !== '7') || entry.isSparse || entry.size > MAX_GREP_BYTES)
        return

      const bytes = await body.readTextBytes(8192)

      if (bytes === undefined)
        return

      searchText(entry.path, decoder.decode(bytes), matcher, filesOnly, hits, matchedFiles)
    }, {
      onBytes: bytes => progress.update({ step, ...byteProgress(bytes, size, performance.now() - started) }),
    })
  }
  finally {
    progress.stop()
  }

  if (!prefixFound)
    fail(`no '${base}' in '${archive}'`, 1)
}

async function grepNativeArchive(archive: string, prefix: string, checkSafety: boolean, matcher: (line: string) => boolean, filesOnly: boolean, hits: GrepHit[], matchedFiles: Set<string>): Promise<boolean> {
  const files = await readNativeArchive(archive)

  if (files === undefined)
    return false

  if (checkSafety)
    assertSafeEntries([...files.keys()].map(raw => ({ raw, kind: raw.endsWith('/') ? 'dir' as const : 'file' as const })))

  const base = cleanPath(prefix)
  const decoder = new TextDecoder()
  let prefixFound = base === ''

  for (const [raw, file] of files) {
    if (raw.endsWith('/'))
      continue

    const path = cleanPath(raw.replaceAll('\\', '/'))

    if (path === '' || path === '.')
      continue

    if (base !== '') {
      if (path === base || path.startsWith(`${base}/`))
        prefixFound = true
      else
        continue
    }

    if (file.size > MAX_GREP_BYTES)
      continue

    const bytes = await file.bytes()

    if (bytes.subarray(0, 8192).includes(0))
      continue

    searchText(path, decoder.decode(bytes), matcher, filesOnly, hits, matchedFiles)
  }

  if (!prefixFound)
    return fail(`no '${base}' in '${archive}'`, 1)

  return true
}

async function grepExtractedArchive(format: Exclude<Format, 'tar'>, archive: string, prefix: string, matcher: (line: string) => boolean, filesOnly: boolean, hits: GrepHit[], matchedFiles: Set<string>): Promise<void> {
  const entries = await readEntriesWithProgress(archive)
  const scoped = under(entries, prefix, true)

  if (scoped === undefined)
    return fail(`no '${cleanPath(prefix)}' in '${archive}'`, 1)

  const files = scoped.filter(entry => entry.kind === 'file' && entry.size <= MAX_GREP_BYTES)

  if (files.length === 0)
    return

  assertSafeEntries(entries)

  const tmpDir = mkdtempSync(join(tmpdir(), 'arc-grep-'))
  const decoder = new TextDecoder()
  const progress = progressLine()

  try {
    const step = `searching ${basename(archive)}`

    progress.update({ step })

    const extracted = await probe(tempExtractArgv(format, archive, tmpDir))

    if (extracted.code !== 0)
      return fail(`could not read '${archive}': is it damaged?`, 1)

    for (const [at, entry] of files.entries()) {
      progress.update({ step, done: at, total: files.length, unit: 'files' })

      const fullPath = join(tmpDir, entry.path)
      const stat = lstatSync(fullPath, { throwIfNoEntry: false })

      if (stat === undefined || !stat.isFile() || stat.size > MAX_GREP_BYTES)
        continue

      const bytes = readFileSync(fullPath)

      if (bytes.subarray(0, 8192).includes(0))
        continue

      searchText(entry.path, decoder.decode(bytes), matcher, filesOnly, hits, matchedFiles)
    }
  }
  finally {
    progress.stop()
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function grep(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, GREP_USAGE, GREP_OPTIONS, {
    exits: GREP_EXITS,
    positionals: ['<pattern>', '<archive>', '[path]'],
    replaces: 'extracting an archive into /tmp just to grep its files',
    examples: ['arc grep TODO backup.tar.zst', ['arc grep -i error logs.zip app/', 'case-insensitive under app/']],
  })
  const [pattern, archive, prefix = ''] = positionals as [string, string, string | undefined]
  const ignoreCase = values['ignore-case'] === true
  const fixed = values['fixed-strings'] === true
  const filesOnly = values['files-with-matches'] === true
  let matcher: (line: string) => boolean

  if (fixed) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern

    matcher = line => (ignoreCase ? line.toLowerCase() : line).includes(needle)
  }
  else {
    try {
      const regex = new RegExp(pattern, ignoreCase ? 'i' : '')

      matcher = line => regex.test(line)
    }
    catch (error) {
      return badUsage(`invalid regex '${pattern}': ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!existsSync(archive) || !statSync(archive).isFile())
    return fail(`'${archive}' is not a file`, 1)

  const format = formatOf(archive)

  if (format === undefined)
    return fail(`'${archive}' is not an archive arc can read: it lists .tar, .tar.gz, .tgz, .tar.bz2, .tar.xz, .tar.zst, .zip, .7z and .rar`, 1)

  const hits: GrepHit[] = []
  const matchedSet = new Set<string>()

  if (isNativeArchive(archive) && await grepNativeArchive(archive, prefix, format === 'zip', matcher, filesOnly, hits, matchedSet)) {
    // Handled in memory via Bun.Archive.
  }
  else if (format === 'tar') {
    await grepTarArchive(archive, cleanPath(prefix), matcher, filesOnly, hits, matchedSet)
  }
  else {
    await grepExtractedArchive(format, archive, prefix, matcher, filesOnly, hits, matchedSet)
  }

  hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  const matchedFiles = [...matchedSet].toSorted((a, b) => a.localeCompare(b))

  if (values.json === true) {
    printJson(filesOnly ? matchedFiles : hits)

    return (filesOnly ? matchedFiles.length : hits.length) > 0 ? 0 : 1
  }

  if (hits.length === 0)
    return 1

  if (filesOnly) {
    for (const file of matchedFiles)
      console.log(file)

    return 0
  }

  const { cyan, dim } = paint(process.stdout)

  for (const hit of hits)
    console.log(`${cyan(hit.path)}${dim(`:${hit.line}:`)} ${hit.text}`)

  return 0
}
