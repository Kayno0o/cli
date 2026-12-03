import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { analyzeDead } from '../src/dead'

const temp = tempDirs()
const CLI = [new URL('../src/cli.ts', import.meta.url).pathname, 'dead']

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), text)
}

function runDead(dir: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...CLI, ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('src dead', () => {
  test('finds unreferenced files and unused exports while resolving tsconfig aliases', async () => {
    const dir = temp('dead-basic-')

    write(dir, 'tsconfig.json', `{
      // alias mapping
      "compilerOptions": {
        "paths": {
          "@/*": ["./src/*"],
        },
      },
    }`)
    write(dir, 'src/index.ts', 'import { used } from "@/utils"\nexport const entry = used()\n')
    write(dir, 'src/utils.ts', 'export const used = () => 1\nexport const deadHelper = () => 2\nexport type UnusedType = string\n')
    write(dir, 'src/orphan.ts', 'export const lonely = 42\n')

    const report = await analyzeDead(dir)

    expect(report).toEqual({
      unreferencedFiles: ['src/orphan.ts'],
      unusedExports: [{ file: 'src/utils.ts', exports: ['UnusedType', 'deadHelper'] }],
    })
  })

  test('excludes package.json entrypoints, standard entry filenames, tests, configs, d.ts and scripts/', async () => {
    const dir = temp('dead-entrypoints-')

    write(dir, 'package.json', JSON.stringify({
      main: './src/lib-main.ts',
      module: './src/lib-module.ts',
      bin: { mybin: './dist/runner.js' },
      exports: {
        '.': { import: './src/exported.ts' },
        './sub': './dist/sub.js',
      },
    }))
    write(dir, 'src/lib-main.ts', 'export const m = 1\n')
    write(dir, 'src/lib-module.ts', 'export const mod = 1\n')
    write(dir, 'src/runner.ts', 'export const run = () => {}\n')
    write(dir, 'src/exported.ts', 'export const pub = 1\n')
    write(dir, 'src/sub.ts', 'export const sub = 1\n')
    write(dir, 'src/cli.ts', 'export const cli = 1\n')
    write(dir, 'src/main.ts', 'export const main = 1\n')
    write(dir, 'src/index.ts', 'export const idx = 1\n')
    write(dir, 'src/foo.test.ts', 'export const t = 1\n')
    write(dir, 'src/foo.spec.ts', 'export const s = 1\n')
    write(dir, 'vite.config.ts', 'export default {}\n')
    write(dir, 'src/global.d.ts', 'export type GlobalThing = string\n')
    write(dir, 'tests/helper.ts', 'export const h = 1\n')
    write(dir, 'scripts/release.ts', 'export const r = 1\n')
    write(dir, 'src/truly-dead.ts', 'export const x = 1\n')

    const report = await analyzeDead(dir)

    expect(report).toEqual({
      unreferencedFiles: ['src/truly-dead.ts'],
      unusedExports: [],
    })
  })

  test('--include-index inspects barrel index files not declared in package.json', async () => {
    const dir = temp('dead-index-')

    write(dir, 'package.json', JSON.stringify({ main: './src/index.ts' }))
    write(dir, 'src/index.ts', 'export const pkgEntry = 1\n')
    write(dir, 'src/unused-barrel/index.ts', 'export const b = 1\n')

    expect((await analyzeDead(dir)).unreferencedFiles).toEqual([])
    expect((await analyzeDead(dir, { includeIndex: true })).unreferencedFiles).toEqual(['src/unused-barrel/index.ts'])
  })

  test('respects star re-exports through barrels and entrypoints', async () => {
    const dir = temp('dead-star-')

    write(dir, 'src/index.ts', 'export * from "./public-api"\n')
    write(dir, 'src/public-api.ts', 'export const a = 1\nexport const b = 2\n')
    write(dir, 'src/internal/barrel.ts', 'export * from "./leaf"\n')
    write(dir, 'src/internal/leaf.ts', 'export const usedLeaf = 1\nexport const unusedLeaf = 2\n')
    write(dir, 'src/cli.ts', 'import { usedLeaf } from "./internal/barrel"\nconsole.log(usedLeaf)\n')

    const report = await analyzeDead(dir)

    expect(report).toEqual({
      unreferencedFiles: [],
      unusedExports: [{ file: 'src/internal/leaf.ts', exports: ['unusedLeaf'] }],
    })
  })

  test('scoped path scans only that path while using the whole repo graph', async () => {
    const dir = temp('dead-scope-')

    write(dir, 'src/a/used-by-b.ts', 'export const keep = 1\n')
    write(dir, 'src/a/dead-in-a.ts', 'export const x = 1\n')
    write(dir, 'src/b/consumer.ts', 'import { keep } from "../a/used-by-b"\nexport const c = keep\n')
    write(dir, 'src/b/dead-in-b.ts', 'export const y = 1\n')

    const report = await analyzeDead(dir, { paths: ['src/a'] })

    expect(report).toEqual({
      unreferencedFiles: ['src/a/dead-in-a.ts'],
      unusedExports: [],
    })
  })

  test('CLI supports --files, --exports, --json and returns exit codes 0, 1, 2', () => {
    const dir = temp('dead-cli-')

    write(dir, 'src/cli.ts', 'import { used } from "./utils"\nconsole.log(used)\n')
    write(dir, 'src/utils.ts', 'export const used = 1\nexport const deadExp = 2\n')
    write(dir, 'src/orphan.ts', 'const x = 1\nconsole.log(x)\n')

    const both = runDead(dir, ['--json'])

    expect(both.code).toBe(1)
    expect(JSON.parse(both.out)).toEqual({
      unreferencedFiles: ['src/orphan.ts'],
      unusedExports: [{ file: 'src/utils.ts', exports: ['deadExp'] }],
    })

    const filesOnly = runDead(dir, ['--files', '--json'])

    expect(filesOnly.code).toBe(1)
    expect(JSON.parse(filesOnly.out)).toEqual({
      unreferencedFiles: ['src/orphan.ts'],
      unusedExports: [],
    })

    const exportsOnly = runDead(dir, ['--exports', '--json'])

    expect(exportsOnly.code).toBe(1)
    expect(JSON.parse(exportsOnly.out)).toEqual({
      unreferencedFiles: [],
      unusedExports: [{ file: 'src/utils.ts', exports: ['deadExp'] }],
    })

    const human = runDead(dir, [])

    expect(human.code).toBe(1)
    expect(human.out).toContain('unreferenced files (1):')
    expect(human.out).toContain('src/orphan.ts')
    expect(human.out).toContain('unused exports (1 in 1 file):')
    expect(human.out).toContain('src/utils.ts: deadExp')

    // Usage errors exit 2.
    expect(runDead(dir, ['--max-size', 'not-a-size']).code).toBe(2)
    expect(runDead(dir, ['does-not-exist']).code).toBe(2)

    // Clean repository exits 0.
    const cleanDir = temp('dead-clean-')

    write(cleanDir, 'src/cli.ts', 'import { ok } from "./ok"\nconsole.log(ok)\n')
    write(cleanDir, 'src/ok.ts', 'export const ok = true\n')

    const clean = runDead(cleanDir, ['--json'])

    expect(clean.code).toBe(0)
    expect(JSON.parse(clean.out)).toEqual({ unreferencedFiles: [], unusedExports: [] })
  })

  test('detects dead files and unused exports in PHP repos with composer.json PSR-4', async () => {
    const dir = temp('dead-php-')

    write(dir, 'composer.json', JSON.stringify({
      autoload: { 'psr-4': { 'App\\': 'src/' } },
      bin: ['bin/console.php'],
    }))
    write(dir, 'public/index.php', '<?php\nuse App\\Service;\nnew Service();\n')
    write(dir, 'bin/console.php', '<?php\necho "cli";\n')
    write(dir, 'src/Service.php', '<?php\nnamespace App;\nclass Service {}\nfunction deadHelper(): void {}\n')
    write(dir, 'src/Orphan.php', '<?php\nnamespace App;\nclass Orphan {}\n')
    write(dir, 'tests/ServiceTest.php', '<?php\nclass ServiceTest {}\n')

    const report = await analyzeDead(dir)

    expect(report).toEqual({
      unreferencedFiles: ['src/Orphan.php'],
      unusedExports: [{ file: 'src/Service.php', exports: ['deadHelper'] }],
    })
  })

  test('detects dead files and unused exports in Python repos while excluding Python entrypoints', async () => {
    const dir = temp('dead-python-')

    write(dir, 'pkg/__init__.py', 'from .used import active_fn\n')
    write(dir, 'pkg/__main__.py', 'from .used import active_fn\nactive_fn()\n')
    write(dir, 'pkg/used.py', 'def active_fn():\n    return 1\n\ndef _internal():\n    return 2\n\ndef stale_fn():\n    return 3\n')
    write(dir, 'pkg/orphan.py', 'class Forgotten:\n    pass\n')
    write(dir, 'pkg/test_used.py', 'def test_ok():\n    pass\n')
    write(dir, 'conftest.py', 'def fixture():\n    pass\n')

    const report = await analyzeDead(dir)

    expect(report).toEqual({
      unreferencedFiles: ['pkg/orphan.py'],
      unusedExports: [{ file: 'pkg/used.py', exports: ['stale_fn'] }],
    })

    // --include-index checks __init__.py too.
    const withInit = await analyzeDead(dir, { includeIndex: true })

    expect(withInit.unreferencedFiles).toContain('pkg/__init__.py')
  })
})
