import type { SummaryStats, WelchResult } from './stats'

export interface RunBenchmarkResult {
  name: string
  command: string
  warmup: number
  stats: SummaryStats
  ratio?: number
  welch?: WelchResult
}

export interface RunReport {
  kind: 'run'
  timestamp: string
  benchmarks: RunBenchmarkResult[]
}

export interface CompareReport {
  kind: 'compare'
  timestamp: string
  command: string
  base: {
    ref: string
    sha: string
    stats: SummaryStats
  }
  head: {
    ref: string
    sha?: string
    stats: SummaryStats
  }
  delta: {
    medianPct: number
    meanPct: number
    p95Pct: number
  }
  welch: WelchResult
  regressed: boolean
  thresholdPct?: number
}

export interface HttpReport {
  kind: 'http'
  timestamp: string
  url: string
  method: string
  concurrency: number
  durationMs: number
  total: number
  succeeded: number
  failed: number
  networkErrors: number
  errorRate: number
  requestsPerSec: number
  bytesRead: number
  statusCodes: Record<string, number>
  errors: Record<string, number>
  latency: SummaryStats
}

export interface DiffEntry {
  name: string
  baseline: {
    median: number
    mean: number
    p95: number
    runs: number
  }
  current: {
    median: number
    mean: number
    p95: number
    runs: number
  }
  delta: {
    medianPct: number
    meanPct: number
    p95Pct: number
  }
  welch?: WelchResult
  verdict: 'regressed' | 'improved' | 'unchanged'
}

export interface DiffReport {
  kind: 'diff'
  baselineFile: string
  currentFile: string
  thresholdPct: number
  regressed: boolean
  entries: DiffEntry[]
  unmatchedBaseline: string[]
  unmatchedCurrent: string[]
}
