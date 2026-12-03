import { stringifyToml } from '@kaynooo/cli-kit'

export const CONVERT_FORMATS = ['json', 'yaml', 'toml'] as const

export type ConvertFormat = (typeof CONVERT_FORMATS)[number]

export function normalizeFormat(raw: string): ConvertFormat | undefined {
  const lower = raw.toLowerCase()

  if (lower === 'yml')
    return 'yaml'

  return (CONVERT_FORMATS as readonly string[]).includes(lower) ? lower as ConvertFormat : undefined
}

export function parseStructured(format: ConvertFormat, text: string): unknown {
  if (format === 'json')
    return Bun.JSONC.parse(text)

  return format === 'yaml' ? Bun.YAML.parse(text) : Bun.TOML.parse(text)
}

export function formatStructured(format: ConvertFormat, value: unknown, compact = false): string {
  if (format === 'json')
    return JSON.stringify(value, null, compact ? undefined : 2)

  return format === 'yaml' ? Bun.YAML.stringify(value, null, 2).trimEnd() : stringifyToml(value)
}
