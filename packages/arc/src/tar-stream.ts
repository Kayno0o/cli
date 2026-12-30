import { existsSync, statSync } from 'node:fs'
import { Exit, fail } from '@kaynooo/cli-kit'
import { cleanPath } from './entries'
import { need, pump, ZSTD_DECODE_LONG } from './proc'

const BLOCK = 512
const MAX_METADATA_BYTES = 1024 * 1024
const DEFAULT_SNIFF_BYTES = 8192

export interface TarStreamEntry {
  raw: string
  path: string
  type: string
  kind: 'file' | 'dir' | 'link'
  size: number
  target?: string
  isSparse: boolean
}

export interface TarEntryBody {
  // Reads all bytes of the entry body (consumes the entry payload + padding).
  readBytes: () => Promise<Uint8Array>
  // Reads the entry only when the first `sniffBytes` contain no NUL byte; otherwise skips the rest without buffering it.
  readTextBytes: (sniffBytes?: number) => Promise<Uint8Array | undefined>
}

export interface TarStreamOptions {
  onBytes?: (bytes: number) => void
}

// Decompression command that reads compressed archive bytes from stdin and writes raw tar bytes to stdout; undefined for plain .tar.
export function tarDecompressor(file: string): string[] | undefined {
  const name = file.toLowerCase()

  if (name.endsWith('.tar'))
    return undefined

  if (name.endsWith('.tar.gz') || name.endsWith('.tgz'))
    return Bun.which('gzip') !== null ? ['gzip', '-dc'] : ['gunzip', '-c']

  if (name.endsWith('.tar.bz2') || name.endsWith('.tbz2') || name.endsWith('.tbz'))
    return Bun.which('bzip2') !== null ? ['bzip2', '-dc'] : ['bunzip2', '-c']

  if (name.endsWith('.tar.xz') || name.endsWith('.txz'))
    return ['xz', '-dc']

  return name.endsWith('.tar.zst') || name.endsWith('.tzst') ? ['zstd', '-dc', '-q', ZSTD_DECODE_LONG] : undefined
}

interface StreamReader {
  read: () => Promise<{ done: boolean, value?: Uint8Array }>
  cancel: () => Promise<void>
  releaseLock: () => void
}

class ByteReader {
  private readonly reader: StreamReader
  private readonly chunks: Uint8Array[] = []
  private offset = 0
  private buffered = 0
  private eof = false

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader() as StreamReader
  }

  private async fill(needed: number): Promise<boolean> {
    while (this.buffered < needed && !this.eof) {
      const { done, value } = await this.reader.read()

      if (done || value === undefined) {
        this.eof = true

        break
      }

      if (value.byteLength > 0) {
        this.chunks.push(value)
        this.buffered += value.byteLength
      }
    }

    return this.buffered >= needed
  }

  async readExactOrEof(n: number): Promise<Uint8Array | undefined> {
    if (n === 0)
      return new Uint8Array(0)

    if (!await this.fill(n)) {
      if (this.buffered === 0)
        return undefined

      throw new Error('unexpected end of tar archive')
    }

    return this.take(n)
  }

  async readExact(n: number): Promise<Uint8Array> {
    if (n === 0)
      return new Uint8Array(0)

    if (!await this.fill(n))
      throw new Error('unexpected end of tar archive')

    return this.take(n)
  }

  async skipExact(n: number): Promise<void> {
    let remaining = n

    while (remaining > 0) {
      if (this.buffered === 0) {
        const { done, value } = await this.reader.read()

        if (done || value === undefined) {
          this.eof = true

          throw new Error('unexpected end of tar archive')
        }

        if (value.byteLength === 0)
          continue

        if (value.byteLength <= remaining) {
          remaining -= value.byteLength

          continue
        }

        this.chunks.push(value)
        this.offset = remaining
        this.buffered = value.byteLength - remaining
        remaining = 0

        continue
      }

      const first = this.chunks[0]!
      const avail = first.byteLength - this.offset

      if (avail <= remaining) {
        this.chunks.shift()
        this.offset = 0
        this.buffered -= avail
        remaining -= avail
      }
      else {
        this.offset += remaining
        this.buffered -= remaining
        remaining = 0
      }
    }
  }

  async drain(): Promise<void> {
    this.chunks.length = 0
    this.offset = 0
    this.buffered = 0

    while (!this.eof) {
      const { done } = await this.reader.read()

      if (done)
        this.eof = true
    }
  }

  async cancel(): Promise<void> {
    this.chunks.length = 0
    this.offset = 0
    this.buffered = 0
    this.eof = true

    try {
      await this.reader.cancel()
    }
    catch {
      // Stream already closed.
    }
  }

  release(): void {
    this.reader.releaseLock()
  }

  private take(n: number): Uint8Array {
    const first = this.chunks[0]!
    const avail = first.byteLength - this.offset

    if (avail >= n) {
      const slice = first.slice(this.offset, this.offset + n)

      this.offset += n
      this.buffered -= n

      if (this.offset === first.byteLength) {
        this.chunks.shift()
        this.offset = 0
      }

      return slice
    }

    const out = new Uint8Array(n)
    let written = 0

    while (written < n) {
      const head = this.chunks[0]!
      const take = Math.min(head.byteLength - this.offset, n - written)

      out.set(head.subarray(this.offset, this.offset + take), written)
      written += take
      this.offset += take
      this.buffered -= take

      if (this.offset === head.byteLength) {
        this.chunks.shift()
        this.offset = 0
      }
    }

    return out
  }
}

