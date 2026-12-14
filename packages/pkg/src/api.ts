import process from 'node:process'
import { runCommand, warn } from '@kaynooo/cli-kit'

export interface ApiChange {
  entry: string
  name: string
  kind: 'removed' | 'added' | 'changed'
  breaking: boolean
  before?: string
  after?: string
  reasons: string[]
}

export interface ApiDiff {
  name: string
  from: string
  to: string
  level: 'major' | 'minor' | 'patch'
  breaking: number
  changes: ApiChange[]
}

// What `api diff` made of one folder: the diff, or why it could not be checked.
export type ApiResult = ApiDiff | { error: string }

const HINT = 'api bin not found, API changes not checked: bun install -g @kaynooo/cli-api'

export interface ApiChecker {
  check: (name: string, from: string, to: string, cwd: string) => Promise<ApiResult | undefined>
}

// Runs `api diff` in a consuming folder when the bin is installed; the missing bin is said once, in a text run only, a failed check is a warning.
export function apiChecker(isJson: boolean): ApiChecker {
  let isHinted = false

  return {
    async check(name, from, to, cwd) {
      const bin = Bun.which('api', { PATH: process.env.PATH ?? '' })

      if (bin === null) {
        if (!isHinted && !isJson)
          warn('api', HINT)

        isHinted = true

        return undefined
      }

      const ran = await runCommand([bin, 'diff', name, '--from', from, '--to', to, '--used', '--json'], { cwd })

      if (ran.code === 0 || ran.code === 1) {
        try {
          return JSON.parse(ran.stdout) as ApiDiff
        }
        catch {}
      }

      const last = ran.text.trim().split('\n').at(-1) ?? ''
      const error = last === '' ? `api exited ${ran.code}` : last

      if (!isJson)
        warn(`${name} ${from} -> ${to}`, `API changes not checked: ${error}`)

      return { error }
    },
  }
}

// The folder and a line per breaking change of a diff, nothing for a folder with none.
export function printApiChanges(dir: string, result: ApiResult | undefined): void {
  if (result === undefined || 'error' in result)
    return

  const breaking = result.changes.filter(each => each.breaking)

  if (breaking.length === 0)
    return

  console.log(dir)

  for (const change of breaking)
    console.log(`  breaking: ${change.name} ${change.reasons.join('; ')}`)
}
