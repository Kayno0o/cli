import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { expect, test } from 'bun:test'
import { usageOf } from '../src/used'

const temp = tempDirs()

function project(files: Record<string, string>): string {
  const dir = temp('api-used-')

  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }

  return dir
}

test('collects the original names of named, aliased, default and re-exported imports by entry point', async () => {
  const dir = project({
    'a.ts': 'import { load, read as get } from \'@x/lib\'\nimport type { Options } from \'@x/lib\'\n',
    'b.ts': 'import lib from \'@x/lib\'\nexport { parse as parseText } from \'@x/lib/text\'\n',
    'c.ts': 'import { other } from \'@x/lib-extra\'\nimport { thing } from \'elsewhere\'\n',
  })

  expect(await usageOf('@x/lib', dir)).toEqual(new Map<string, Set<string> | 'all'>([['.', new Set(['load', 'read', 'Options', 'default'])], ['./text', new Set(['parse'])]]))
})

test('a namespace import, an `export *` or a dynamic import keeps every export of that entry', async () => {
  const dir = project({
    'a.ts': 'import * as lib from \'@x/lib\'\n',
    'b.ts': 'export * from \'@x/lib/text\'\n',
    'c.ts': 'const lazy = await import(\'@x/lib/lazy\')\nconst old = require(\'@x/lib/old\')\n',
    'd.ts': 'import { load } from \'@x/lib\'\n',
  })

  expect(await usageOf('@x/lib', dir)).toEqual(new Map<string, Set<string> | 'all'>([['.', 'all'], ['./text', 'all'], ['./lazy', 'all'], ['./old', 'all']]))
})

test('reads the script blocks of a component and skips node_modules', async () => {
  const dir = project({
    'Page.vue': '<template><p>run `{{ x }}</p></template>\n<script setup lang="ts">\nimport { load } from \'@x/lib\'\n</script>\n',
    'node_modules/dep/index.ts': 'import { hidden } from \'@x/lib\'\n',
  })

  expect(await usageOf('@x/lib', dir)).toEqual(new Map([['.', new Set(['load'])]]))
})
