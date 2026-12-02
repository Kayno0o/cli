import process from 'node:process'
import { isHumanTerminal } from '@kaynooo/cli-kit'

const RENAME = /^[RC]\d*$/

export interface NameStatusFile {
  status: string
  path: string
  from?: string
}

// Formats one `git diff --name-status -M` line for human output.
export function fileLine(line: string): string {
  const [letter = '', from = '', to] = line.split('\t')

  return RENAME.test(letter) ? `  ${letter[0]} ${from} -> ${to}` : `  ${letter} ${from}`
}

// Parses `git diff --name-status -M` output into structured file entries.
export function parseNameStatus(text: string): NameStatusFile[] {
  return text.split('\n').filter(Boolean).map((line) => {
    const [letter = '', from = '', to] = line.split('\t')

    return RENAME.test(letter) ? { status: letter[0] ?? letter, path: to ?? from, from } : { status: letter, path: from }
  })
}

// Prints a unified diff to stdout, piping through `view --diff` on a human terminal when installed.
export async function showDiff(patch: string): Promise<void> {
  const viewer = isHumanTerminal(process.stdout) ? Bun.which('view') : null

  if (viewer === null) {
    process.stdout.write(patch)

    return
  }

  const child = Bun.spawn([viewer, '--diff'], { stdin: new TextEncoder().encode(patch), stdout: 'inherit', stderr: 'inherit' })

  await child.exited
}
