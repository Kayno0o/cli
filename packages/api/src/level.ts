import type { Change } from './compare'

export type Level = 'major' | 'minor' | 'patch'

const MAJOR = /^(\d+)\./

// The release a set of changes calls for: a break is major (minor below 1.0, where minor is the breaking level), an addition minor, anything else patch.
export function suggestLevel(changes: Change[], version: string | undefined): Level {
  if (changes.some(change => change.breaking))
    return MAJOR.exec(version ?? '')?.[1] === '0' ? 'minor' : 'major'

  return changes.some(change => change.addition) ? 'minor' : 'patch'
}
