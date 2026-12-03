import type { EditableFormat, Format } from '../formats'
import { badUsage, fail, isStdinPiped } from '@kaynooo/cli-kit'
import { detectFormatFromPath, EDITABLE_FORMATS, isEditableFormat, normalizeFormat, parseAutoStdin, parseData } from '../formats'

export const FORMAT_CHOICES = ['json', 'jsonc', 'yaml', 'yml', 'toml', 'jsonl', 'ndjson', 'csv'] as const

export const FORMAT_OPTION = {
  type: 'string',
  short: 'f',
  choices: FORMAT_CHOICES,
  description: 'input format (auto-detected from extension, default json on stdin)',
} as const

export function reading<T>(fn: () => T): T {
  try {
    return fn()
  }
  catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 1)
  }
}

export async function readTextSource(file: string | undefined, what = 'a file'): Promise<{ text: string, fromStdin: boolean }> {
  if (file === undefined || file === '-') {
    if (!isStdinPiped())
      fail(`give ${what} or pipe data on stdin`, 2)

    return { text: await Bun.stdin.text(), fromStdin: true }
  }

  const source = Bun.file(file)

  if (!await source.exists())
    fail(`no file ${file}`, 1)

  try {
    return { text: await source.text(), fromStdin: false }
  }
  catch (error) {
    fail(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
}

export async function loadStructuredInput(file: string | undefined, explicitFormat: string | undefined): Promise<{ format: Format, data: unknown }> {
  const { text, fromStdin } = await readTextSource(file)

  if (explicitFormat !== undefined) {
    const format = normalizeFormat(explicitFormat) ?? badUsage(`--format takes one of ${FORMAT_CHOICES.join(', ')}, not ${explicitFormat}`)

    return { format, data: reading(() => parseData(format, text)) }
  }

  const detected = detectFormatFromPath(file)

  if (detected !== undefined)
    return { format: detected, data: reading(() => parseData(detected, text)) }

  if (fromStdin)
    return reading(() => parseAutoStdin(text))

  return { format: 'json', data: reading(() => parseData('json', text)) }
}

export async function loadEditableFile(file: string, explicitFormat: string | undefined): Promise<{ format: EditableFormat, data: unknown, text: string }> {
  const source = Bun.file(file)

  if (!await source.exists())
    fail(`no file ${file}`, 1)

  const rawFormat = explicitFormat !== undefined
    ? normalizeFormat(explicitFormat) ?? badUsage(`--format takes one of ${EDITABLE_FORMATS.join(', ')}, not ${explicitFormat}`)
    : detectFormatFromPath(file) ?? 'json'

  if (!isEditableFormat(rawFormat))
    fail(`cannot surgically edit ${rawFormat} files (supported: ${EDITABLE_FORMATS.join(', ')})`, 2)

  let text: string

  try {
    text = await source.text()
  }
  catch (error) {
    fail(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`, 1)
  }

  return { format: rawFormat, data: reading(() => parseData(rawFormat, text)), text }
}
