import type { Change } from '../src/compare'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { compareSides } from '../src/compare'
import { suggestLevel } from '../src/level'

const temp = tempDirs()

function side(files: Record<string, string>): { entries: Map<string, string> } {
  const dir = temp('api-side-')

  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }

  return { entries: new Map([['.', join(dir, 'index.ts')]]) }
}

// The changes between two versions of an `index.ts`, by export name.
async function diff(before: string | Record<string, string>, after: string | Record<string, string>): Promise<Map<string, Change>> {
  const files = (code: string | Record<string, string>) => typeof code === 'string' ? { 'index.ts': code } : code
  const changes = await compareSides(side(files(before)), side(files(after)))

  return new Map(changes.map(change => [change.name, change]))
}

describe('exports', () => {
  test('a removed export breaks and an added one is an addition, a rename being both', async () => {
    const changes = await diff('export function load(): void {}\nexport const kept = 1', 'export function read(): void {}\nexport const kept = 1')

    expect(changes.get('load')).toMatchObject({ kind: 'removed', breaking: true })
    expect(changes.get('read')).toMatchObject({ kind: 'added', breaking: false, addition: true })
    expect(changes.has('kept')).toBe(false)
  })

  test('a re-export moved to another file under the same name is no change', async () => {
    const changes = await diff({ 'index.ts': 'export * from \'./a\'', 'a.ts': 'export function run(): number { return 1 }' }, { 'index.ts': 'export { run } from \'./b\'', 'b.ts': 'export function run(): number { return 1 }' })

    expect(changes.size).toBe(0)
  })
})

describe('functions', () => {
  test('a required parameter added breaks callers', async () => {
    const changes = await diff('export function run(a: string): void {}', 'export function run(a: string, b: number): void {}')

    expect(changes.get('run')).toMatchObject({ breaking: true, reasons: ['no longer accepts the arguments it took'] })
  })

  test('an optional parameter added is an addition', async () => {
    const changes = await diff('export function run(a: string): void {}', 'export function run(a: string, b?: number): void {}')

    expect(changes.get('run')).toMatchObject({ breaking: false, addition: true, reasons: ['it accepts more arguments'] })
  })

  test('a constant whose type changed breaks code using it', async () => {
    const changes = await diff('export const limit: number = 1', 'export const limit: string = \'1\'')

    expect(changes.get('limit')).toMatchObject({ breaking: true, reasons: ['its type changed in a way code using it no longer type-checks'] })
  })

  test('a narrowed parameter breaks, a widened one is an addition', async () => {
    const narrowed = await diff('export function run(a: string | number): void {}', 'export function run(a: string): void {}')
    const widened = await diff('export function run(a: string): void {}', 'export function run(a: string | number): void {}')

    expect(narrowed.get('run')).toMatchObject({ breaking: true, reasons: ['no longer accepts the arguments it took'] })
    expect(widened.get('run')).toMatchObject({ breaking: false, addition: true })
  })

  test('a widened return breaks readers, a narrowed one breaks nothing and adds nothing', async () => {
    const widened = await diff('export function read(): string { return \'\' }', 'export function read(): string | number { return \'\' }')
    const narrowed = await diff('export function read(): string | number { return \'\' }', 'export function read(): string { return \'\' }')

    expect(widened.get('read')).toMatchObject({ breaking: true, reasons: ['returns what code reading its result does not expect'] })
    expect(narrowed.get('read')).toMatchObject({ breaking: false, addition: false })
  })
})

