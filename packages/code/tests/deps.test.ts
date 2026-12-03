import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { analyzeDeps, findCyclesFrom, parseJsonc, resolveLocal, TsConfigResolver } from '../src/deps'

const temp = tempDirs()
const CLI = [new URL('../src/cli.ts', import.meta.url).pathname, 'deps']

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), text)
}

function runDeps(dir: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...CLI, ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('parseJsonc', () => {
  test('strips line comments, block comments and trailing commas while preserving strings', () => {
    const raw = `{
      // single-line comment
      "compilerOptions": {
        /* block
           comment */
        "baseUrl": ".",
        "paths": {
          "@/*": ["./src/*", /* inline */ ],
          "url": ["https://example.com//keep, }"],
        }, // trailing comma before brace
      },
    }`

    expect(parseJsonc(raw)).toEqual({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['./src/*'],
          'url': ['https://example.com//keep, }'],
        },
      },
    })
  })
})

describe('tsconfig alias resolution', () => {
  test('resolves paths wildcards, exact aliases, index barrels, .js-to-.ts and JSONC comments', async () => {
    const dir = temp('deps-paths-')

    write(dir, 'tsconfig.json', `{
      // JSONC tsconfig with trailing commas
      "compilerOptions": {
        "paths": {
          "@/*": ["./src/*"],
          "~/*": ["./src/shared/*", "./src/fallback/*"],
          "@config": ["./src/config.ts"],
        },
      },
    }`)
    write(dir, 'src/config.ts', 'export const PORT = 3000\n')
    write(dir, 'src/utils/index.ts', 'export const sum = (a: number, b: number) => a + b\n')
    write(dir, 'src/utils/format.ts', 'export const fmt = (n: number) => String(n)\nexport const unusedFmt = () => ""\n')
    write(dir, 'src/fallback/logger.ts', 'export const log = (msg: string) => msg\n')
    write(dir, 'src/types.ts', 'export interface User {\n  id: string\n}\n')
    write(dir, 'src/app/entry.ts', [
      'import { PORT } from "@config"',
      'import { sum } from "@/utils"',
      'import { fmt } from "@/utils/format.js"',
      'import { log } from "~/logger"',
      'import type {',
      '  User,',
      '} from "@/types"',
      'import { join } from "node:path"',
      'export const run = (u: User) => log(fmt(sum(PORT, u.id.length)) + join("a", "b"))',
    ].join('\n'))

    const [entryReport, utilsIndexReport, formatReport] = await analyzeDeps(
      ['src/app/entry.ts', 'src/utils/index.ts', 'src/utils/format.ts'],
      dir,
    )

    expect(entryReport?.imports).toEqual([
      'src/config.ts',
      'src/fallback/logger.ts',
      'src/types.ts',
      'src/utils/format.ts',
      'src/utils/index.ts',
    ])
    expect(utilsIndexReport?.importers).toEqual(['src/app/entry.ts'])
    expect(formatReport?.importers).toEqual(['src/app/entry.ts'])
    expect(formatReport?.unusedExports).toEqual(['unusedFmt'])
  })

  test('resolves bare baseUrl imports and keeps relative directory index imports working', async () => {
    const dir = temp('deps-baseurl-')

    write(dir, 'tsconfig.json', JSON.stringify({
      compilerOptions: {
        baseUrl: './src',
      },
    }))
    write(dir, 'src/lib/math.ts', 'export const add = (a: number, b: number) => a + b\n')
    write(dir, 'src/helpers/index.ts', 'export const id = <T>(x: T) => x\n')
    write(dir, 'src/app.ts', 'import { add } from "lib/math"\nimport { id } from "./helpers"\nexport const out = id(add(1, 2))\n')

    const [report] = await analyzeDeps(['src/app.ts'], dir)

    expect(report?.imports).toEqual(['src/helpers/index.ts', 'src/lib/math.ts'])
  })

  test('follows local extends chains (string and array) and guards against cycles', () => {
    const dir = temp('deps-extends-')

    write(dir, 'tsconfig.base.json', `{
      /* shared aliases */
      "compilerOptions": {
        "paths": {
          "@shared/*": ["./shared/*"],
          "@override/*": ["./shared/old/*"],
        },
      },
    }`)
    write(dir, 'packages/web/tsconfig.extra.json', `{
      "compilerOptions": {
        "paths": {
          "@extra/*": ["./extra/*"],
        },
      },
    }`)
    write(dir, 'packages/web/tsconfig.json', `{
      "extends": ["../../tsconfig.base", "./tsconfig.extra.json", "@nonexistent/pkg/tsconfig.json"],
      "compilerOptions": {
        "paths": {
          "@override/*": ["./src/new/*"],
          "@/*": ["./src/*"],
        },
      },
    }`)
    write(dir, 'shared/util.ts', 'export const u = 1\n')
    write(dir, 'shared/old/item.ts', 'export const oldItem = 1\n')
    write(dir, 'packages/web/extra/feat.ts', 'export const feat = 1\n')
    write(dir, 'packages/web/src/new/item.ts', 'export const newItem = 2\n')
    write(dir, 'packages/web/src/comp.ts', 'export const comp = 3\n')
    write(dir, 'packages/web/src/pages/home.ts', '')

    const resolver = new TsConfigResolver()

    expect(resolveLocal('packages/web/src/pages/home.ts', '@shared/util', dir, resolver)).toBe('shared/util.ts')
    expect(resolveLocal('packages/web/src/pages/home.ts', '@extra/feat', dir, resolver)).toBe('packages/web/extra/feat.ts')
    expect(resolveLocal('packages/web/src/pages/home.ts', '@override/item', dir, resolver)).toBe('packages/web/src/new/item.ts')
    expect(resolveLocal('packages/web/src/pages/home.ts', '@/comp', dir, resolver)).toBe('packages/web/src/comp.ts')
    expect(resolveLocal('packages/web/src/pages/home.ts', 'external-pkg', dir, resolver)).toBeUndefined()

    // Cyclic extends must not hang.
    const cycleDir = temp('deps-extends-cycle-')

    write(cycleDir, 'tsconfig.json', '{ "extends": "./tsconfig.a.json" }')
    write(cycleDir, 'tsconfig.a.json', '{ "extends": "./tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }')
    write(cycleDir, 'src/a.ts', 'export const a = 1\n')
    write(cycleDir, 'src/b.ts', '')

    expect(resolveLocal('src/b.ts', '@/a', cycleDir)).toBe('src/a.ts')
  })

  test('src deps CLI detects cycles and importers through tsconfig aliases', () => {
    const dir = temp('deps-cli-')

    write(dir, 'tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }')
    write(dir, 'src/a.ts', 'import { b } from "@/b"\nexport const a = () => b\n')
    write(dir, 'src/b.ts', 'import { a } from "@/a"\nexport const b = () => a\n')

    const res = runDeps(dir, ['src/a.ts', '--json'])

    expect(res.code).toBe(0)
    expect(JSON.parse(res.out)).toEqual({
      file: 'src/a.ts',
      imports: ['src/b.ts'],
      importers: ['src/b.ts'],
      cycles: [['src/a.ts', 'src/b.ts', 'src/a.ts']],
      unusedExports: [],
    })
  })
})

