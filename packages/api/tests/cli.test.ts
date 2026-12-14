import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()

function api(args: string[], cwd: string) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', KAYNOOO_CLI_NO_USAGE: '1' } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

function git(cwd: string, args: string[]): void {
  Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, stdout: 'ignore', stderr: 'ignore' })
}

function writePackage(dir: string, name: string, version: string, code: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: { '.': './src/index.ts' } }))
  writeFileSync(join(dir, 'src', 'index.ts'), code)
}

describe('api diff <folder>', () => {
  test('compares a package folder with its last release tag and suggests the level', () => {
    const repo = temp('api-repo-')
    const lib = join(repo, 'packages', 'lib')

    git(repo, ['init', '-q'])
    writePackage(lib, '@x/lib', '1.2.0', 'export function keep(): void {}\nexport function gone(): void {}\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])
    git(repo, ['tag', 'lib-v1.2.0'])
    writeFileSync(join(repo, 'other.txt'), 'x')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'other'])
    git(repo, ['tag', 'other-v3.0.0'])
    writePackage(lib, '@x/lib', '1.2.0', 'export function keep(): void {}\nexport function fresh(): void {}\n')

    const { code, out } = api(['diff', 'packages/lib', '--json'], repo)

    expect(code).toBe(1)
    expect(JSON.parse(out)).toEqual({
      name: '@x/lib',
      from: 'lib-v1.2.0',
      to: 'working tree',
      level: 'major',
      breaking: 1,
      changes: [
        { entry: '.', name: 'gone', kind: 'removed', breaking: true, before: '() => void', reasons: ['export removed'] },
        { entry: '.', name: 'fresh', kind: 'added', breaking: false, after: '() => void', reasons: ['export added'] },
      ],
    })
  })

  test('prints the breaking changes first and exits 0 when nothing breaks', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    writePackage(repo, 'lib', '0.3.0', 'export function run(a: string): number { return 1 }\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])
    writePackage(repo, 'lib', '0.3.0', 'export function run(a: string, b?: number): number { return 1 }\nexport const extra = 1\n')

    const { code, out } = api(['diff', '.', '--from', 'HEAD'], repo)

    expect(code).toBe(0)
    expect(out).toBe('lib HEAD -> working tree: suggests minor (1 added, 1 changed)\n  changed   run: it accepts more arguments\n  added     extra\n')
  })

  test('an older ref resolves its imports through the checkout node_modules', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'dep', 'package.json'), JSON.stringify({ name: 'dep', types: 'index.d.ts' }))
    writeFileSync(join(repo, 'node_modules', 'dep', 'index.d.ts'), 'export interface Dep { a: string }\n')
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
    writePackage(repo, 'lib', '1.0.0', 'import type { Dep } from \'dep\'\nexport function read(): Dep { return { a: \'\' } }\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])
    writePackage(repo, 'lib', '1.0.0', 'export function read(): number { return 1 }\n')

    expect(JSON.parse(api(['diff', '.', '--from', 'HEAD', '--json'], repo).out)).toMatchObject({ breaking: 1, changes: [{ name: 'read', reasons: ['returns what code reading its result does not expect'] }] })
  })

  test('a bin-only package has no API to change, a declared entry without types cannot be compared', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src', 'cli.ts'), 'console.log(1)\n')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'tool', version: '1.0.0', bin: { tool: './src/cli.ts' } }))
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])

    expect(api(['diff', '.', '--from', 'HEAD'], repo)).toMatchObject({ code: 0, out: 'tool HEAD -> working tree: no types to compare\n' })
    expect(JSON.parse(api(['diff', '.', '--from', 'HEAD', '--json'], repo).out)).toEqual({ name: 'tool', from: 'HEAD', to: 'working tree', level: 'patch', breaking: 0, untyped: true, changes: [] })

    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'tool', version: '1.0.0', main: './dist/index.js' }))
    git(repo, ['commit', '-qam', 'main'])

    expect(api(['diff', '.', '--from', 'HEAD'], repo)).toMatchObject({ code: 2, err: expect.stringContaining('tool has no types at HEAD') })
  })

  test('a change the compiler could not check is shown apart and counted', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    writePackage(repo, 'lib', '1.0.0', 'interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T }\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])
    writePackage(repo, 'lib', '1.0.0', 'interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T, w?: T }\n')

    expect(api(['diff', '.', '--from', 'HEAD'], repo)).toMatchObject({ code: 0, out: 'lib HEAD -> working tree: suggests minor (1 not checked)\n  unknown   Box: w added; could not be checked: Cannot find name \'Hidden\'.\n' })
  })

  test('an export condition naming a missing file falls through to the next one', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    writePackage(repo, 'lib', '1.0.0', 'export function run(): void {}\n')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', exports: { '.': { types: './dist/index.d.ts', import: './src/index.ts' } } }))
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'first'])
    writePackage(repo, 'lib', '1.0.0', 'export {}\n')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', exports: { '.': { types: './dist/index.d.ts', import: './src/index.ts' } } }))

    expect(JSON.parse(api(['diff', '.', '--from', 'HEAD', '--json'], repo).out)).toMatchObject({ breaking: 1, changes: [{ name: 'run', kind: 'removed' }] })
  })

  test('a path names a folder and a bare word a package, even when a folder of that name holds a package.json', () => {
    const project = temp('api-project-')

    writePackage(join(project, 'lib'), 'lib', '1.0.0', 'export const a = 1\n')

    expect(api(['diff', 'lib'], project)).toMatchObject({ code: 2, err: expect.stringContaining('lib is not installed here') })
    expect(api(['diff', './missing'], project)).toMatchObject({ code: 2, err: expect.stringContaining('./missing has no package.json') })
  })

  test('a folder with no tag asks for --from', () => {
    const repo = temp('api-repo-')

    git(repo, ['init', '-q'])
    writePackage(repo, 'lib', '1.0.0', 'export const a = 1\n')

    expect(api(['diff', '.'], repo)).toMatchObject({ code: 2, err: expect.stringContaining('has no release tag to compare with: give --from <ref>') })
  })
})