describe('types by where code meets them', () => {
  test('a required field added to an options type code passes in breaks it', async () => {
    const changes = await diff('export interface Options { a: string }\nexport function run(options: Options): void {}', 'export interface Options { a: string, b: number }\nexport function run(options: Options): void {}')

    expect(changes.get('Options')).toMatchObject({ breaking: true })
    expect(changes.get('Options')?.reasons).toContain('required b added')
  })

  test('an optional field of an options type turned required breaks it', async () => {
    const changes = await diff('export interface Options { a?: string }\nexport function run(options: Options): void {}', 'export interface Options { a: string }\nexport function run(options: Options): void {}')

    expect(changes.get('Options')?.reasons).toContain('a became required')
  })

  test('a required field added to a type the package only returns is an addition', async () => {
    const changes = await diff('export interface Result { ok: boolean }\nexport function run(): Result { return { ok: true } }', 'export interface Result { ok: boolean, code: number }\nexport function run(): Result { return { ok: true, code: 0 } }')

    expect(changes.get('Result')).toMatchObject({ breaking: false, addition: true, reasons: ['code added'] })
  })

  test('a union member added breaks code reading a returned type and is an addition to an accepted one', async () => {
    const returned = await diff('export type Kind = \'a\' | \'b\'\nexport function kind(): Kind { return \'a\' }', 'export type Kind = \'a\' | \'b\' | \'c\'\nexport function kind(): Kind { return \'a\' }')
    const accepted = await diff('export type Kind = \'a\' | \'b\'\nexport function take(kind: Kind): void {}', 'export type Kind = \'a\' | \'b\' | \'c\'\nexport function take(kind: Kind): void {}')

    expect(returned.get('Kind')).toMatchObject({ breaking: true, reasons: ['code reading it no longer type-checks'] })
    expect(accepted.get('Kind')).toMatchObject({ breaking: false, addition: true, reasons: ['it accepts more than before'] })
  })

  test('a type met in no signature is checked both ways', async () => {
    const changes = await diff('export interface Shape { a: string }', 'export interface Shape { a: string, b: number }')

    expect(changes.get('Shape')).toMatchObject({ breaking: true })
  })

  test('a generic type compares with its parameters, unchanged or not', async () => {
    const same = await diff('export interface Box<T extends string> { value: T }', 'export interface Box<T extends string> { value: T }')
    const changed = await diff('export interface Box<T> { value: T }', 'export interface Box<T> { value: T[] }')

    expect(same.size).toBe(0)
    expect(changed.get('Box')).toMatchObject({ breaking: true })
  })

  test('the same type written in another order is no change', async () => {
    const changes = await diff('export type Pair = { a: string } & { b: number }', 'export type Pair = { b: number } & { a: string }')

    expect(changes.size).toBe(0)
  })
})

describe('classes and enums', () => {
  test('an abstract member added breaks subclasses, a concrete one is an addition', async () => {
    const abstract = await diff('export abstract class Job { abstract run(): void }', 'export abstract class Job { abstract run(): void\n  abstract stop(): void }')
    const concrete = await diff('export class Job { run(): void {} }', 'export class Job { run(): void {}\n  stop(): void {} }')

    expect(abstract.get('Job')).toMatchObject({ breaking: true, reasons: ['abstract stop added: subclasses must implement it'] })
    expect(concrete.get('Job')).toMatchObject({ breaking: false, addition: true, reasons: ['stop added'] })
  })

  test('a class with a private field and a symbol-keyed member is the same class on both sides', async () => {
    const code = 'const KEY: unique symbol = Symbol(\'key\')\nexport class Job { private count = 1\n  readonly [KEY] = true\n  run(): number { return this.count } }'
    const changes = await diff(code, code)

    expect(changes.size).toBe(0)
  })

  test('a removed method or a constructor taking more arguments breaks', async () => {
    const changes = await diff('export class Job { constructor(a: string) {}\n  run(): void {}\n  static make(): void {} }', 'export class Job { constructor(a: string, b: number) {} }')

    expect(changes.get('Job')?.reasons).toEqual(['run removed', 'static make removed', 'its constructor no longer takes the old arguments'])
  })

  test('an enum member added breaks code reading it, a value changed breaks too', async () => {
    const added = await diff('export enum Color { Red, Green }', 'export enum Color { Red, Green, Blue }')
    const moved = await diff('export enum Color { Red = \'red\' }', 'export enum Color { Red = \'RED\' }')

    expect(added.get('Color')).toMatchObject({ breaking: true, reasons: ['Blue added'] })
    expect(moved.get('Color')).toMatchObject({ breaking: true, reasons: ['Red changed from "red" to "RED"'] })
  })
})