describe('cycle detection', () => {
  test('finds distinct cycles sharing intermediate nodes', async () => {
    const dir = temp('deps-shared-cycles-')

    write(dir, 'src/a.ts', 'import { b } from "./b"\nimport { c } from "./c"\nexport const a = () => b() + c()\n')
    write(dir, 'src/b.ts', 'import { d } from "./d"\nexport const b = () => d()\n')
    write(dir, 'src/c.ts', 'import { d } from "./d"\nexport const c = () => d()\n')
    write(dir, 'src/d.ts', 'import { a } from "./a"\nexport const d = () => a()\n')

    const [report] = await analyzeDeps(['src/a.ts'], dir)

    expect(report?.cycles).toEqual([
      ['src/a.ts', 'src/b.ts', 'src/d.ts', 'src/a.ts'],
      ['src/a.ts', 'src/c.ts', 'src/d.ts', 'src/a.ts'],
    ])
  })

  test('unblocks transitively blocked nodes when an alternate path finds a cycle', () => {
    const graph = new Map<string, string[]>([
      ['a', ['b', 'c']],
      ['b', ['c', 'e']],
      ['c', ['d']],
      ['d', ['b']],
      ['e', ['a']],
    ])

    expect(findCyclesFrom('a', graph)).toEqual([
      ['a', 'b', 'e', 'a'],
      ['a', 'c', 'd', 'b', 'e', 'a'],
    ])
  })
})

