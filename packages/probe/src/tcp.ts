import { createConnection, isIP } from 'node:net'

export const DEFAULT_TCP_TIMEOUT_MS = 5000

const BRACKETED_TARGET = /^\[([^\]]+)\]:(\d+)$/
const DIGITS = /^\d+$/
const BAD_HOST = /[\s/:]/

export interface TcpTarget {
  host: string
  port: number
}

export interface TcpTimings {
  dns: number
  connect: number
  total: number
}

export interface TcpSuccess {
  target: string
  host: string
  port: number
  connected: true
  remoteIp: string
  remotePort: number
  timings: TcpTimings
}

export interface TcpFailure {
  target: string
  host: string
  port: number
  connected: false
  error: string
  timings: TcpTimings
}

export type TcpResult = TcpSuccess | TcpFailure

/** Parses `host:port` or `[ipv6]:port` with a valid TCP port (1-65535). */
export function parseTcpTarget(input: string): TcpTarget | undefined {
  let host: string
  let rawPort: string

  if (input.startsWith('[')) {
    const match = BRACKETED_TARGET.exec(input)

    if (match === null)
      return undefined

    host = match[1]!
    rawPort = match[2]!

    if (isIP(host) !== 6)
      return undefined
  }
  else {
    const at = input.indexOf(':')

    if (at < 1 || input.includes(':', at + 1))
      return undefined

    host = input.slice(0, at)
    rawPort = input.slice(at + 1)

    if (BAD_HOST.test(host))
      return undefined
  }

  if (!DIGITS.test(rawPort))
    return undefined

  const port = Number(rawPort)

  return !Number.isInteger(port) || port < 1 || port > 65535 ? undefined : { host, port }
}

export interface TcpProbeOptions {
  /** Override address (e.g. from `--resolve`) instead of DNS lookup. */
  address?: string | undefined
  /** Maximum time to wait for DNS + TCP connect, in milliseconds. */
  timeoutMs?: number
}

/** Opens a direct non-TLS TCP connection and measures DNS and TCP connect latency. */
export async function tcpProbe(target: string, host: string, port: number, options: TcpProbeOptions = {}): Promise<TcpResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TCP_TIMEOUT_MS
  const connectHost = options.address ?? host
  const start = performance.now()
  let lookupAt: number | undefined

  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const socket = createConnection({ host: connectHost, port })

    const finish = (result: TcpResult): void => {
      if (settled)
        return

      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }

    timer = setTimeout(() => {
      const total = Math.round(performance.now() - start)
      const dns = lookupAt === undefined ? 0 : Math.round(lookupAt - start)

      finish({
        target,
        host,
        port,
        connected: false,
        error: `timed out after ${timeoutMs}ms`,
        timings: { dns, connect: Math.max(0, total - dns), total },
      })
    }, timeoutMs)

    socket.on('lookup', () => {
      if (lookupAt === undefined)
        lookupAt = performance.now()
    })

    socket.on('connect', () => {
      const end = performance.now()
      const total = Math.round(end - start)
      const dns = lookupAt === undefined ? 0 : Math.round(lookupAt - start)

      finish({
        target,
        host,
        port,
        connected: true,
        remoteIp: socket.remoteAddress ?? connectHost,
        remotePort: socket.remotePort ?? port,
        timings: { dns, connect: Math.max(0, total - dns), total },
      })
    })

    socket.on('error', (error: Error & { code?: string }) => {
      const end = performance.now()
      const total = Math.round(end - start)
      const dns = lookupAt === undefined ? 0 : Math.round(lookupAt - start)
      const message = error.code !== undefined && !error.message.includes(error.code) ? `${error.code}: ${error.message}` : error.message

      finish({
        target,
        host,
        port,
        connected: false,
        error: message,
        timings: { dns, connect: Math.max(0, total - dns), total },
      })
    })
  })
}
