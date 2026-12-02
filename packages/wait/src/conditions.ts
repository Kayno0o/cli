import { existsSync, statSync } from 'node:fs'
import { badUsage, configuredNumber, runCommand } from '@kaynooo/cli-kit'

// Lines kept from the end of the file for a timeout's excerpt, and on each side of a failure line.
const TAIL = configuredNumber('wait', 'tail', 20)
const AROUND = configuredNumber('wait', 'around', 5)
const CARRIAGE_RETURN = /\r$/
// Bytes read from the file at a time, so a large one is never held whole.
const SLICE_BYTES = 1024 * 1024
// A line is cut to this length before the user's patterns see it, which bounds a pattern that backtracks.
const MAX_LINE = 10_000
const PORT_TIMEOUT_MS = configuredNumber('wait', 'portTimeoutMs', 3000)

export interface Line {
  number: number
  text: string
}

export type FileEvent = { kind: 'until', line: Line } | { kind: 'fail', line: Line, excerpt: Line[] }

interface Failure {
  before: Line[]
  line: Line
  after: Line[]
  waited: boolean
  isFirst: boolean
}

// Reads a growing file from the start, a line at a time as each is completed, starting over when it shrinks (rotated or truncated).
export class FileWatch {
  private offset = 0
  private decoder = new TextDecoder()
  private partial = ''
  private identity: { dev: number, ino: number } | undefined
  private number = 0
  private recent: Line[] = []
  private failure: Failure | undefined
  private matched = false

  constructor(readonly path: string, private readonly until: RegExp | undefined, private readonly failOn: RegExp | undefined, fromEnd = false) {
    if (fromEnd && existsSync(path)) {
      const stats = statSync(path)

      if (stats.isDirectory())
        badUsage(`--file ${path} is a folder, not a log file`)

      this.offset = stats.size
      this.identity = { dev: stats.dev, ino: stats.ino }
    }
  }

  get done(): boolean {
    return this.until === undefined || this.matched
  }

  get failing(): boolean {
    return this.failure !== undefined
  }

  // A --fail line read before any --until match, which no condition met since can outweigh; one after the match comes too late to.
  get failsFirst(): boolean {
    return this.failure?.isFirst === true
  }

  get exists(): boolean {
    return existsSync(this.path)
  }

  // The events the new lines bring: the --until match, and a --fail match once the lines after it were read or one more poll found no more.
  async poll(): Promise<FileEvent[]> {
    const events: FileEvent[] = []

    for (let lines = await this.nextLines(); lines !== undefined; lines = await this.nextLines()) {
      for (const line of lines) {
        if (this.failure !== undefined) {
          if (this.failure.after.length < AROUND)
            this.failure.after.push(line)

          continue
        }

        if (this.failOn?.test(line.text) === true) {
          this.failure = { before: this.recent.slice(-AROUND), line, after: [], waited: false, isFirst: !this.matched }

          continue
        }

        this.recent.push(line)

        if (this.recent.length > TAIL)
          this.recent.shift()

        if (!this.matched && this.until?.test(line.text) === true) {
          this.matched = true
          events.push({ kind: 'until', line })
        }
      }
    }

    if (this.failure !== undefined && !this.failure.waited && this.failure.after.length < AROUND)
      this.failure.waited = true
    else if (this.failure !== undefined)
      events.push({ kind: 'fail', line: this.failure.line, excerpt: [...this.failure.before, this.failure.line, ...this.failure.after] })

    return events
  }

  // What the file last showed, for a timeout.
  excerpt(): Line[] {
    return this.recent
  }

  // The lines of the next slice of the file, undefined once it is read to its end. A smaller file, or another one under the same name (rotated), starts it over.
  private async nextLines(): Promise<Line[] | undefined> {
    if (!existsSync(this.path))
      return undefined

    const stats = statSync(this.path)

    if (stats.isDirectory())
      badUsage(`--file ${this.path} is a folder, not a log file`)

    const { size, dev, ino } = stats
    const replaced = this.identity !== undefined && (this.identity.dev !== dev || this.identity.ino !== ino)

    this.identity = { dev, ino }

    if (size < this.offset || replaced) {
      this.offset = 0
      this.decoder = new TextDecoder()
      this.partial = ''
      this.number = 0
      this.recent = []
    }

    if (size === this.offset)
      return undefined

    const end = Math.min(size, this.offset + SLICE_BYTES)

    // Streamed, so a read ending inside a multibyte character keeps its first bytes for the next one.
    const chunk = this.decoder.decode(await this.slice(end), { stream: true })

    this.offset = end

    const pieces = (this.partial + chunk).split('\n')

    this.partial = (pieces.pop() ?? '').slice(0, MAX_LINE)

    return pieces.map(text => ({ number: ++this.number, text: Bun.stripANSI(text.slice(0, MAX_LINE).replace(CARRIAGE_RETURN, '')) }))
  }