describe('PHP dependency graph', () => {
  test('resolves PSR-4 namespaces via composer.json, grouped uses, same-namespace siblings, cycles and unused exports', async () => {
    const dir = temp('deps-php-')

    write(dir, 'composer.json', JSON.stringify({
      'autoload': {
        'psr-4': {
          'App\\': 'src/',
        },
      },
      'autoload-dev': {
        'psr-4': {
          'Tests\\': 'tests/',
        },
      },
    }))
    write(dir, 'src/Contracts/Notifier.php', [
      '<?php',
      'namespace App\\Contracts;',
      'interface Notifier {',
      '  public function send(string $msg): void;',
      '}',
    ].join('\n'))
    write(dir, 'src/Models/Status.php', [
      '<?php',
      'namespace App\\Models;',
      'enum Status: string { case Active = "active"; }',
    ].join('\n'))
    write(dir, 'src/Services/Mailer.php', [
      '<?php',
      'namespace App\\Services;',
      'use App\\Contracts\\Notifier;',
      'class Mailer implements Notifier {',
      '  public function send(string $msg): void {}',
      '}',
      'function formatAddress(string $a): string { return $a; }',
      'function unusedMailerHelper(): void {}',
    ].join('\n'))
    write(dir, 'src/Services/UserService.php', [
      '<?php',
      'namespace App\\Services;',
      'use App\\Models\\{Status};',
      'use function App\\Services\\formatAddress;',
      'final class UserService {',
      '  public function greet(): void {',
      '    $m = new Mailer();',
      '    $m->send(formatAddress("a@b.c") . Status::Active->value);',
      '  }',
      '}',
    ].join('\n'))
    write(dir, 'src/CycleA.php', [
      '<?php',
      'namespace App;',
      'use App\\CycleB;',
      'class CycleA { public function b(): CycleB { return new CycleB(); } }',
    ].join('\n'))
    write(dir, 'src/CycleB.php', [
      '<?php',
      'namespace App;',
      'use App\\CycleA;',
      'class CycleB { public function a(): CycleA { return new CycleA(); } }',
    ].join('\n'))

    const [serviceReport, mailerReport, cycleReport] = await analyzeDeps(
      ['src/Services/UserService.php', 'src/Services/Mailer.php', 'src/CycleA.php'],
      dir,
    )

    expect(serviceReport?.imports).toEqual(['src/Models/Status.php', 'src/Services/Mailer.php'])
    expect(mailerReport?.imports).toEqual(['src/Contracts/Notifier.php'])
    expect(mailerReport?.importers).toEqual(['src/Services/UserService.php'])
    expect(mailerReport?.unusedExports).toEqual(['unusedMailerHelper'])
    expect(cycleReport?.cycles).toEqual([['src/CycleA.php', 'src/CycleB.php', 'src/CycleA.php']])
  })
})

describe('Python dependency graph', () => {
  test('resolves absolute, src/ layout, relative and multiline imports, cycles and unused exports', async () => {
    const dir = temp('deps-python-')

    write(dir, 'pyproject.toml', '[project]\nname = "demo"\n')
    write(dir, 'src/pkg/__init__.py', 'from .core import run\n')
    write(dir, 'src/pkg/utils.py', [
      'def used_helper(x):',
      '    return x + 1',
      '',
      'def _private_helper():',
      '    return 0',
      '',
      'async def unused_async_helper():',
      '    return 2',
      '',
      'class UnusedClass:',
      '    pass',
    ].join('\n'))
    write(dir, 'src/pkg/core.py', [
      'import os',
      'from .utils import (',
      '    used_helper,',
      ')',
      'from pkg.cycle_a import alpha',
      '',
      'def run():',
      '    return used_helper(alpha())',
    ].join('\n'))
    write(dir, 'src/pkg/cycle_a.py', 'from .cycle_b import beta\n\ndef alpha():\n    return beta()\n')
    write(dir, 'src/pkg/cycle_b.py', 'from .cycle_a import alpha\n\ndef beta():\n    return alpha()\n')

    const [coreReport, utilsReport, cycleReport] = await analyzeDeps(
      ['src/pkg/core.py', 'src/pkg/utils.py', 'src/pkg/cycle_a.py'],
      dir,
    )

    expect(coreReport?.imports).toEqual(['src/pkg/cycle_a.py', 'src/pkg/utils.py'])
    expect(coreReport?.importers).toEqual(['src/pkg/__init__.py'])
    expect(utilsReport?.importers).toEqual(['src/pkg/core.py'])
    expect(utilsReport?.unusedExports).toEqual(['UnusedClass', 'unused_async_helper'])
    expect(cycleReport?.cycles).toEqual([['src/pkg/cycle_a.py', 'src/pkg/cycle_b.py', 'src/pkg/cycle_a.py']])
  })
})
