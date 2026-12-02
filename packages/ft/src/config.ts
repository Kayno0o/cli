import { configuredNumber } from '@kaynooo/cli-kit'

// The `concurrency` key: calls to the forge in flight at once when ft reads comments or milestone issues, `fallback` when it is not set.
export function concurrencyOf(fallback: number, home?: string): number {
  return configuredNumber('ft', 'concurrency', fallback, { home }, [['ft', 'config.json']])
}
