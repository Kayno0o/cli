import type { ApiReport } from '@kaynooo/cli-kit'
import { API_HINT, apiChangeLine, runApi, warn } from '@kaynooo/cli-kit'

// What `api diff` made of one folder: the report, or why it could not be checked.
export type ApiResult = ApiReport | { error: string }

export interface ApiChecker {
  check: (name: string, from: string, to: string, cwd: string) => Promise<ApiResult | undefined>
}

// Runs `api diff` in a consuming folder when the bin is installed; the missing bin is said once, in a text run only, a failed check is a warning.
export function apiChecker(isJson: boolean): ApiChecker {
  let isHinted = false

  return {
    async check(name, from, to, cwd) {
      const result = await runApi(['diff', name, '--from', from, '--to', to, '--used', '--json'], cwd)

      if (result === undefined) {
        if (!isHinted && !isJson)
          warn('api', API_HINT)

        isHinted = true

        return undefined
      }

      if ('error' in result && !isJson)
        warn(`${name} ${from} -> ${to}`, `API changes not checked: ${result.error}`)

      return result
    },
  }
}

// The folder and a line per breaking change of a diff, nothing for a folder with none.
export function printApiChanges(dir: string, result: ApiResult | undefined): void {
  if (result === undefined || 'error' in result || result.untyped === true)
    return

  const breaking = result.changes.filter(each => each.breaking)

  if (breaking.length === 0)
    return

  console.log(dir)

  for (const change of breaking)
    console.log(`  breaking: ${apiChangeLine(change)}`)
}