const UTF8 = new TextDecoder()

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < BLOCK; i++) {
    if (block[i] !== 0)
      return false
  }

  return true
}

function readString(block: Uint8Array, start: number, length: number): string {
  const end = block.indexOf(0, start)
  const limit = end === -1 || end > start + length ? start + length : end

  return UTF8.decode(block.subarray(start, limit))
}

function readOctal(block: Uint8Array, start: number, length: number): number {
  const raw = readString(block, start, length).trim()

  return raw === '' ? 0 : Number.parseInt(raw, 8)
}

function readTarSize(block: Uint8Array): number {
  // GNU base-256 encoding for sizes >= 8 GiB sets the high bit on byte 124.
  if ((block[124]! & 0x80) !== 0) {
    let value = block[124]! & 0x7F

    for (let i = 125; i < 136; i++)
      value = value * 256 + block[i]!

    return value
  }

  const size = readOctal(block, 124, 12)

  if (Number.isNaN(size) || size < 0)
    throw new Error('invalid tar size')

  return size
}

function verifyChecksum(block: Uint8Array): void {
  const stored = readOctal(block, 148, 8)

  if (Number.isNaN(stored))
    throw new TypeError('invalid tar header checksum')

  let unsignedSum = 0
  let signedSum = 0

  for (let i = 0; i < BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i]!

    unsignedSum += byte
    signedSum += byte >= 128 ? byte - 256 : byte
  }

  if (stored !== unsignedSum && stored !== signedSum)
    throw new Error('tar header checksum mismatch')
}

function parsePax(bytes: Uint8Array): Record<string, string> {
  const records: Record<string, string> = {}
  let pos = 0

  while (pos < bytes.length) {
    const space = bytes.indexOf(0x20, pos)

    if (space === -1)
      break

    const length = Number.parseInt(UTF8.decode(bytes.subarray(pos, space)), 10)

    if (Number.isNaN(length) || length <= space - pos + 1 || pos + length > bytes.length)
      break

    const end = bytes[pos + length - 1] === 0x0A ? pos + length - 1 : pos + length
    const body = bytes.subarray(space + 1, end)
    const eq = body.indexOf(0x3D)

    if (eq !== -1)
      records[UTF8.decode(body.subarray(0, eq))] = UTF8.decode(body.subarray(eq + 1))

    pos += length
  }

  return records
}

function stripTrailingNuls(bytes: Uint8Array): string {
  let end = bytes.length

  while (end > 0 && bytes[end - 1] === 0)
    end--

  return UTF8.decode(bytes.subarray(0, end))
}

function entryKindOf(type: string): TarStreamEntry['kind'] {
  if (type === '5')
    return 'dir'

  return type === '2' ? 'link' : 'file'
}

function paddingOf(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK
}

function countedStream(source: ReadableStream<Uint8Array>, onBytes?: (bytes: number) => void): ReadableStream<Uint8Array> {
  if (onBytes === undefined)
    return source

  let total = 0
  const reader = source.getReader()

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()

      if (done) {
        controller.close()
        reader.releaseLock()

        return
      }

      total += value.byteLength
      onBytes(total)
      controller.enqueue(value)
    },
    async cancel() {
      await reader.cancel()
      reader.releaseLock()
    },
  })
}

