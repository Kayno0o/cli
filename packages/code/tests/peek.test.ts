import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { beforeEach, describe, expect, test } from 'bun:test'
import { definitions, locations, outline, spansAround } from '../src/source'

const temp = tempDirs()

const CLI = [new URL('../src/cli.ts', import.meta.url).pathname, 'peek']

const SOURCE = `import { x } from './x'

// Adds one, as the tests want.
export function addOne(value: number): number {
  const text = '}'

  return value + 1
}

export const LIMIT = 5

export type Pair = {
  from: string
  to: string
}

export class Counter {
  private count = 0

  increment(by = 1): void {
    if (by > 0) {
      this.count += addOne(by) - 1
    }
  }

  get value(): number {
    return this.count
  }
}
`

let dir = ''

function peek(...args: string[]) {
  return piped(undefined, ...args)
}

// peek with `input` on stdin, or /dev/null when there is none.
function piped(input: string | undefined, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...CLI, ...args], { cwd: dir, stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe' })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

beforeEach(() => {
  dir = temp('peek-')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/a.ts'), SOURCE)
  writeFileSync(join(dir, 'src/b.ts'), 'import { addOne } from \'./a\'\n\nconsole.log(addOne(2))\n')
  writeFileSync(join(dir, 'README.md'), '# Title\n\ntext\n\n## Usage\n')
})

describe('definitions', () => {
  test('spans a declaration with its comment, a brace inside a string kept out of the count', () => {
    expect(definitions(SOURCE, 'a.ts', 'addOne')).toEqual([{ path: 'a.ts', from: 3, to: 8 }])
    expect(definitions(SOURCE, 'a.ts', 'LIMIT')).toEqual([{ path: 'a.ts', from: 10, to: 10 }])
    expect(definitions(SOURCE, 'a.ts', 'Pair')).toEqual([{ path: 'a.ts', from: 12, to: 15 }])
    expect(definitions(SOURCE, 'a.ts', 'increment')).toEqual([{ path: 'a.ts', from: 20, to: 24 }])
  })

  test('takes a Python body by its indentation', () => {
    expect(definitions('def a():\n    return 1\n\n    # still a\n\ndef b():\n    pass\n', 'x.py', 'a')).toEqual([{ path: 'x.py', from: 1, to: 4 }])
  })
})

describe('locations piped in', () => {
  test('reads the path:line opening a line of errs, rg -n, a linter or tsc, and nothing else', () => {
    const text = [
      'src/a.ts:12:3: Unsafe argument (ts/no-unsafe-argument)',
      './src/b.ts:3:console.log(addOne(2))',
      'src/a.ts(30,5): error TS2345: Argument of type',
      '\u001B[35msrc/a.ts\u001B[0m:4:export function addOne',
      'error: 2 problems',
      'see https://example.com:8080/x',
      '  12 |     const x = 1',
    ].join('\n')

    expect([...locations(text)]).toEqual([['src/a.ts', [12, 30, 4]], ['src/b.ts', [3]]])
  })

  test('merges the spans of close lines and leaves out a line past the end', () => {
    expect(spansAround('a.ts', 30, [12, 4, 30, 14, 99], 2)).toEqual([{ path: 'a.ts', from: 2, to: 6 }, { path: 'a.ts', from: 10, to: 16 }, { path: 'a.ts', from: 28, to: 30 }])
  })

  test('peek prints the lines around each location piped in, skipping paths it cannot read', () => {
    const result = piped('src/b.ts:3:1: error\nsrc/a.ts:7:3: warning\nmissing.ts:4:2: gone\n', '-C', '1')

    expect(result.code).toBe(0)
    expect(result.out).toBe('src/b.ts:2-3\n2  \n3  console.log(addOne(2))\n\nsrc/a.ts:6-8\n6  \n7    return value + 1\n8  }\n')
  })

  test('peek exits 1 when nothing piped in names a readable file, and -C stays refused alone', () => {
    expect(piped('all good\n').code).toBe(1)
    expect(peek('-C', '2').code).toBe(2)
  })
})

describe('outline', () => {
  test('lists the declarations and the members of a class', () => {
    expect(outline(SOURCE, 'a.ts').map(entry => [entry.line, entry.depth, entry.text])).toEqual([
      [4, 0, 'export function addOne(value: number): number'],
      [10, 0, 'export const LIMIT = 5'],
      [12, 0, 'export type Pair = {'.replace(' {', '')],
      [17, 0, 'export class Counter'],
      [20, 1, 'increment(by = 1): void'],
      [26, 1, 'get value(): number'],
    ])
  })
})

describe('peek', () => {
  test('prints several spans with their line numbers', () => {
    expect(peek('src/a.ts:4-5', 'src/b.ts:3', 'README.md')).toEqual({ code: 0, out: 'src/a.ts:4-5\n4  export function addOne(value: number): number {\n5    const text = \'}\'\n\nsrc/b.ts:3-3\n3  console.log(addOne(2))\n\nREADME.md:1-5\n1  # Title\n2  \n3  text\n4  \n5  ## Usage\n', err: '' })
  })

  test('prints a definition, the usages and an outline', () => {
    expect(peek('--def', 'value').out).toBe('src/a.ts:26-28\n26    get value(): number {\n27      return this.count\n28    }\n')
    expect(peek('--refs', 'addOne').out).toBe('src/a.ts\n 4  export function addOne(value: number): number {\n22  this.count += addOne(by) - 1\n\nsrc/b.ts\n1  import { addOne } from \'./a\'\n3  console.log(addOne(2))\n')
    expect(peek('--outline', 'README.md').out).toBe('README.md\n1  # Title\n5    ## Usage\n')
  })

  test('prints several definitions in one call', () => {
    expect(peek('--def', 'value', '--def', 'LIMIT').out).toBe('src/a.ts:26-28\n26    get value(): number {\n27      return this.count\n28    }\n\nsrc/a.ts:10-10\n10  export const LIMIT = 5\n')
    expect(peek('--def', 'value', '--def', 'nothing')).toMatchObject({ code: 1, err: expect.stringContaining('nothing') })
  })

  test('--refs --defs-first prints the declarations before the lines naming the symbol', () => {
    expect(peek('--refs', 'addOne', '--defs-first', 'src').out).toStartWith('src/a.ts:3-8\n')
    expect(peek('--refs', 'addOne', '--defs-first', 'src').out).toContain('\n\nsrc/a.ts\n 4  export function addOne')
    expect(peek('--def', 'a', '--defs-first').code).toBe(2)
    const json = JSON.parse(peek('--refs', 'addOne', '--defs-first', '--json').out) as { definitions: unknown[], references: unknown[] }

    expect(json.definitions[0]).toMatchObject({ path: 'src/a.ts', from: 3 })
    expect(json.references[0]).toEqual({ path: 'src/a.ts', line: 4, text: 'export function addOne(value: number): number {' })
  })

  test('--refs --defs-first falls back to showing references when no local declaration exists', () => {
    const srcCli = new URL('../src/cli.ts', import.meta.url).pathname
    const runSrc = (...args: string[]) => {
      const res = Bun.spawnSync([process.execPath, srcCli, ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })

      return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() }
    }

    // `src/b.ts` references `addOne` without declaring it locally.
    const refsRes = runSrc('refs', 'addOne', '--defs-first', 'src/b.ts')

    expect(refsRes.code).toBe(0)
    expect(refsRes.out).toBe('src/b.ts\n1  import { addOne } from \'./a\'\n3  console.log(addOne(2))\n')

    const refsJson = runSrc('refs', 'addOne', '--defs-first', '--json', 'src/b.ts')

    expect(refsJson.code).toBe(0)
    expect(JSON.parse(refsJson.out)).toEqual({
      definitions: [],
      references: [
        { path: 'src/b.ts', line: 1, text: 'import { addOne } from \'./a\'' },
        { path: 'src/b.ts', line: 3, text: 'console.log(addOne(2))' },
      ],
    })

    // Same via `src peek --refs --defs-first` for an external symbol (`console`).
    const peekRes = peek('--refs', 'console', '--defs-first')

    expect(peekRes.code).toBe(0)
    expect(peekRes.out).toContain('console.log(addOne(2))')
  })

  test('src around reports invalid regex against around, not --around', () => {
    const srcCli = new URL('../src/cli.ts', import.meta.url).pathname
    const res = Bun.spawnSync([process.execPath, srcCli, 'around', '[unclosed'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    const err = res.stderr.toString()

    expect(res.exitCode).toBe(2)
    expect(err).toContain('around is no valid regular expression')
    expect(err).not.toContain('--around')
  })

  test('--around cuts to --limit spans and counts the rest', () => {
    const out = peek('--around', 'count', '-C', '0', '--limit', '2', 'src/a.ts').out

    expect(out).toEndWith('\n1 more, rerun with --full\n')
    expect(out.match(/^src\/a\.ts:/gm)).toHaveLength(2)
    expect(peek('--around', 'count', '-C', '0', '--full', 'src/a.ts').out).not.toContain('more')
  })

  test('prints the lines around a pattern, merging close matches', () => {
    expect(peek('--around', 'count', '-C', '1', 'src/a.ts').out).toBe('src/a.ts:17-19\n17  export class Counter {\n18    private count = 0\n19  \n\nsrc/a.ts:21-23\n21      if (by > 0) {\n22        this.count += addOne(by) - 1\n23      }\n\nsrc/a.ts:26-28\n26    get value(): number {\n27      return this.count\n28    }\n')
    expect(peek('--around', 'count', '-C', '2', 'src/a.ts').out).toStartWith('src/a.ts:16-29\n')
  })

  test('exits 1 on nothing found and 2 on a usage error', () => {
    expect(peek('--def', 'nothing').code).toBe(1)
    expect(peek('--def', 'a', '--refs', 'b').code).toBe(2)
    expect(peek('src/a.ts:9-3').code).toBe(2)
    expect(peek('missing.ts').code).toBe(1)
  })

  test('reads paths inside and outside the repository without a repo-root jail', () => {
    const outside = temp('peek-outside-')
    const outsideFile = join(outside, 'note.txt')

    writeFileSync(outsideFile, 'hello outside\n')
    expect(peek(`${realpathSync(dir)}/src/b.ts:3`).out).toContain('3  console.log(addOne(2))')
    expect(peek(`${outsideFile}:1`).out).toContain('1  hello outside')
    expect(peek(relative(dir, outsideFile)).code).toBe(0)
  })

  test('a span starting past the end of the file exits 1, and --around on the last line shows no phantom line', () => {
    expect(peek('src/b.ts:500-600')).toMatchObject({ code: 1, out: '' })
    expect(peek('src/b.ts:500-600').err).toContain('has 3 lines')
    expect(peek('--around', 'console', '-C', '2', 'src/b.ts').out).toStartWith('src/b.ts:1-3\n')
  })

  test('prints JSON in every mode, and its failures as JSON', () => {
    expect(JSON.parse(peek('src/b.ts:3', '--json').out)).toEqual([{ path: 'src/b.ts', from: 3, to: 3, lines: ['console.log(addOne(2))'] }])
    expect(JSON.parse(peek('--def', 'LIMIT', '--json').out)).toEqual([{ path: 'src/a.ts', from: 10, to: 10, lines: ['export const LIMIT = 5'] }])
    expect(peek('--refs', 'addOne', '--limit', '2').out).toBe('src/a.ts\n 4  export function addOne(value: number): number {\n22  this.count += addOne(by) - 1\n2 more, rerun with --full\n')
    expect(peek('--refs', 'addOne', '--limit', '2', '--full').code).toBe(2)
    expect(peek('--refs', 'addOne', '--full').out).not.toContain('more')
    expect(JSON.parse(peek('--refs', 'addOne', 'src/b.ts', '--json').out)).toEqual([{ path: 'src/b.ts', line: 1, text: 'import { addOne } from \'./a\'' }, { path: 'src/b.ts', line: 3, text: 'console.log(addOne(2))' }])
    expect(JSON.parse(peek('--outline', 'README.md', '--json').out)).toEqual([{ path: 'README.md', line: 1, depth: 0, text: '# Title' }, { path: 'README.md', line: 5, depth: 1, text: '## Usage' }])
    expect((JSON.parse(peek('--around', 'private', '-C', '0', '--json').out) as unknown[]).length).toBe(1)
    expect(peek('--def', 'nothing', '--json')).toEqual({ code: 1, out: '', err: '{"error":"no declaration of nothing found","code":1,"command":"src peek"}\n' })
  })
})

describe('declarations in other languages', () => {
  const find = (source: string, path: string, name: string) => definitions(source, path, name).map(span => span.from)

  test('reads a Rust function whose lifetimes leave an odd number of quotes', () => {
    expect(definitions('fn first<\'a>(x: &\'a str) -> &\'a str {\n    x\n}\n', 'd.rs', 'first')).toEqual([{ path: 'd.rs', from: 1, to: 3 }])
    expect(definitions('fn brace() -> char {\n    let c = \'{\';\n    c\n}\n', 'd.rs', 'brace')).toEqual([{ path: 'd.rs', from: 1, to: 4 }])
  })

  test('reads a Rust block comment nested in another to its last */, a JS one to its first', () => {
    expect(definitions('fn a() {\n    /* x /* y */ } */\n    1\n}\n', 'd.rs', 'a')).toEqual([{ path: 'd.rs', from: 1, to: 4 }])
    expect(definitions('fn a() {\n    /* x\n /* y */ { */\n    1\n}\n', 'd.rs', 'a')).toEqual([{ path: 'd.rs', from: 1, to: 5 }])
    expect(definitions('function a() {\n  /* x /* y */ }\n}\n', 'd.ts', 'a')).toEqual([{ path: 'd.ts', from: 1, to: 2 }])
  })

  test('reads members of classes and object literals, not calls among statements', () => {
    expect(definitions('export function load(a) {\n}\nfunction o() {\n  load(1, {\n  })\n}\n', 'b.ts', 'load')).toEqual([{ path: 'b.ts', from: 1, to: 2 }])
    expect(find('function App() {\n  useThing(() => {\n  })\n}\n', 'a.tsx', 'useThing')).toEqual([])
    expect(find('const api = {\n  load(a) {\n  },\n  save: async (b) => {\n  },\n}\n', 'a.ts', 'load')).toEqual([2])
    expect(find('const api = {\n  load(a) {\n  },\n  save: async (b) => {\n  },\n}\n', 'a.ts', 'save')).toEqual([4])
  })

  test('reads a class property holding an arrow function', () => {
    const source = 'class A {\n  private onClick = (event: Event): void => {\n  }\n\n  handler: Handler = async x => x\n}\n'

    expect(find(source, 'a.ts', 'onClick')).toEqual([2])
    expect(find(source, 'a.ts', 'handler')).toEqual([5])
    expect(find('class A {\n  load = (\n    a,\n  ) => {\n  }\n  pick = <T,>(a: T) => {\n  }\n}\n', 'a.ts', 'load')).toEqual([2])
    expect(find('class A {\n  load = (\n    a,\n  ) => {\n  }\n  pick = <T,>(a: T) => {\n  }\n}\n', 'a.ts', 'pick')).toEqual([6])
  })

  test('keeps the member context past regexes and comments holding quotes or braces', () => {
    const member = (before: string) => find(`${before}\nclass A {\n  load() {\n  }\n}\n`, 'a.ts', 'load')

    expect(member('const s = x.replace(/`/g, y)')).toEqual([3])
    expect(member('const o = { a: /\\}/ }')).toEqual([3])
    expect(member('/* a } and a ` */')).toEqual([3])
    expect(member('/*\n  { `\n*/')).toEqual([5])
    expect(member('const half = a / 2 / b')).toEqual([3])
    expect(definitions('function f(i) {\n  const o = [i++ / 2, { a: 1 / 3 }]\n  return o\n}\n', 'a.ts', 'f')).toEqual([{ path: 'a.ts', from: 1, to: 4 }])
  })

  test('reads the bodies of Java enums, records and anonymous classes, and objects after || and &&', () => {
    expect(find('public enum Color {\n    RED;\n    public int code() {\n    }\n}\n', 'A.java', 'code')).toEqual([3])
    expect(find('public record Point(int x) {\n    public int twice() {\n    }\n}\n', 'A.java', 'twice')).toEqual([2])
    expect(find('class A {\n    void f() {\n        new Thread() {\n            public void run() {\n            }\n        };\n    }\n}\n', 'A.java', 'run')).toEqual([4])
    expect(find('const o = a || {\n  load() {\n  },\n}\n', 'a.ts', 'load')).toEqual([2])
    expect(find('const o = a && {\n  load() {\n  },\n}\n', 'a.ts', 'load')).toEqual([2])
  })

  test('reads no member in a switch case block or a for loop over a record', () => {
    expect(find('function f(x) {\n  switch (x) {\n    case 1: {\n      load(1, {\n      })\n    }\n  }\n}\n', 'a.ts', 'load')).toEqual([])
    expect(find('function f(rs) {\n  for (const record of rs) {\n    load(1, {\n    })\n  }\n}\n', 'a.ts', 'load')).toEqual([])
  })

  test('falls back to reading members anywhere once its count of braces is lost', () => {
    expect(find('}\nclass A {\n  load() {\n  }\n}\n', 'a.ts', 'load')).toEqual([3])
  })

  test('reads a PHP method and a Rust item with their visibility', () => {
    const php = '<?php\nclass A\n{\n    public function hello()\n    {\n        return 1;\n    }\n}\n'
    const rust = 'pub struct S {\n    a: u8,\n}\n\npub fn run() {\n}\n\npub(crate) fn inner() {\n}\n'

    expect(find(php, 'a.php', 'hello')).toEqual([4])
    expect(outline(php, 'a.php').map(entry => entry.text)).toEqual(['class A', 'public function hello()'])
    expect(find(rust, 'a.rs', 'S')).toEqual([1])
    expect(find(rust, 'a.rs', 'run')).toEqual([5])
    expect(find(rust, 'a.rs', 'inner')).toEqual([8])
  })

  test('reads Kotlin and Java modifiers', () => {
    const kotlin = 'fun main() {\n}\n\ninternal suspend fun load() {\n}\n\nsealed class Shape {\n    open fun area() {\n    }\n}\n\nfinal class Done\n'

    expect(find(kotlin, 'a.kt', 'main')).toEqual([1])
    expect(find(kotlin, 'a.kt', 'load')).toEqual([4])
    expect(find(kotlin, 'a.kt', 'Shape')).toEqual([7])
    expect(find(kotlin, 'a.kt', 'area')).toEqual([8])
    expect(find(kotlin, 'a.kt', 'Done')).toEqual([12])
    expect(outline(kotlin, 'a.kt').map(entry => entry.text)).toContain('final class Done')
    expect(find('class A {\n    static helper() {\n    }\n}\n', 'A.java', 'helper')).toEqual([2])
  })

  test('reads Java and C# members with a return type', () => {
    const java = 'public class Main {\n    public static void main(String[] a) {\n    }\n\n    private final List<String> names() {\n    }\n\n    int count;\n}\n'
    const csharp = 'class A {\n    public async Task<int> RunAsync(string x) {\n    }\n}\n'

    expect(find(java, 'Main.java', 'main')).toEqual([2])
    expect(find(java, 'Main.java', 'names')).toEqual([5])
    expect(outline(java, 'Main.java').map(entry => entry.text)).toEqual(['public class Main', 'public static void main(String[] a)', 'private final List<String> names()'])
    expect(find(csharp, 'A.cs', 'RunAsync')).toEqual([2])
    expect(outline('class A {\n    void f() {\n        return g(1);\n        else h(2);\n    }\n}\n', 'A.java').map(entry => entry.text)).toEqual(['class A'])
  })

  test('outlines top-level arrow functions, joins multiline signatures, and ignores strings/comments', () => {
    const ts = [
      '/* function fakeInComment() {} */',
      'const msg = `',
      'export function fakeInTemplate() {}',
      '`',
      'const helper = (x: number) => x + 1',
      'const multi = (',
      '  a: string,',
      '  b: number,',
      '): boolean => a.length === b',
      'const NOT_A_FN = 42',
      'export function longSig(',
      '  first: string,',
      '  second: number,',
      '): void {',
      '  return',
      '}',
    ].join('\n')

    expect(outline(ts, 'a.ts')).toEqual([
      { line: 5, depth: 0, text: 'const helper = (x: number) => x + 1' },
      { line: 6, depth: 0, text: 'const multi = ( a: string, b: number, ): boolean => a.length === b' },
      { line: 11, depth: 0, text: 'export function longSig( first: string, second: number, ): void' },
    ])
  })

  test('top-level src def/refs/outline/around, src deps, and src coupling commands work', () => {
    const srcCli = new URL('../src/cli.ts', import.meta.url).pathname
    const runSrc = (...args: string[]) => {
      const res = Bun.spawnSync([process.execPath, srcCli, ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })

      return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() }
    }

    expect(runSrc('def', 'addOne').out).toContain('export function addOne')
    expect(runSrc('refs', 'addOne').out).toContain('console.log(addOne(2))')
    expect(runSrc('outline', 'src/a.ts').out).toContain('export class Counter')
    expect(runSrc('around', 'LIMIT', '-C', '0').out).toContain('export const LIMIT = 5')

    writeFileSync(join(dir, 'src/c.ts'), 'import { addOne } from \'./a\'\nexport const used = addOne(1)\nexport const unusedHelper = 2\n')
    writeFileSync(join(dir, 'src/x.ts'), 'import { used } from \'./c\'\nexport const x = used\n')

    const depRun = runSrc('deps', 'src/c.ts', '--json')

    expect(depRun.code).toBe(0)

    const depJson = JSON.parse(depRun.out) as { imports: string[], importers: string[], cycles: string[][], unusedExports: string[] }

    expect(depJson.imports).toEqual(['src/a.ts'])
    expect(depJson.importers).toEqual(['src/x.ts'])
    expect(depJson.cycles).toEqual([['src/c.ts', 'src/a.ts', 'src/x.ts', 'src/c.ts']])
    expect(depJson.unusedExports).toEqual(['unusedHelper'])

    // Two commits changing src/a.ts and src/b.ts together -> coupling pair!
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

    Bun.spawnSync(['git', 'add', '-A'], { cwd: dir, env: gitEnv })
    Bun.spawnSync(['git', 'commit', '-q', '-m', 'c1'], { cwd: dir, env: gitEnv })
    writeFileSync(join(dir, 'src/a.ts'), `${SOURCE}// edit\n`)
    writeFileSync(join(dir, 'src/b.ts'), 'import { addOne } from \'./a\'\nconsole.log(addOne(3))\n')
    Bun.spawnSync(['git', 'add', '-A'], { cwd: dir, env: gitEnv })
    Bun.spawnSync(['git', 'commit', '-q', '-m', 'c2'], { cwd: dir, env: gitEnv })

    const coup = runSrc('coupling', '--json')

    expect(coup.code).toBe(0)
    expect((JSON.parse(coup.out) as { a: string, b: string, coChanges: number }[]).some(p => p.a === 'src/a.ts' && p.b === 'src/b.ts' && p.coChanges === 2)).toBe(true)
  })
})

describe('unreadable files', () => {
  test('peek says whether a file is missing, binary or too large, and --max-size raises the limit', () => {
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([1, 2, 0, 3]))
    writeFileSync(join(dir, 'big.txt'), `${'x'.repeat(3000)}\n`)

    expect(peek('nope.ts').err).toContain('cannot read nope.ts (missing)')
    expect(peek('bin.dat').err).toContain('cannot read bin.dat (binary)')

    const tooLarge = peek('big.txt', '--max-size', '1K')

    expect(tooLarge.code).toBe(1)
    expect(tooLarge.err).toContain('cannot read big.txt (2.9K, over the 1.0K --max-size)')
    expect(peek('big.txt', '--max-size', '10K').code).toBe(0)
    expect(peek('big.txt', '--max-size', 'lots').code).toBe(2)
  })

  test('the symbol commands skip a file over --max-size', () => {
    expect(peek('--refs', 'addOne', '--max-size', '10').err).toContain('nothing names addOne')
  })
})

