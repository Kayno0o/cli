import type { ExitRow } from '@kaynooo/cli-kit'
import type { ProgressLine } from '@kaynooo/cli-kit/progress'
import type { SafeCheckEntry } from './entries'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { fail, jsonOption, parse, printJson } from '@kaynooo/cli-kit'
import { progressLine } from '@kaynooo/cli-kit/progress'
import { assertSafeEntries, formatOf, readEntries, tarDecompressFlags } from './entries'
import { byteProgress, feedFile, interactive, probe, ratioSummary, say } from './proc'
import { inspectTarEntries } from './tar-stream'
import { unpackArchive } from './unpack'

const USAGE = `arc extract [options] <file> [dest dir]: extracts an archive of any common kind, bomb-proof by default, never replacing a file that is there unless --overwrite

Understands .tar, .tar.gz, .tar.bz2, .tar.xz, .tar.zst, .gz, .bz2, .xz, .zst, .zip, .Z, .rar and .7z, whatever the case. When an archive has multiple top-level entries or a lone top-level file, it extracts into a new subfolder named after the archive unless --flat is given. With --verify, tests the archive integrity and compares extracted tar files against it.`

const EXITS: ExitRow[] = [[0, 'the extractor succeeded'], [1, 'a missing file, an extension it does not know, an output already there, verification failure or a failing extractor'], [2, 'a usage error']]

const keepOld = (overwrite: boolean) => overwrite ? [] : ['-k']