describe('api diff <name>', () => {
  test('compares the installed version with another, narrowed to what the project imports with --used', () => {
    const project = temp('api-project-')
    const next = temp('api-next-')

    writePackage(join(project, 'node_modules', '@x', 'lib'), '@x/lib', '1.0.0', 'export function keep(): void {}\nexport function gone(): void {}\n')
    writePackage(next, '@x/lib', '1.1.0', 'export function keep(): void {}\n')
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { '@x/lib': '1.0.0' } }))
    writeFileSync(join(project, 'app.ts'), 'import { keep } from \'@x/lib\'\nkeep()\n')

    const all = api(['diff', '@x/lib', '--to', `file:${next}`, '--json'], project)
    const used = api(['diff', '@x/lib', '--to', `file:${next}`, '--used', '--json'], project)

    expect(all.code).toBe(1)
    expect(JSON.parse(all.out)).toMatchObject({ from: '1.0.0', to: '1.1.0', level: 'major', breaking: 1 })
    expect(used.code).toBe(0)
    expect(JSON.parse(used.out)).toMatchObject({ level: 'patch', breaking: 0, changes: [] })
  })

  test('an exact version installed once is read from the cache after', () => {
    const project = temp('api-project-')
    const cache = temp('api-cache-')

    writePackage(join(project, 'node_modules', '@x', 'lib'), '@x/lib', '1.0.0', 'export function keep(): void {}\n')
    writePackage(join(cache, 'kaynooo-cli', 'api', '@x+lib@2.0.0', 'node_modules', '@x', 'lib'), '@x/lib', '2.0.0', 'export {}\n')

    const ran = Bun.spawnSync([process.execPath, CLI, 'diff', '@x/lib', '--to', '2.0.0', '--json'], { cwd: project, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, XDG_CACHE_HOME: cache, KAYNOOO_CLI_NO_USAGE: '1' } })

    expect(JSON.parse(ran.stdout.toString())).toMatchObject({ from: '1.0.0', to: '2.0.0', breaking: 1 })
  })

  test('a package not installed asks for --from', () => {
    expect(api(['diff', '@x/absent'], temp('api-project-'))).toMatchObject({ code: 2, err: expect.stringContaining('is not installed here: give --from <version>') })
  })
})
