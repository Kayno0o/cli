import type { Options } from '@kaynooo/cli-kit'
import { OUTPUT_OPTIONS } from '@kaynooo/cli-kit'

export interface LastSplit {
  own: string[]
  rest: string[]
}

// When `-` ("re-run the last command") is the first positional, splits out the command's own flags (both before and immediately after `-`) from the trailing arguments passed to the re-run command.
// Returns undefined when `-` is not the first positional so normal `parse(..., { trailing: true })` handles it.
export function splitLast(args: string[], ownOptions: Options): LastSplit | undefined {
  const all: Options = { ...ownOptions, ...OUTPUT_OPTIONS, help: { type: 'boolean', short: 'h' } }
  const flagType = new Map<string, 'string' | 'boolean'>()

  for (const [name, option] of Object.entries(all)) {
    const kind = option.type === 'string' ? 'string' : 'boolean'

    flagType.set(`--${name}`, kind)

    if (option.short !== undefined)
      flagType.set(`-${option.short}`, kind)

    for (const alias of option.aliases ?? [])
      flagType.set(`--${alias}`, kind)
  }

  const keyOf = (word: string) => {
    const eq = word.indexOf('=')

    return eq === -1 ? word : word.slice(0, eq)
  }
  const takesValue = (word: string) => !word.includes('=') && flagType.get(word) === 'string'
  const isKnown = (word: string) => flagType.has(keyOf(word))

  for (let i = 0; i < args.length; i++) {
    const word = args[i]!

    if (word === '--')
      return undefined

    if (word === '-') {
      const own = args.slice(0, i)
      let rest: string[] = []

      for (let k = i + 1; k < args.length; k++) {
        const next = args[k]!

        if (next === '--') {
          rest = args.slice(k + 1)

          break
        }

        if (isKnown(next)) {
          own.push(next)

          if (takesValue(next) && k + 1 < args.length)
            own.push(args[++k]!)
        }
        else {
          rest = args.slice(k)

          break
        }
      }

      return { own, rest }
    }

    if (word.startsWith('-')) {
      if (takesValue(word))
        i++

      continue
    }

    return undefined
  }

  return undefined
}