// The command per extension, lower case and matched without regard to case, the longest suffix first so .tar.gz is not read as .gz.
const EXTRACTORS: [suffix: string, argv: (file: string, overwrite: boolean) => string[]][] = [
  ['.tar.bz2', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xjf', file]],
  ['.tar.gz', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xzf', file]],
  ['.tar.xz', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xJf', file]],
  ['.tar.zst', (file, overwrite) => ['tar', ...keepOld(overwrite), '--zstd', '-xf', file]],
  ['.tbz2', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xjf', file]],
  ['.tgz', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xzf', file]],
  ['.tar', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xf', file]],
  ['.tbz', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xjf', file]],
  ['.txz', (file, overwrite) => ['tar', ...keepOld(overwrite), '-xJf', file]],
  ['.tzst', (file, overwrite) => ['tar', ...keepOld(overwrite), '--zstd', '-xf', file]],
  ['.bz2', () => ['bunzip2', '-c']],
  ['.gz', () => ['gunzip', '-c']],
  ['.xz', () => ['xz', '-dc']],
  ['.zst', () => ['zstd', '-dc', '-q']],
  ['.zip', (file, overwrite) => ['unzip', overwrite ? '-o' : '-n', file]],
  ['.z', () => ['gzip', '-dc']],
  ['.rar', (file, overwrite) => ['unrar', 'x', overwrite ? '-o+' : '-o-', file]],
  ['.7z', (file, overwrite) => ['7z', 'x', overwrite ? '-aoa' : '-aos', file]],
]

// A single compressed file decompresses to stdout, arc naming the output itself: busybox's gunzip refuses a suffix in another case.
const LONE = new Set(['.bz2', '.gz', '.xz', '.zst', '.z'])
const TAR_SUFFIXES = new Set(['.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tbz', '.tar.xz', '.txz', '.tar.zst', '.tzst'])
const MAX_NATIVE_BYTES = 32 * 1024 * 1024
const MAX_NATIVE_ZSTD_BYTES = 64 * 1024 * 1024

async function decompressGzipNative(src: string, dest: string, onBytes?: (bytes: number) => void): Promise<void> {
  let read = 0
  const counted = Bun.file(src).stream().pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength
      onBytes?.(read)
      controller.enqueue(chunk)
    },
  }))
  const decompressed = counted.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
  const writer = Bun.file(dest).writer()
  const reader = decompressed.getReader()

  try {
    for (;;) {
      const { done, value } = await reader.read()

      if (done)
        break

      await writer.write(value)
    }

    await writer.end()
  }
  catch (error) {
    try {
      await writer.end()
    }
    catch {
      // Ignore flush error on failed decompression.
    }

    throw error
  }
  finally {
    reader.releaseLock()
  }
}

interface InspectedEntry extends SafeCheckEntry {
  path: string
  kind: 'file' | 'dir' | 'link'
}

async function inspectEntries(file: string, progress?: ProgressLine): Promise<InspectedEntry[]> {
  const format = formatOf(file)

  if (format === undefined)
    return []

  const name = basename(file)
  const size = statSync(file).size
  const started = performance.now()

  progress?.update({ step: `inspecting ${name}`, ...byteProgress(0, format === 'tar' ? size : undefined) })

  const onBytes = progress === undefined
    ? undefined
    : (bytes: number) => progress.update({ step: `inspecting ${name}`, ...byteProgress(bytes, size, performance.now() - started) })

  return format === 'tar' ? inspectTarEntries(file, onBytes) : readEntries(file, onBytes)
}

function needsWrapping(entries: readonly InspectedEntry[]): boolean {
  const topDirs = new Set<string>()
  const topNonDirs = new Set<string>()

  for (const entry of entries) {
    if (entry.path === '' || entry.path === '.')
      continue

    const slash = entry.path.indexOf('/')

    if (slash !== -1)
      topDirs.add(entry.path.slice(0, slash))
    else if (entry.kind === 'dir')
      topDirs.add(entry.path)
    else
      topNonDirs.add(entry.path)
  }

  return topNonDirs.size > 0 || topDirs.size !== 1
}

function removeIfEmpty(dir: string): void {
  try {
    if (readdirSync(dir).length === 0)
      rmdirSync(dir)
  }
  catch {
    // Already removed or not empty.
  }
}

async function verifyBefore(file: string, progress: ProgressLine): Promise<void> {
  const format = formatOf(file)
  const name = basename(file)

  if (format === 'zip') {
    progress.update({ step: `verifying ${name}` })

    if ((await probe(['unzip', '-tq', file])).code !== 0) {
      progress.stop()
      fail(`'${file}' failed integrity check`, 1)
    }
  }
  else if (format === '7z') {
    progress.update({ step: `verifying ${name}` })

    if ((await probe(['7z', 't', file])).code !== 0) {
      progress.stop()
      fail(`'${file}' failed integrity check`, 1)
    }
  }
  else if (format === 'rar') {
    progress.update({ step: `verifying ${name}` })

    if ((await probe(['unrar', 't', file])).code !== 0) {
      progress.stop()
      fail(`'${file}' failed integrity check`, 1)
    }
  }
}

async function verifyAfterTar(file: string, targetDir: string, progress: ProgressLine): Promise<void> {
  if (formatOf(file) !== 'tar')
    return

  const name = basename(file)
  const size = statSync(file).size
  const started = performance.now()

  progress.update({ step: `verifying ${name}`, ...byteProgress(0, size) })

  const compared = await feedFile(
    file,
    ['tar', '--compare', ...tarDecompressFlags(file), '-f', '-', '-C', targetDir],
    { capture: true, onBytes: bytes => progress.update({ step: `verifying ${name}`, ...byteProgress(bytes, size, performance.now() - started) }) },
  )

  if (compared.code !== 0) {
    progress.stop()

    const detail = compared.stderr || compared.stdout.trim()

    if (detail !== '')
      process.stderr.write(`${detail}\n`)

    fail(`the extracted files differ from '${file}'`, 1)
  }
}

export async function extract(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, USAGE, {
    overwrite: { type: 'boolean', description: 'replace the files already there' },
    flat: { type: 'boolean', description: 'extract directly into the destination without creating a wrapping subfolder' },
    verify: { type: 'boolean', description: 'verify archive integrity and compare extracted tar files against the archive' },
    json: jsonOption('{archive, destination, output?, wrapped, verified}'),
  }, {
    exits: EXITS,
    positionals: ['<file>', '[dest dir]'],
    replaces: 'remembering whether it is tar xzf, tar xjf, unzip, unrar x or 7z x, and tarbombs spilling into cwd',
    examples: ['arc extract release.tar.gz', 'arc extract --flat photos.zip', ['arc extract --verify backup.tar.zst ~/restored', 'extract and verify file by file'], ['arc extract --overwrite release.tar.gz', 'replaces what an earlier extract left']],
  })
  const [file, destination] = positionals as [string, string | undefined]
  const destDir = destination === undefined ? process.cwd() : resolve(destination)

  if (!existsSync(file) || !statSync(file).isFile())
    return fail(`'${file}' is not a file`, 1)

  if (!existsSync(destDir) || !statSync(destDir).isDirectory())
    return fail(`'${destDir}' is not a folder`, 1)

  const extractor = extractorOf(file)

  if (extractor === undefined)
    return fail(`'${file}' cannot be extracted: unknown extension`, 1)

  const [suffix] = extractor
  const resolved = resolve(file)
  const overwrite = values.overwrite === true
  const flat = values.flat === true
  const verify = values.verify === true
  const json = values.json === true

  // Verified .tar.zst restore without --overwrite delegates to unpack's checksum + tar --compare + owner-preserving flow.
  if (verify && !overwrite && (suffix === '.tar.zst' || suffix === '.tzst')) {
    const inspectProgress = progressLine()
    let wrap = false

    try {
      const entries = await inspectEntries(file, inspectProgress)

      assertSafeEntries(entries)
      wrap = !flat && needsWrapping(entries)
    }
    finally {
      inspectProgress.stop()
    }

    const { dir: targetDir, created } = wrap ? prepareSubfolder(file, suffix, destDir, false) : { dir: destDir, created: false }

    try {
      const code = await unpackArchive(file, targetDir, { quiet: json })

      if (code !== 0) {
        if (created)
          removeIfEmpty(targetDir)

        return code
      }
    }
    catch (error) {
      if (created)
        removeIfEmpty(targetDir)

      throw error
    }

    if (json)
      printJson({ archive: resolved, destination: targetDir, wrapped: wrap, verified: true })

    return 0
  }

  if (LONE.has(suffix)) {
    const outName = basename(file).slice(0, -suffix.length)
    const code = await runExtract(file, destDir, overwrite, undefined, json)

    if (code !== 0)
      return code

    if (json)
      printJson({ archive: resolved, destination: destDir, output: join(destDir, outName), wrapped: false, verified: verify })

    return 0
  }

  const progress = progressLine()
  const name = basename(file)
  let created = false
  let targetDir = destDir
  let wrapped = false

  try {
    if (verify)
      await verifyBefore(resolved, progress)

    const entries = await inspectEntries(file, progress)

    assertSafeEntries(entries)

    if (!flat && needsWrapping(entries)) {
      const resume = progress.pause()
      const prepared = prepareSubfolder(file, suffix, destDir, overwrite)

      targetDir = prepared.dir
      created = prepared.created
      wrapped = true

      if (!json)
        say(`extracting into ${basename(targetDir)}/`)

      resume()
    }

    const isTar = TAR_SUFFIXES.has(suffix)

    if (!isTar)
      progress.stop()

    const code = await runExtract(file, targetDir, overwrite, isTar ? progress : undefined, json)

    if (code !== 0) {
      progress.stop()

      if (created)
        removeIfEmpty(targetDir)

      return code
    }

    if (verify && isTar)
      await verifyAfterTar(resolved, targetDir, progress)

    if (json) {
      progress.stop()
      printJson({ archive: resolved, destination: targetDir, wrapped, verified: verify })
    }
    else if (isTar) {
      const targetNote = targetDir === destDir ? '' : ` into ${basename(targetDir)}/`

      progress.done(`${verify ? 'extracted and verified' : 'extracted'} ${name}${targetNote}`)
    }
    else if (verify) {
      say(`verified against '${file}'`)
    }

    return 0
  }
  catch (error) {
    progress.stop()

    if (created)
      removeIfEmpty(targetDir)

    throw error
  }
}

function prepareSubfolder(file: string, suffix: string, destDir: string, overwrite: boolean): { dir: string, created: boolean } {
  const stem = basename(file).slice(0, -suffix.length) || 'extracted'
  const folder = join(destDir, stem)
  const existed = existsSync(folder)

  if (existed && !overwrite)
    return fail(`'${folder}' already exists, nothing extracted`, 1, 'pass --overwrite or --flat to extract directly')

  mkdirSync(folder, { recursive: true })

  return { dir: folder, created: !existed }
}

// The archive extension `file` ends with, lower case; undefined for a file arc cannot extract.
export function archiveSuffix(file: string): string | undefined {
  return extractorOf(file)?.[0]
}

function extractorOf(file: string) {
  return EXTRACTORS.find(([suffix]) => file.toLowerCase().endsWith(suffix))
}

async function runExtract(file: string, cwd: string, overwrite: boolean, sharedProgress?: ProgressLine, quiet = false): Promise<number> {
  const extractor = extractorOf(file)

  if (extractor === undefined)
    return fail(`'${file}' cannot be extracted: unknown extension`, 1)

  const [suffix, argvOf] = extractor
  const resolved = resolve(file)
  const argv = argvOf(resolved, overwrite)
  const nativeLoneGzip = suffix === '.gz'

  if (!nativeLoneGzip && Bun.which(argv[0] ?? '') === null)
    return fail(`${argv[0]} is not on PATH`, 1)

  const name = basename(file)
  const srcSize = statSync(resolved).size

  if (TAR_SUFFIXES.has(suffix)) {
    const progress = sharedProgress ?? progressLine()
    const started = performance.now()

    progress.update({ step: `extracting ${name}`, ...byteProgress(0, srcSize) })

    const ran = await feedFile(
      resolved,
      ['tar', ...keepOld(overwrite), ...tarDecompressFlags(resolved), '-xf', '-', '-C', cwd],
      { capture: quiet, onBytes: bytes => progress.update({ step: `extracting ${name}`, ...byteProgress(bytes, srcSize, performance.now() - started) }) },
    )

    if (ran.code !== 0) {
      progress.stop()

      if (ran.stderr !== '')
        process.stderr.write(`${ran.stderr}\n`)

      return 1
    }

    if (sharedProgress === undefined) {
      if (quiet)
        progress.stop()
      else
        progress.done(`extracted ${name}`)
    }

    return 0
  }

  if (!LONE.has(suffix)) {
    if (!quiet)
      return await interactive(argv, cwd) === 0 ? 0 : 1

    const child = Bun.spawn(argv, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [, err, code] = await Promise.all([child.stdout.text(), new Response(child.stderr).text(), child.exited])

    if (code !== 0 && err.trim() !== '')
      process.stderr.write(`${err.trim()}\n`)

    return code === 0 ? 0 : 1
  }

  const outName = name.slice(0, -suffix.length)

  if (outName === '' || outName === '.' || outName === '..')
    return fail(`'${file}' has no name left once ${suffix} is taken off`, 1)

  const target = join(cwd, outName)

  if (existsSync(target) && !overwrite)
    return fail(`'${target}' already exists, nothing written`, 1, 'pass --overwrite to replace it')

  // Written aside and renamed once complete, so a failing decompress never leaves a half file nor removes the one that was there.
  const partial = `${target}.arc-partial`
  const progress = sharedProgress ?? progressLine()
  const started = performance.now()

  progress.update({ step: `extracting ${name}`, ...byteProgress(0, srcSize) })

  try {
    let ok = false
    let errText = ''

    if (nativeLoneGzip) {
      try {
        // Stream to disk whenever the compressed file or gzip ISIZE trailer exceeds the in-memory cap so high-ratio bombs stay bounded in RAM.
        const useInMemory = srcSize <= 2 * 1024 * 1024
        const raw = useInMemory ? await Bun.file(resolved).bytes() : undefined
        const trailerSize = raw !== undefined && raw.byteLength >= 18
          ? new DataView(raw.buffer, raw.byteOffset + raw.byteLength - 4, 4).getUint32(0, true)
          : Number.POSITIVE_INFINITY

        if (raw !== undefined && trailerSize <= MAX_NATIVE_BYTES) {
          const out = Bun.gunzipSync(raw)

          await Bun.write(partial, out)
        }
        else {
          await decompressGzipNative(resolved, partial, bytes => progress.update({ step: `extracting ${name}`, ...byteProgress(bytes, srcSize, performance.now() - started) }))
        }

        ok = true
      }
      catch (error) {
        errText = error instanceof Error ? error.message : String(error)
      }
    }
    else if (suffix === '.zst' && srcSize <= MAX_NATIVE_ZSTD_BYTES) {
      try {
        const bytes = await Bun.file(resolved).bytes()
        const out = await Bun.zstdDecompress(bytes)

        await Bun.write(partial, out)
        ok = true
      }
      catch {
        // Retry via zstd CLI for frames needing --long or non-default parameters.
        const ran = await feedFile(resolved, argv, {
          outFile: partial,
          onBytes: bytes => progress.update({ step: `extracting ${name}`, ...byteProgress(bytes, srcSize, performance.now() - started) }),
        })

        ok = ran.code === 0
        errText = ran.stderr
      }
    }
    else {
      const ran = await feedFile(resolved, argv, {
        outFile: partial,
        onBytes: bytes => progress.update({ step: `extracting ${name}`, ...byteProgress(bytes, srcSize, performance.now() - started) }),
      })

      ok = ran.code === 0
      errText = ran.stderr
    }

    if (ok) {
      renameSync(partial, target)

      const outSize = statSync(target, { throwIfNoEntry: false })?.size ?? 0

      if (sharedProgress === undefined) {
        if (quiet)
          progress.stop()
        else
          progress.done(`extracted ${outName} (${ratioSummary(srcSize, outSize)})`)
      }

      return 0
    }

    rmSync(partial, { force: true })
    progress.stop()

    if (errText !== '')
      process.stderr.write(`${errText}\n`)

    return 1
  }
  catch (error) {
    rmSync(partial, { force: true })
    progress.stop()

    throw error
  }
}

// Extracts `file` into `cwd` by its extension, failing with exit 1 on a missing file, an unknown extension, unsafe entries or a missing extractor; answers 0 or 1.
export async function extractArchive(file: string, cwd: string, overwrite = false): Promise<number> {
  if (!existsSync(file) || !statSync(file).isFile())
    return fail(`'${file}' is not a file`, 1)

  if (formatOf(file) !== undefined)
    assertSafeEntries(await inspectEntries(file))

  return runExtract(file, cwd, overwrite)
}
