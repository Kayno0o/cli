import { stripAnsi } from '@kaynooo/cli-kit'
import { describe, expect, test } from 'bun:test'
import { looksLikeDiff, renderDiff } from '../src/diff'
import { themeFor } from '../src/theme'

const colour = themeFor({ isTTY: true }, {})
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\nindex e01ae4d..ad34e3f 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@ function f()\n keep\n--- a comment line\n+++ not a header\n\\ No newline at end of file\n'

describe('looksLikeDiff', () => {
  test('recognises a diff, a log with patches and a hunk by the first line', () => {
    expect(looksLikeDiff(DIFF)).toBe(true)
    expect(looksLikeDiff('\ncommit 2e46285273c24709d60857703e5d8e603bebda1a\nAuthor: a')).toBe(true)
    expect(looksLikeDiff('@@ -1 +1 @@\n-a\n+b')).toBe(true)
    expect(looksLikeDiff('\u001B[1mdiff --git a/x b/x\u001B[m')).toBe(true)
    expect(looksLikeDiff('# Title\n\ntext')).toBe(false)
  })
})

describe('renderDiff', () => {
  test('keeps every line, whatever the colour', () => {
    expect(Bun.stripANSI(renderDiff(DIFF, colour))).toBe(DIFF.replace('diff --git a/src/a.ts b/src/a.ts', 'diff src/a.ts'))
  })

  test('drops git\'s colour codes and CRLF endings, and shows the other control characters and escapes', () => {
    const out = renderDiff('--- a/x\r\n+++ b/x\r\n@@ -1 +1 @@\r\n-\u001B[31mold\u001B[m\u0007\r\n+new\u0008\u009B2J\r\u001B[2K\u001B]0;t\u0007\r\n', colour)

    expect(Bun.stripANSI(out)).toBe('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old^G\n+new^HM-^[2J^M^[[2K^[]0;t^G\n')
  })

  test('colours added and removed lines, and tells a hunk\'s `---` content from a file header', () => {
    const lines = renderDiff(DIFF, colour).split('\n')

    expect(lines[2]).toBe('\u001B[38;5;248m--- a/src/a.ts\u001B[39m')
    expect(lines[5]).toBe(' keep')
    expect(lines[6]).toBe('\u001B[31m--- a comment line\u001B[39m')
    expect(lines[7]).toBe('\u001B[32m+++ not a header\u001B[39m')
    expect(lines[8]).toContain('\u001B[38;5;248m')
  })

  test('colours a hunk range apart from the context after it, and a commit id', () => {
    expect(renderDiff('@@ -1 +1 @@ ctx\n-a\n+b\n', colour).split('\n').at(0)).toBe('\u001B[38;5;117m@@ -1 +1 @@\u001B[39m\u001B[38;5;248m ctx\u001B[39m')
    expect(renderDiff('commit abcdef1234\n', colour)).toBe('\u001B[38;5;248mcommit \u001B[39m\u001B[38;5;223mabcdef1234\u001B[39m\u001B[38;5;248m\u001B[39m\n')
  })

  test('counts a hunk without a length as one line', () => {
    expect(renderDiff('@@ -3 +3 @@\n-a\n+b\n--- next', colour).split('\n')[3]).toBe('\u001B[38;5;248m--- next\u001B[39m')
  })
})

describe('a miscounted hunk', () => {
  test('resyncs on the next header', () => {
    const out = stripAnsi(renderDiff('@@ -1,5 +1,5 @@\n-a\n+b\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n', colour))

    expect(out).toContain('diff x')
  })
})

describe('renderDiff emphasis and highlighting', () => {
  const EDIT = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const total = price + tax\n+const total = price + fee\n'
  const plain = themeFor({ isTTY: false }, {})

  test('reverses the changed words of a paired -/+ line, keeping the line colour around them', () => {
    const [removed, added] = renderDiff(EDIT, colour).split('\n').slice(4)

    expect(removed).toContain('\u001B[7m\u001B[31mtax\u001B[39m\u001B[27m')
    expect(added).toContain('\u001B[7m\u001B[32mfee\u001B[39m\u001B[27m')
    expect(Bun.stripANSI(removed!)).toBe('-const total = price + tax')
  })

  test('leaves unrelated lines and a lone removal without emphasis', () => {
    expect(renderDiff('@@ -1 +1 @@\n-alpha\n+beta\n', colour)).not.toContain('\u001B[7m')
    expect(renderDiff('@@ -1,2 +1 @@\n-gone\n-more\n x\n', colour)).not.toContain('\u001B[7m')
  })

  test('highlights the code by the file extension and keeps the line colour on the rest', () => {
    const removed = renderDiff(EDIT, colour).split('\n')[4]!

    expect(removed).toContain('\u001B[35mconst\u001B[0m')
    expect(removed).toContain('\u001B[31m total = price + ')
    expect(renderDiff(EDIT.replaceAll('a.ts', 'a.txt'), colour)).not.toContain('\u001B[35m')
  })

  test('draws the same text without colour', () => {
    expect(renderDiff(EDIT, plain)).toBe(EDIT.replace('diff --git a/a.ts b/a.ts', 'diff a.ts'))
  })
})
