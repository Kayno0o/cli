import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture, tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { unused } from '../src/commands/unused'
import { extractSpecifiers, findUnused, packageNameFromSpecifier, stripComments } from '../src/unused'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function runPkg(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('unused helpers', () => {
  test('stripComments ignores comments while preserving strings', () => {
    const code = `
// import 'commented-line'
/* import 'commented-block' */
const url = 'https://example.com//keep'
import real from 'real-pkg'
`
    const stripped = stripComments(code)

    expect(stripped).not.toContain('commented-line')
    expect(stripped).not.toContain('commented-block')
    expect(stripped).toContain('https://example.com//keep')
    expect(stripped).toContain('real-pkg')
  })

  test('extractSpecifiers handles static import, export from, side-effect, dynamic import and require', () => {
    const code = `
/// <reference types="vite/client" />
import { z } from 'zod'
import type { Foo } from '@scope/types-pkg/sub'
import 'reflect-metadata'
export { bar } from 're-exported'
const dyn = await import('dynamic-pkg/entry')
const cjs = require('cjs-pkg')
const resolved = require.resolve('resolved-pkg')
// require('ignored-in-comment')
const obj = { require: (x: string) => x }
obj.require('not-a-require')
const fixture = \`import { fake } from 'inside-template-string'\`
const str = "require('inside-plain-string')"
`
    const { specifiers, referenceTypes } = extractSpecifiers(code)

    expect(referenceTypes).toEqual(['vite/client'])
    expect(specifiers).toEqual([
      'zod',
      '@scope/types-pkg/sub',
      're-exported',
      'reflect-metadata',
      'dynamic-pkg/entry',
      'cjs-pkg',
      'resolved-pkg',
    ])
  })

  test('packageNameFromSpecifier normalizes scoped/subpath packages and filters builtins and relatives', () => {
    expect(packageNameFromSpecifier('lodash/debounce')).toBe('lodash')
    expect(packageNameFromSpecifier('@scope/pkg/sub/file')).toBe('@scope/pkg')
    expect(packageNameFromSpecifier('./local')).toBeUndefined()
    expect(packageNameFromSpecifier('../parent')).toBeUndefined()
    expect(packageNameFromSpecifier('node:fs')).toBeUndefined()
    expect(packageNameFromSpecifier('fs')).toBeUndefined()
    expect(packageNameFromSpecifier('bun:test')).toBeUndefined()
    expect(packageNameFromSpecifier('#internal')).toBeUndefined()
    expect(packageNameFromSpecifier('@/utils/foo', [s => s.startsWith('@/')])).toBeUndefined()
  })
})

describe('findUnused', () => {
  test('reports unused dependencies, unused devDependencies and undeclared imports, while respecting scripts, bin, tsconfig and @types', () => {
    const dir = temp('unused-full-')

    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'bin'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'custom-cli'), { recursive: true })

    writeFileSync(join(dir, 'node_modules', 'custom-cli', 'package.json'), JSON.stringify({
      name: 'custom-cli',
      version: '1.0.0',
      bin: { mybin: './index.js' },
    }))

    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'demo-app',
      bin: { demo: './bin/cli.ts' },
      scripts: {
        build: 'tsc --noEmit && mybin run',
        lint: 'eslint src',
      },
      dependencies: {
        'zod': '^3.0.0',
        'unused-dep': '^1.0.0',
        'bin-only-dep': '^1.0.0',
        'vue-dep': '^1.0.0',
      },
      devDependencies: {
        'typescript': '^5.0.0',
        'custom-cli': '^1.0.0',
        'eslint': '^9.0.0',
        '@types/node': '^22.0.0',
        '@types/zod': '^1.0.0',
        'unused-dev': '^1.0.0',
        '@tsconfig/node20': '^20.0.0',
      },
      peerDependencies: {
        react: '^18.0.0',
      },
    }))

    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
      extends: '@tsconfig/node20/tsconfig.json',
      compilerOptions: {
        paths: { '@/*': ['./src/*'] },
      },
    }))

    writeFileSync(join(dir, 'src', 'index.ts'), `
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import React from 'react'
import { helper } from '@/helper'
import { ghost } from 'undeclared-pkg/sub'
export { readFileSync, z, React, helper, ghost }
`)

    writeFileSync(join(dir, 'src', 'App.vue'), `
<template><div>hi</div></template>
<script setup lang="ts">
import { ref } from 'vue-dep'
export { ref }
</script>
`)

    writeFileSync(join(dir, 'bin', 'cli.ts'), `
import 'bin-only-dep'
`)

    const report = findUnused(dir)

    expect(report.unusedDependencies).toEqual(['unused-dep'])
    expect(report.unusedDevDependencies).toEqual(['unused-dev'])
    expect(report.undeclared).toEqual([{ name: 'undeclared-pkg', files: ['src/index.ts'] }])

    const ignored = findUnused(dir, ['unused-*', 'undeclared-pkg'])

    expect(ignored.unusedDependencies).toEqual([])
    expect(ignored.unusedDevDependencies).toEqual([])
    expect(ignored.undeclared).toEqual([])
  })
})

describe('pkg unused CLI', () => {
  test('exits 1 on findings, 0 when clean or ignored, and supports --json', async () => {
    const dir = temp('unused-cli-')

    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'cli-test',
      dependencies: { used: '^1.0.0', stale: '^1.0.0' },
      devDependencies: { 'stale-dev': '^1.0.0' },
    }))
    writeFileSync(join(dir, 'src', 'main.ts'), `import 'used'\nimport 'phantom'\n`)

    const findings = await capture(() => unused([dir]))

    expect(findings.result).toBe(1)
    expect(findings.out).toContain('stale')
    expect(findings.out).toContain('stale-dev')
    expect(findings.out).toContain('phantom')

    const json = await capture(() => unused([dir, '--json']))

    expect(json.result).toBe(1)
    expect(JSON.parse(json.out)).toMatchObject({
      unusedDependencies: ['stale'],
      unusedDevDependencies: ['stale-dev'],
      undeclared: [{ name: 'phantom', files: ['src/main.ts'] }],
    })

    const clean = await capture(() => unused([dir, '--ignore', 'stale,stale-dev', '--ignore', 'phantom']))

    expect(clean.result).toBe(0)
    expect(clean.out).toContain('no unused or undeclared dependencies')
  })

  test('exits 2 when package.json is missing, answers --help with 0 and unknown option with 2', () => {
    const empty = temp('unused-empty-')
    // Use an isolated root check via invalid package.json inside empty dir (since temp dir under /tmp has no package.json above)
    const missing = runPkg('unused', empty)

    expect(missing.code).toBe(2)

    const help = runPkg('unused', '--help')

    expect(help.code).toBe(0)
    expect(help.out).toContain('Exit codes:')
    expect(help.out).toContain('--ignore')
    expect(help.out).toContain('--json')

    const unknown = runPkg('unused', '--no-such-option')

    expect(unknown.code).toBe(2)
  })
})