describe('entry points and usage', () => {
  test('an entry point removed breaks, and usage leaves out what the project does not import', async () => {
    const before = side({ 'index.ts': 'export function used(a: string): void {}\nexport function unused(): void {}', 'sub.ts': 'export const x = 1' })
    const after = side({ 'index.ts': 'export function used(a: string): void {}' })

    before.entries.set('./sub', join([...before.entries.values()][0]!, '..', 'sub.ts'))

    expect((await compareSides(before, after)).map(change => `${change.entry} ${change.name} ${change.kind}`)).toEqual(['./sub * removed', '. unused removed'])
    expect(await compareSides(before, after, new Map([['.', new Set(['used'])]]))).toEqual([])
  })
})

describe('review cases', () => {
  test('an overload appended is an addition, an overload removed breaks', async () => {
    const one = 'export function run(a: string): string\nexport function run(a: any): any { return a }'
    const two = 'export function run(a: string): string\nexport function run(a: number): number\nexport function run(a: any): any { return a }'
    const appended = await diff(one, two)
    const removed = await diff(two, one)

    expect(appended.get('run')).toMatchObject({ breaking: false, addition: true, reasons: ['overload added'] })
    expect(removed.get('run')).toMatchObject({ breaking: true, reasons: ['a call it took no longer type-checks'] })
  })

  test('a constructor overload removed breaks, one appended does not', async () => {
    const one = 'export class Job { constructor(a: string)\n  constructor(a: any) {} }'
    const two = 'export class Job { constructor(a: string)\n  constructor(a: number, b: number)\n  constructor(a: any) {} }'

    expect((await diff(two, one)).get('Job')).toMatchObject({ breaking: true, reasons: ['its constructor no longer takes the old arguments'] })
    expect((await diff(one, two)).get('Job')?.breaking ?? false).toBe(false)
  })

  test('a class turned abstract breaks', async () => {
    const changes = await diff('export class Job {}', 'export abstract class Job {}')

    expect(changes.get('Job')).toMatchObject({ breaking: true, reasons: ['became abstract: it can no longer be constructed'] })
  })

  test('a generic whose constraint names another parameter is checked', async () => {
    const changes = await diff('export type Picked<T, K extends keyof T> = { [P in K]: T[P] }', 'export type Picked<T, K extends keyof T> = { [P in K]?: T[P] }')

    expect(changes.get('Picked')).toMatchObject({ breaking: true, reasons: ['code reading it no longer type-checks'] })
    expect(changes.get('Picked')?.unchecked).toBeUndefined()
  })

  test('a constraint naming a type the package does not export is reported as not checked', async () => {
    const unchanged = await diff('interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T }', 'interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T }')
    const changed = await diff('interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T }', 'interface Hidden { a: string }\nexport type Box<T extends Hidden> = { v: T, w?: T }')

    expect(unchanged.size).toBe(0)
    expect(changed.get('Box')).toMatchObject({ unchecked: true, reasons: ['w added', 'could not be checked: Cannot find name \'Hidden\'.'] })
  })

  test('a narrowed constraint breaks, a widened one does not', async () => {
    const narrowed = await diff('export type Box<T extends string | number> = { v: T }', 'export type Box<T extends string> = { v: T }')
    const widened = await diff('export type Box<T extends string> = { v: T }', 'export type Box<T extends string | number> = { v: T }')

    expect(narrowed.get('Box')).toMatchObject({ breaking: true, reasons: ['its type parameters accept less than before'] })
    expect(widened.get('Box')?.breaking ?? false).toBe(false)
  })

  test('a check the compiler could not run is reported, not passed', async () => {
    const changes = await diff('export abstract class Job { constructor(a: string)\n  constructor(a: number, b: number)\n  constructor(a: any) {} }', 'export abstract class Job { constructor(a: number)\n  constructor(a: any) {} }')

    expect(changes.get('Job')).toMatchObject({ breaking: false, unchecked: true, reasons: ['its constructor overloads could not be checked'] })
  })

  test('an `export =` module compares what it exports', async () => {
    const changes = await diff('declare function run(a: string): void\nexport = run', 'declare function run(a: number): void\nexport = run')

    expect(changes.get('export =')).toMatchObject({ breaking: true, reasons: ['no longer accepts the arguments it took'] })
  })

  test('a literal constant whose value moved is a change, not a break', async () => {
    const moved = await diff('export const VERSION = \'1.0.0\'', 'export const VERSION = \'1.0.1\'')
    const retyped = await diff('export const VERSION = \'1.0.0\'', 'export const VERSION = 1')

    expect(moved.get('VERSION')).toMatchObject({ breaking: false, addition: false, reasons: ['its value changed'] })
    expect(retyped.get('VERSION')).toMatchObject({ breaking: true })
  })

  test('an enum code only passes in gains a member as an addition', async () => {
    const changes = await diff('export enum Mode { A, B }\nexport function set(mode: Mode): void {}', 'export enum Mode { A, B, C }\nexport function set(mode: Mode): void {}')

    expect(changes.get('Mode')).toMatchObject({ breaking: false, addition: true })
  })

  test('a primitive alias code only passes in is judged as an input', async () => {
    const changes = await diff('export type Id = string\nexport function get(id: Id): void {}', 'export type Id = string | number\nexport function get(id: Id): void {}')

    expect(changes.get('Id')).toMatchObject({ breaking: false, addition: true })
  })

  test('an export under a quoted name is compared', async () => {
    const changes = await diff('declare const a: string\nexport { a as \'a-b\' }', 'declare const a: number\nexport { a as \'a-b\' }')

    expect(changes.get('a-b')).toMatchObject({ breaking: true, reasons: ['its type changed in a way code using it no longer type-checks'] })
    expect(changes.get('a-b')?.unchecked).toBeUndefined()
  })

  test('a class with private members returned by a changed function is the same class, not a break', async () => {
    const changes = await diff('export class Box { private x = 1 }\nexport function make(): Box { return new Box() }', 'export class Box { private x = 1 }\nexport function make(a?: string): Box { return new Box() }')

    expect(changes.get('make')).toMatchObject({ breaking: false, addition: true, reasons: ['it accepts more arguments'] })
  })

  test('a .tsx entry is compared', async () => {
    const before = side({ 'index.ts': '', 'view.tsx': 'export const view = (a: string): string => a' })
    const after = side({ 'index.ts': '', 'view.tsx': 'export const view = (a: number): number => a' })

    before.entries.set('.', join([...before.entries.values()][0]!, '..', 'view.tsx'))
    after.entries.set('.', join([...after.entries.values()][0]!, '..', 'view.tsx'))

    expect((await compareSides(before, after)).map(change => `${change.name} ${change.breaking}`)).toEqual(['view true'])
  })

  test('a default import of an `export =` module counts as using it', async () => {
    const before = side({ 'index.ts': 'declare function run(a: string): void\nexport = run' })
    const after = side({ 'index.ts': 'declare function run(a: number): void\nexport = run' })

    expect((await compareSides(before, after, new Map([['.', new Set(['default'])]]))).map(change => change.name)).toEqual(['export ='])
  })
})

describe('suggestLevel', () => {
  const change = (fields: Partial<Change>): Change => ({ entry: '.', name: 'x', kind: 'changed', breaking: false, addition: false, reasons: [], ...fields })

  test('a break is major from 1.0 and minor below it', () => {
    expect(suggestLevel([change({ addition: true }), change({ breaking: true })], '1.4.0')).toBe('major')
    expect(suggestLevel([change({ breaking: true })], '0.55.0')).toBe('minor')
  })

  test('an addition is minor, any other change patch', () => {
    expect(suggestLevel([change({}), change({ addition: true })], '1.0.0')).toBe('minor')
    expect(suggestLevel([change({})], '1.0.0')).toBe('patch')
    expect(suggestLevel([], '1.0.0')).toBe('patch')
  })
})