describe('deps with several files or a folder', () => {
  const runDeps = (...args: string[]) => {
    const res = Bun.spawnSync([process.execPath, new URL('../src/cli.ts', import.meta.url).pathname, 'deps', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })

    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() }
  }

  test('several files print one report each, as a JSON array', () => {
    const run = runDeps('src/a.ts', 'src/b.ts', '--json')
    const reports = JSON.parse(run.out) as { file: string, importers: string[] }[]

    expect(run.code).toBe(0)
    expect(reports.map(report => report.file)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(reports[0]?.importers).toEqual(['src/b.ts'])
    expect(runDeps('src/a.ts', 'src/b.ts').out).toContain('src/b.ts\nimports (1)')
  })

  test('a folder reports each source file in it, a single file keeps the one object', () => {
    const folder = JSON.parse(runDeps('src', '--json').out) as { file: string }[]

    expect(folder.map(report => report.file)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(Array.isArray(JSON.parse(runDeps('src/a.ts', '--json').out))).toBe(false)
  })

  test('a missing file or a folder with no source fails with exit 1', () => {
    expect(runDeps('src/a.ts', 'nope.ts').err).toContain('cannot read nope.ts (missing)')
    expect(runDeps('src/a.ts', 'nope.ts').code).toBe(1)
  })
})
