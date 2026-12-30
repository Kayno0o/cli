export interface Diff {
  unified: string
  added: number
  removed: number
}

const CONTEXT = 3

// Formats unified diff hunks (3 lines of context) and line counts in a single native Bun.diff pass.
export function diffTexts(path: string, before: string, after: string): Diff {
  if (before === after)
    return { unified: '', added: 0, removed: 0 }

  const hunks = Bun.diff.hunks(before, after, { context: CONTEXT })

  if (hunks.length === 0)
    return { unified: '', added: 0, removed: 0 }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`]
  let added = 0
  let removed = 0

  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)

    for (const line of hunk.lines) {
      out.push(line)

      if (line.startsWith('+'))
        added++
      else if (line.startsWith('-'))
        removed++
    }
  }

  return { unified: `${out.join('\n')}\n`, added, removed }
}