  // The bytes up to `end`; a file that cannot be read is a usage error, kept apart from the exit of a --fail line.
  private async slice(end: number): Promise<Uint8Array> {
    try {
      return await Bun.file(this.path).slice(this.offset, end).bytes()
    }
    catch (error) {
      return badUsage(`--file ${this.path} cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)})`)
    }
  }
}

// Watches a file until it exists and its size, mtime and identity stay unchanged for `durationMs`.
export class IdleWatch {
  private last: { size: bigint, mtimeNs: bigint, dev: bigint, ino: bigint } | undefined
  private stableSince: number | undefined
  private matched = false
  private lastNow = Date.now()

  constructor(readonly path: string, readonly durationMs: number) {}

  get done(): boolean {
    return this.matched
  }

  get exists(): boolean {
    return this.last !== undefined
  }

  get stableFor(): number {
    return this.stableSince === undefined ? 0 : Math.max(0, this.lastNow - this.stableSince)
  }

  // Returns true on the poll that first reaches `durationMs` of stability.
  poll(now = Date.now()): boolean {
    this.lastNow = now

    if (this.matched)
      return false

    let stats

    try {
      stats = statSync(this.path, { bigint: true, throwIfNoEntry: false })
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code

      if (code === 'ENOTDIR') {
        this.last = undefined
        this.stableSince = undefined

        return false
      }

      badUsage(`--file ${this.path} cannot be stat'd (${code ?? String(error)})`)
    }

    if (stats === undefined) {
      this.last = undefined
      this.stableSince = undefined

      return false
    }

    if (stats.isDirectory())
      badUsage(`--file ${this.path} is a folder, not a file`)

    const current = { size: stats.size, mtimeNs: stats.mtimeNs, dev: stats.dev, ino: stats.ino }

    if (
      this.last === undefined
      || this.last.size !== current.size
      || this.last.mtimeNs !== current.mtimeNs
      || this.last.dev !== current.dev
      || this.last.ino !== current.ino
    ) {
      this.last = current
      this.stableSince = now

      return false
    }

    if (this.stableSince !== undefined && now - this.stableSince >= this.durationMs) {
      this.matched = true

      return true
    }

    return false
  }
}

// Undefined once something accepts connections on the port, else why the connection failed.
export async function portProblem(host: string, port: number, timeoutMs = PORT_TIMEOUT_MS): Promise<string | undefined> {
  const attempt = Bun.connect({ hostname: host, port, socket: { data: socket => void socket.end() } })
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const socket = await Promise.race([attempt, new Promise<'timeout'>((resolve) => {
      timer = setTimeout(resolve, timeoutMs, 'timeout')
    })])

    if (socket === 'timeout') {
      // Dropped SYNs can take minutes to fail: a late connection is closed as soon as it comes.
      void closeWhenConnected(attempt)

      return 'ETIMEDOUT'
    }

    socket.end()

    return undefined
  }
  catch (error) {
    return error instanceof Error ? (error as Error & { code?: string }).code ?? error.message : String(error)
  }
  finally {
    clearTimeout(timer)
  }
}

// The first host still accepting connections on the port, or undefined once none of `hosts` does.
export async function portFreeHost(hosts: readonly string[], port: number, timeoutMs = PORT_TIMEOUT_MS): Promise<string | undefined> {
  for (const host of hosts) {
    if (await portProblem(host, port, timeoutMs) === undefined)
      return host
  }

  return undefined
}

async function closeWhenConnected(attempt: ReturnType<typeof Bun.connect>): Promise<void> {
  try {
    (await attempt).end()
  }
  catch {
    // The attempt failed, which is all it had to do.
  }
}

const STATUS_CLASS = /^([1-5])xx$/i
const STATUS_RANGE = /^(\d{3})(?:-(\d{3}))?$/
// About how much of a response body --body reads.
const BODY_BYTES = 1024 * 1024

