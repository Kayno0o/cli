import type { HttpReport } from './schema'
import { summarize } from './stats'

export interface HttpBenchOptions {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  concurrency: number
  requests?: number
  durationMs?: number
  timeoutMs: number
}

export async function runHttpBench(options: HttpBenchOptions): Promise<HttpReport> {
  const { url, method, headers, body, concurrency, requests, durationMs, timeoutMs } = options
  const statusCodes: Record<string, number> = {}
  const errors: Record<string, number> = {}
  const latencies: number[] = []
  let total = 0
  let succeeded = 0
  let failed = 0
  let networkErrors = 0
  let bytesRead = 0
  let dispatched = 0

  const startedAt = Bun.nanoseconds()
  const deadline = durationMs === undefined ? undefined : performance.now() + durationMs
  const workerCount = durationMs === undefined
    ? Math.max(1, Math.min(concurrency, requests ?? 1))
    : Math.max(1, concurrency)
  const session = new Bun.FetchSession({ keepAlive: { maxIdleSockets: workerCount } })
  const controllers = Array.from({ length: workerCount }, () => new AbortController())
  const startedMs = new Float64Array(workerCount)
  const watchdog = setInterval(() => {
    const now = performance.now()

    for (let i = 0; i < workerCount; i++) {
      const started = startedMs[i]!

      if (started > 0 && now - started >= timeoutMs) {
        startedMs[i] = 0
        controllers[i]!.abort(new DOMException('The operation timed out.', 'TimeoutError'))
        controllers[i] = new AbortController()
      }
    }
  }, Math.max(5, Math.min(Math.trunc(timeoutMs / 2), 50)))

  const worker = async (index: number) => {
    for (;;) {
      if (deadline !== undefined) {
        if (performance.now() >= deadline)
          break
      }
      else {
        if (dispatched >= (requests ?? 0))
          break

        dispatched++
      }

      const reqStart = Bun.nanoseconds()

      startedMs[index] = performance.now()

      try {
        const response = await session.fetch(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal: controllers[index]!.signal,
        })
        const buffer = await response.bytes()
        const elapsedMs = Number(Bun.nanoseconds() - reqStart) / 1e6

        startedMs[index] = 0
        bytesRead += buffer.byteLength
        total++

        const key = String(response.status)

        statusCodes[key] = (statusCodes[key] ?? 0) + 1

        if (response.status >= 400) {
          failed++
        }
        else {
          latencies.push(elapsedMs)
          succeeded++
        }
      }
      catch (error) {
        startedMs[index] = 0
        total++
        failed++
        networkErrors++

        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)

        errors[message] = (errors[message] ?? 0) + 1
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: workerCount }, async (_, index) => worker(index)))
  }
  finally {
    clearInterval(watchdog)
    session.close()
  }

  const elapsedTotalMs = Math.max(0.001, Number(Bun.nanoseconds() - startedAt) / 1e6)
  const requestsPerSec = total / (elapsedTotalMs / 1000)
  const errorRate = total === 0 ? 100 : (failed / total) * 100

  return {
    kind: 'http',
    timestamp: new Date().toISOString(),
    url,
    method,
    concurrency: workerCount,
    durationMs: elapsedTotalMs,
    total,
    succeeded,
    failed,
    networkErrors,
    errorRate,
    requestsPerSec,
    bytesRead,
    statusCodes,
    errors,
    latency: summarize(latencies),
  }
}