async function consumeTarStream(stream: ReadableStream<Uint8Array>, onEntry: (entry: TarStreamEntry, body: TarEntryBody) => Promise<void> | void): Promise<void> {
  const reader = new ByteReader(stream)
  const paxGlobal: Record<string, string> = {}
  let paxNext: Record<string, string> = {}
  let gnuLongName: string | undefined
  let gnuLongLink: string | undefined

  try {
    for (;;) {
      const block = await reader.readExactOrEof(BLOCK)

      if (block === undefined)
        break

      if (isZeroBlock(block)) {
        // Two consecutive zero blocks mark end-of-archive; drain any trailing blocking-factor padding so the decompressor exits cleanly.
        await reader.drain()

        break
      }

      verifyChecksum(block)

      const type = block[156] === 0 ? '0' : String.fromCharCode(block[156]!)
      const headerSize = readTarSize(block)
      const headerPadding = paddingOf(headerSize)

      if (type === 'L' || type === 'K') {
        if (headerSize > MAX_METADATA_BYTES)
          throw new Error('tar long name header exceeds limit')

        const payload = await reader.readExact(headerSize)

        await reader.skipExact(headerPadding)

        const value = stripTrailingNuls(payload)

        if (type === 'L')
          gnuLongName = value
        else
          gnuLongLink = value

        continue
      }

      if (type === 'x' || type === 'g') {
        if (headerSize > MAX_METADATA_BYTES)
          throw new Error('tar PAX header exceeds limit')

        const payload = await reader.readExact(headerSize)

        await reader.skipExact(headerPadding)

        const parsed = parsePax(payload)

        Object.assign(type === 'g' ? paxGlobal : paxNext, parsed)

        continue
      }

      // GNU old-style sparse files carry extra 512-byte extension headers while byte 482 / 504 is non-zero.
      if (type === 'S') {
        let extended = block[482] !== 0

        while (extended) {
          const ext = await reader.readExact(BLOCK)

          extended = ext[504] !== 0
        }
      }

      const pax = { ...paxGlobal, ...paxNext }
      const isPosixUstar = block[257] === 0x75 && block[258] === 0x73 && block[259] === 0x74 && block[260] === 0x61 && block[261] === 0x72 && block[262] === 0x00
      const headerName = readString(block, 0, 100)
      const prefix = isPosixUstar ? readString(block, 345, 155) : ''
      const ustarName = prefix !== '' ? `${prefix}/${headerName}` : headerName
      const raw = pax.path ?? gnuLongName ?? ustarName
      const headerLink = readString(block, 157, 100)
      const linkname = pax.linkpath ?? gnuLongLink ?? headerLink
      const paxSize = pax.size === undefined ? undefined : Number(pax.size)
      const size = paxSize !== undefined && !Number.isNaN(paxSize) && paxSize >= 0 ? paxSize : headerSize
      const padding = paddingOf(size)
      const isSparse = type === 'S' || pax['GNU.sparse.major'] !== undefined

      gnuLongName = undefined
      gnuLongLink = undefined
      paxNext = {}

      const entry: TarStreamEntry = {
        raw,
        path: cleanPath(raw),
        type,
        kind: entryKindOf(type),
        size,
        ...type === '1' || type === '2' ? { target: linkname } : {},
        isSparse,
      }

      let consumed = false
      const body: TarEntryBody = {
        readBytes: async () => {
          consumed = true

          const data = await reader.readExact(size)

          await reader.skipExact(padding)

          return data
        },
        readTextBytes: async (sniffBytes = DEFAULT_SNIFF_BYTES) => {
          consumed = true

          if (size === 0)
            return new Uint8Array(0)

          if (size <= sniffBytes) {
            const data = await reader.readExact(size)

            await reader.skipExact(padding)

            return data.includes(0) ? undefined : data
          }

          const head = await reader.readExact(sniffBytes)

          if (head.includes(0)) {
            await reader.skipExact(size - sniffBytes + padding)

            return undefined
          }

          const tail = await reader.readExact(size - sniffBytes)

          await reader.skipExact(padding)

          const out = new Uint8Array(size)

          out.set(head, 0)
          out.set(tail, sniffBytes)

          return out
        },
      }

      await onEntry(entry, body)

      if (!consumed)
        await reader.skipExact(size + padding)
    }
  }
  catch (error) {
    await reader.cancel()

    throw error
  }
  finally {
    reader.release()
  }
}

// Streams every entry of a tar (or compressed tar) archive in a single pass, O(archive_size) and constant memory for skipped entries.
export async function streamTar(file: string, onEntry: (entry: TarStreamEntry, body: TarEntryBody) => Promise<void> | void, options: TarStreamOptions = {}): Promise<void> {
  if (!existsSync(file) || !statSync(file).isFile())
    return fail(`'${file}' is not a file`, 1)

  const lower = file.toLowerCase()
  const isGzip = lower.endsWith('.tar.gz') || lower.endsWith('.tgz')
  const cmd = isGzip ? undefined : tarDecompressor(file)

  if (cmd === undefined) {
    try {
      const source = countedStream(Bun.file(file).stream(), options.onBytes)
      const stream = isGzip ? source.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) : source

      await consumeTarStream(stream, onEntry)
    }
    catch (error) {
      if (error instanceof Exit)
        throw error

      return fail(`could not read '${file}': is it damaged?`, 1)
    }

    return
  }

  need(cmd[0]!)

  const child = Bun.spawn(cmd, { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  const pumpDone = pump(Bun.file(file).stream(), child.stdin, options.onBytes)
  let streamError: unknown

  try {
    await consumeTarStream(child.stdout, onEntry)
  }
  catch (error) {
    streamError = error

    try {
      child.kill()
    }
    catch {
      // Child already exited.
    }
  }

  const [, code] = await Promise.all([pumpDone, child.exited])

  if (streamError instanceof Exit)
    throw streamError

  if (streamError !== undefined || code !== 0)
    return fail(`could not read '${file}': is it damaged?`, 1)
}

// Lists raw tar entries (including exact paths and symlink/hardlink targets) in a single pass without invoking `tar`.
export async function inspectTarEntries(file: string, onBytes?: (bytes: number) => void): Promise<TarStreamEntry[]> {
  const entries: TarStreamEntry[] = []

  await streamTar(file, (entry) => {
    entries.push(entry)
  }, onBytes === undefined ? {} : { onBytes })

  return entries
}