export type StatusTest = (status: number) => boolean

// `2xx`, `200-299`, `301` or a comma-separated list of them; undefined when the text is none of those.
export function parseStatus(spec: string): StatusTest | undefined {
  const tests: StatusTest[] = []

  for (const part of spec.split(',').map(item => item.trim())) {
    const klass = STATUS_CLASS.exec(part)
    const range = STATUS_RANGE.exec(part)

    if (klass !== null) {
      const hundred = Number(klass[1])

      tests.push(status => Math.floor(status / 100) === hundred)
    }
    else if (range !== null) {
      const low = Number(range[1])
      const high = Number(range[2] ?? range[1])

      tests.push(status => status >= low && status <= high)
    }
    else {
      return undefined
    }
  }

  return (status: number) => tests.some(test => test(status))
}

export interface UrlExpect {
  // The statuses that count; any 2xx without it.
  status?: { test: StatusTest, spec: string }
  // A pattern the first megabyte of the body must match.
  body?: RegExp
  // Extra HTTP headers sent with each poll request.
  headers?: Record<string, string>
  // Accept untrusted / self-signed TLS certificates.
  insecure?: boolean
}

// Checks whether a Docker Compose service or container reports healthy. Returns undefined when healthy.
export async function healthyProblem(service: string): Promise<string | undefined> {
  if (Bun.which('docker') === null)
    return 'docker is not installed'

  const compose = await runCommand(['docker', 'compose', 'ps', '--format', 'json', service])

  if (compose.code === 0 && compose.stdout.trim() !== '') {
    const rows: Record<string, unknown>[] = compose.stdout.trim().split('\n').flatMap((line): Record<string, unknown>[] => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown> | Record<string, unknown>[]

        return Array.isArray(parsed) ? parsed : [parsed]
      }
      catch {
        return []
      }
    })

    if (rows.length > 0) {
      const states = rows.map(row => String(row.Health ?? row.State ?? row.Status ?? 'unknown').toLowerCase())

      return states.every(state => state === 'healthy' || state.includes('(healthy)')) ? undefined : states.join(', ')
    }
  }

  const inspected = await runCommand(['docker', 'inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', service])

  if (inspected.code !== 0)
    return 'container not found'

  const status = inspected.stdout.trim().toLowerCase()

  return status === 'healthy' ? undefined : (status || 'unknown')
}

async function readBody(response: Response): Promise<string> {
  const reader = response.body?.getReader()

  if (reader === undefined)
    return ''

  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0

  while (bytes < BODY_BYTES) {
    const { done, value } = (await reader.read()) as { done: boolean, value?: Uint8Array }

    if (done)
      break

    bytes += value?.length ?? 0
    text += decoder.decode(value, { stream: true })
  }

  await reader.cancel()

  return text
}

// The status once the URL answers what is expected (2xx unless told), else what it answered or why it could not.
export async function urlCheck(url: string, timeout: number, expect: UrlExpect = {}): Promise<{ status: number } | { problem: string, isTimeout?: boolean }> {
  try {
    // A 3xx expected is the answer itself, so redirects are left unfollowed then.
    const wantsRedirect = expect.status !== undefined && Array.from({ length: 100 }, (_, index) => 300 + index).some(expect.status.test)
    const init: RequestInit & { tls?: { rejectUnauthorized: boolean } } = {
      signal: AbortSignal.timeout(timeout),
      redirect: wantsRedirect ? 'manual' : 'follow',
      ...(expect.headers === undefined ? {} : { headers: expect.headers }),
      ...(expect.insecure === true ? { tls: { rejectUnauthorized: false } } : {}),
    }
    const response = await fetch(url, init)
    const ok = expect.status === undefined ? response.ok : expect.status.test(response.status)

    if (!ok) {
      await response.body?.cancel()

      return { problem: expect.status === undefined ? `answered ${response.status}` : `answered ${response.status}, expected ${expect.status.spec}` }
    }

    if (expect.body === undefined) {
      await response.body?.cancel()

      return { status: response.status }
    }

    return expect.body.test(await readBody(response)) ? { status: response.status } : { problem: `answered ${response.status} but the body does not match ${expect.body}` }
  }
  catch (error) {
    return { problem: error instanceof Error ? error.message : String(error), isTimeout: error instanceof Error && error.name === 'TimeoutError' }
  }
}
