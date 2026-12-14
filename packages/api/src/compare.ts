import type ts from 'typescript'
import type { Probe, ProbeJob } from './probe'
import type { Usage } from './used'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ALL_PROBES_MS, ONE_EXPORT_MS, runProbes, runProbesApart } from './probe'

export type ChangeKind = 'removed' | 'added' | 'changed'

export interface Change {
  entry: string
  name: string
  kind: ChangeKind
  breaking: boolean
  // An added member or parameter: a feature, so at least a minor release.
  addition: boolean
  before?: string
  after?: string
  reasons: string[]
  // A check the compiler could not run: the change may break code, unknown which way.
  unchecked?: true
}

// One version of a package: its entry points, `.` or a subpath, each mapped to the file holding its types.
export interface Side {
  entries: Map<string, string>
}

type Role = 'in' | 'out'

const PROBE_NAME = '__api_probe__.ts'
// Two capped runs at once stay within a machine's memory.
const PARALLEL_RUNS = 2
const EXPORT_EQUALS = 'export ='
const SHOWN = 240
const TS_EXTENSION = /\.d\.([cm]?)ts$|\.([cm]?)tsx?$/

let compiler: typeof ts | undefined

async function load(): Promise<typeof ts> {
  compiler ??= (await import('typescript')).default

  return compiler
}

// The specifier a probe imports a types file by: `.d.ts` and `.ts` dropped, `.d.mts` read as `.mjs`.
function specifier(file: string): string {
  return file.replace(TS_EXTENSION, (_, declared: string | undefined, source: string | undefined) => {
    const flavour = declared ?? source ?? ''

    return flavour === '' ? '' : `.${flavour}js`
  })
}

function shorten(text: string): string {
  return text.length > SHOWN ? `${text.slice(0, SHOWN - 1)}…` : text
}

interface Pending {
  change: Change
  index: number
  // `addition`: the probe failing marks a feature (the new side accepts more), not a break; `fallback`: its reason only shows when no other reason explains the break.
  probes: { probe: Probe, reason: string, addition?: boolean, fallback?: boolean }[]
  // Probes both ways: all passing means the two sides are the same type, only written differently.
  same: Probe[]
  // Additions found without a probe, shown when nothing breaks.
  added: string[]
  // Both sides declare it with the same text: a check that could not be written is not worth a warning.
  identical: boolean
}

function probesOf(item: Pending): Probe[] {
  return [...item.probes.map(check => check.probe), ...item.same]
}

// The changes from `before` to `after`; with `only`, the entries and names a project uses, the rest left out.
export async function compareSides(before: Side, after: Side, only?: Usage): Promise<Change[]> {
  const ts = await load()
  const changes: Change[] = []
  const wanted = (entry: string): boolean => only === undefined || only.has(entry)
  const shared = [...before.entries.keys()].filter(entry => after.entries.has(entry) && wanted(entry))

  for (const [entry] of before.entries) {
    if (!after.entries.has(entry) && wanted(entry))
      changes.push({ entry, name: '*', kind: 'removed', breaking: true, addition: false, reasons: ['entry point removed'] })
  }

  for (const [entry] of after.entries) {
    if (!before.entries.has(entry) && only === undefined)
      changes.push({ entry, name: '*', kind: 'added', breaking: false, addition: true, reasons: ['entry point added'] })
  }

  if (shared.length === 0)
    return changes

  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowJs: false,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.Preserve,
    types: [],
  }
  const files = shared.flatMap(entry => [before.entries.get(entry)!, after.entries.get(entry)!])
  const program = ts.createProgram(files, options)
  const checker = program.getTypeChecker()
  const pending: Pending[] = []
  const probes: string[] = []
  const anchor = dirname(files[0]!)

  for (const [index, entry] of shared.entries()) {
    const oldFile = program.getSourceFile(before.entries.get(entry)!)
    const newFile = program.getSourceFile(after.entries.get(entry)!)
    const oldModule = oldFile === undefined ? undefined : checker.getSymbolAtLocation(oldFile)
    const newModule = newFile === undefined ? undefined : checker.getSymbolAtLocation(newFile)

    if (oldModule === undefined || newModule === undefined) {
      changes.push({ entry, name: '*', kind: 'changed', breaking: false, addition: false, unchecked: true, reasons: ['types could not be read: the entry has no module exports'] })

      continue
    }

    const O = `O${index}`
    const N = `N${index}`
    const oldExports = exportsOf(ts, checker, oldModule)
    const newExports = exportsOf(ts, checker, newModule)
    // A module assigning a function, class or value with `export =` can only be imported whole, as a default.
    const importOf = (alias: string, exported: Map<string, ts.Symbol>, file: string): string => `import type ${exported.has(EXPORT_EQUALS) ? alias : `* as ${alias}`} from ${JSON.stringify(specifier(file))}`

    probes.push(importOf(O, oldExports, before.entries.get(entry)!), importOf(N, newExports, after.entries.get(entry)!))

    const roles = rolesOf(ts, checker, oldExports)
    const isUnchanged = unchangedTest(ts, checker, new Set(oldExports.values()), packageRoot(before.entries.get(entry)!))
    const names = only?.get(entry) ?? 'all'
    // A default import of an `export =` module is that export.
    const used = (name: string): boolean => names === 'all' || names.has(name) || (name === EXPORT_EQUALS && names.has('default'))

    for (const [name, symbol] of oldExports) {
      if (!used(name))
        continue

      const next = newExports.get(name)

      if (next === undefined) {
        changes.push({ entry, name, kind: 'removed', breaking: true, addition: false, before: shorten(describe(ts, checker, symbol)), reasons: ['export removed'] })

        continue
      }

      if (isUnchanged(symbol, next))
        continue

      pending.push(compareSymbol(ts, checker, { entry, index, name, N, oldRef: refOf(O, name), newRef: refOf(N, name), old: symbol, next, roles: roles.get(symbol) ?? new Set(['in', 'out']), isUnchanged }))
    }

    for (const [name, symbol] of newExports) {
      if (!oldExports.has(name) && only === undefined)
        changes.push({ entry, name, kind: 'added', breaking: false, addition: true, after: shorten(describe(ts, checker, symbol)), reasons: ['export added'] })
    }
  }

  const job: ProbeJob = { options, files, path: join(anchor, PROBE_NAME), header: probes, probes: pending.flatMap(probesOf) }
  const tooLarge = new Set<Pending>()
  let outcome = job.probes.length === 0 ? await runProbes(job) : await runProbesApart(job, ALL_PROBES_MS)

  // A run that hit its cap is run again export by export, so only the exports too large to compare go unchecked.
  if (outcome === undefined) {
    outcome = { failed: new Map(), unreadable: new Map() }

    for (let start = 0; start < pending.length; start += PARALLEL_RUNS) {
      const batch = pending.slice(start, start + PARALLEL_RUNS)
      const results = await Promise.all(batch.map(async item => runProbesApart({ ...job, probes: probesOf(item) }, ONE_EXPORT_MS)))

      for (const [position, result] of results.entries()) {
        if (result === undefined)
          tooLarge.add(batch[position]!)

        for (const [id, found] of result?.failed ?? [])
          outcome.failed.set(id, found)

        for (const [index, message] of result?.unreadable ?? [])
          outcome.unreadable.set(index, message)
      }
    }
  }

  const { failed, unreadable } = outcome

  for (const [index, message] of unreadable)
    changes.push({ entry: shared[index]!, name: '*', kind: 'changed', breaking: false, addition: false, unchecked: true, reasons: [`types could not be read: ${message}`] })

  for (const item of pending) {
    const { change, probes: checks, same, added, index, identical } = item

    if (unreadable.has(index))
      continue

    if (tooLarge.has(item)) {
      change.unchecked = true
      change.reasons.push('could not be checked: its types are too large to compare')
      changes.push(change)

      continue
    }

    const reasons = new Set(change.reasons)
    let fallback: string | undefined

    for (const { probe, reason, addition, fallback: isFallback } of checks) {
      const outcome = failed.get(probe.id)

      if (outcome?.kind === 'unchecked' && !identical) {
        change.unchecked = true
        reasons.add(`could not be checked: ${outcome.message}`)
      }
      else if (outcome?.kind === 'narrowed') {
        change.breaking = true
        reasons.add('its type parameters accept less than before')
      }
      else if (outcome?.kind === 'fails' && addition === true) {
        change.addition = true
        added.push(reason)
      }
      else if (outcome?.kind === 'fails' && isFallback === true) {
        change.breaking = true
        fallback = reason
      }
      else if (outcome?.kind === 'fails') {
        change.breaking = true
        reasons.add(reason)
      }
    }

    change.reasons = [...reasons]

    if (change.breaking && change.reasons.length === 0 && fallback !== undefined)
      change.reasons.push(fallback)

    if (!change.breaking)
      change.reasons.push(...added)

    const equivalent = same.length > 0 && same.every(check => !failed.has(check.id))

    if (change.reasons.length > 0 || (change.before !== change.after && !equivalent))
      changes.push(change)
  }

  return changes
}

function exportsOf(ts: typeof import('typescript'), checker: ts.TypeChecker, module: ts.Symbol): Map<string, ts.Symbol> {
  const resolve = (symbol: ts.Symbol): ts.Symbol => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  const exported = new Map(checker.getExportsOfModule(module).map(symbol => [symbol.name, resolve(symbol)]))
  const assigned = module.exports?.get(ts.InternalSymbolName.ExportEquals)
  const target = assigned === undefined ? undefined : resolve(assigned)

  // The members of an `export =` namespace come back as exports already; a function, class or value assigned is compared as itself.
  if (target !== undefined && target.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Variable))
    exported.set(EXPORT_EQUALS, target)

  return exported
}

// How a probe names an export: `typeof O0.run` and `O0.Options`, a quoted name through the namespace's type, an `export =` as the import itself; a type under a quoted name has no reference.
interface Ref {
  value: string
  type?: string
}

const IDENTIFIER = /^[A-Z_$][\w$]*$/i

function refOf(alias: string, name: string): Ref {
  if (name === EXPORT_EQUALS)
    return { value: `typeof ${alias}`, type: alias }

  if (!IDENTIFIER.test(name))
    return { value: `(typeof ${alias})[${quoted(name)}]` }

  return { value: `typeof ${alias}.${name}`, type: `${alias}.${name}` }
}

function describe(ts: typeof import('typescript'), checker: ts.TypeChecker, symbol: ts.Symbol): string {
  const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias

  if (symbol.flags & ts.SymbolFlags.Interface || (symbol.flags & ts.SymbolFlags.Class && !(symbol.flags & ts.SymbolFlags.Function)))
    return objectText(ts, checker, checker.getDeclaredTypeOfSymbol(symbol))

  if (symbol.flags & ts.SymbolFlags.TypeAlias)
    return checker.typeToString(checker.getDeclaredTypeOfSymbol(symbol), undefined, flags)

  if (symbol.flags & ts.SymbolFlags.Enum)
    return `enum { ${enumMembers(ts, checker, symbol).map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join(', ')} }`

  return checker.typeToString(checker.getTypeOfSymbol(symbol), undefined, flags)
}

function objectText(ts: typeof import('typescript'), checker: ts.TypeChecker, type: ts.Type): string {
  const members = checker.getPropertiesOfType(type).filter(member => isPublic(ts, member)).map(member => `${member.name}${member.flags & ts.SymbolFlags.Optional ? '?' : ''}: ${checker.typeToString(checker.getTypeOfSymbol(member), undefined, ts.TypeFormatFlags.NoTruncation)}`)

  return `{ ${members.join(', ')} }`
}

// A member code outside the package can name: not private, protected or `#private`, and not keyed by a symbol, whose identity differs on each side.
function isPublic(ts: typeof import('typescript'), member: ts.Symbol): boolean {
  const modifiers = member.declarations?.[0] === undefined ? 0 : ts.getCombinedModifierFlags(member.declarations[0])

  return (modifiers & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0 && !member.name.startsWith('#') && !String(member.escapedName).startsWith('__@')
}

// A type whose members are worth comparing one by one: an interface or an object-literal alias, not a tuple, array or function type.
function hasMembers(ts: typeof import('typescript'), symbol: ts.Symbol): boolean {
  if (symbol.flags & ts.SymbolFlags.Interface)
    return true

  const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration)

  return alias !== undefined && (ts.isTypeLiteralNode(alias.type) || ts.isIntersectionTypeNode(alias.type))
}

function isAbstract(ts: typeof import('typescript'), member: ts.Symbol): boolean {
  const declaration = member.declarations?.[0]

  return declaration !== undefined && (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Abstract) !== 0
}

function enumMembers(ts: typeof import('typescript'), checker: ts.TypeChecker, symbol: ts.Symbol): [string, string | number | undefined][] {
  return checker.getExportsOfModule(symbol).filter(member => member.flags & ts.SymbolFlags.EnumMember).map((member) => {
    const declaration = member.valueDeclaration

    return [member.name, declaration !== undefined && ts.isEnumMember(declaration) ? checker.getConstantValue(declaration) : undefined]
  })
}

// The type parameters of a generic type, written once for both sides under their own names, so a constraint naming another parameter (`K extends keyof T`) still reads: `<T, K extends keyof T>` and the arguments `<T, K>`.
function typeParameters(ts: typeof import('typescript'), checker: ts.TypeChecker, symbol: ts.Symbol): { params: string, args: string } {
  const declared = checker.getDeclaredTypeOfSymbol(symbol)
  const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration)
  const list: readonly ts.Type[] | undefined = alias === undefined ? (declared as ts.InterfaceType).typeParameters : alias.typeParameters?.map(parameter => checker.getTypeAtLocation(parameter))

  if (list === undefined || list.length === 0)
    return { params: '', args: '' }

  const names = list.map((parameter, index) => parameter.symbol?.name ?? `T${index + 1}`)
  const params = list.map((parameter, index) => {
    // From the declaration: the checker's own constraint resolves `keyof T` away.
    const declaration = parameter.symbol?.declarations?.find(ts.isTypeParameterDeclaration)
    const constraint = declaration?.constraint === undefined ? undefined : checker.getTypeFromTypeNode(declaration.constraint)
    const written = constraint === undefined || constraint.flags & ts.TypeFlags.Unknown ? '' : ` extends ${checker.typeToString(constraint, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType)}`

    return `${names[index]}${written}`
  })

  return { params: `<${params.join(', ')}>`, args: `<${names.join(', ')}>` }
}

interface Pair {
  entry: string
  // The entry's place in the probe file, its imports on lines `2 * index + 1` and `2 * index + 2`.
  index: number
  name: string
  N: string
  oldRef: Ref
  newRef: Ref
  old: ts.Symbol
  next: ts.Symbol
  roles: Set<Role>
  isUnchanged: Unchanged
}

let probeCount = 0

function probe(next: string, typeParams: string, source: string, target: string): Probe {
  probeCount++

  return { id: `p_${probeCount}`, typeParams, source, target, next }
}

function quoted(name: string): string {
  return JSON.stringify(name)
}

function isLiteral(ts: typeof import('typescript'), type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.BigIntLiteral | ts.TypeFlags.BooleanLiteral)) !== 0
}

function compareSymbol(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair): Pending {
  const { entry, index, name, N, oldRef, newRef, old, next, roles } = pair
  const change: Change = { entry, name, kind: 'changed', breaking: false, addition: false, before: shorten(describe(ts, checker, old)), after: shorten(describe(ts, checker, next)), reasons: [] }
  const checks: Pending['probes'] = []
  const same: Probe[] = []
  const text = (symbol: ts.Symbol): string => (symbol.declarations ?? []).map(declaration => declaration.getText()).join('\n')
  const pending: Pending = { change, index, probes: checks, same, added: [], identical: text(old) === text(next) }
  const make = (params: string, source: string, target: string): Probe => probe(N, params, source, target)
  const value = ts.SymbolFlags.Value
  const type = ts.SymbolFlags.Type

  if (old.flags & value && !(next.flags & value)) {
    change.breaking = true
    change.reasons.push('no longer a value')
  }

  if (old.flags & type && !(next.flags & type)) {
    change.breaking = true
    change.reasons.push('no longer a type')
  }

  if (old.flags & ts.SymbolFlags.Enum && next.flags & ts.SymbolFlags.Enum) {
    compareEnum(ts, checker, change, old, next, roles)

    return pending
  }

  if (old.flags & ts.SymbolFlags.Class && next.flags & ts.SymbolFlags.Class) {
    compareClass(ts, checker, pair, change, checks)

    return pending
  }

  if (old.flags & value && next.flags & value && !(old.flags & ts.SymbolFlags.Interface)) {
    const oldType = checker.getTypeOfSymbol(old)
    const newType = checker.getTypeOfSymbol(next)

    // A constant whose literal value moved (`VERSION = '1.0.1'`) still holds the same kind of value.
    if (!(old.flags & type) && isLiteral(ts, oldType) && isLiteral(ts, newType) && checker.getBaseTypeOfLiteralType(oldType) === checker.getBaseTypeOfLiteralType(newType)) {
      if (change.before !== change.after)
        change.reasons.push('its value changed')

      return pending
    }

    const oldCalls = checker.getSignaturesOfType(oldType, ts.SignatureKind.Call).length
    const newCalls = checker.getSignaturesOfType(newType, ts.SignatureKind.Call).length
    const overloaded = oldCalls > 1 || newCalls > 1

    checks.push({ probe: make('', newRef.value, oldRef.value), reason: overloaded ? 'a call it took no longer type-checks' : 'its type changed in a way code using it no longer type-checks', fallback: true })
    same.push(make('', newRef.value, oldRef.value), make('', oldRef.value, newRef.value))

    // `Parameters` and `ReturnType` read only the last overload, so overloads are compared as whole types.
    if (oldCalls === 1 && newCalls === 1) {
      checks.push({ probe: make('', `Parameters<${oldRef.value}>`, `Parameters<${newRef.value}>`), reason: 'no longer accepts the arguments it took' })
      checks.push({ probe: make('', `ReturnType<${newRef.value}>`, `ReturnType<${oldRef.value}>`), reason: 'returns what code reading its result does not expect' })
      checks.push({ probe: make('', `Parameters<${newRef.value}>`, `Parameters<${oldRef.value}>`), reason: 'it accepts more arguments', addition: true })
    }
    else if (oldCalls > 0 && newCalls > oldCalls) {
      change.addition = true
      pending.added.push('overload added')
    }
  }

  if (old.flags & type && next.flags & type) {
    if (oldRef.type === undefined || newRef.type === undefined) {
      change.unchecked = true
      change.reasons.push('could not be checked: a type exported under a quoted name')

      return pending
    }

    const { params, args } = typeParameters(ts, checker, old)
    const oldType = `${oldRef.type}${args}`
    const newType = `${newRef.type}${args}`

    same.push(make(params, newType, oldType), make(params, oldType, newType))

    if (roles.has('out'))
      checks.push({ probe: make(params, newType, oldType), reason: 'code reading it no longer type-checks' })

    if (roles.has('in'))
      checks.push({ probe: make(params, oldType, newType), reason: 'code building it no longer type-checks' })

    if (roles.has('in') && !roles.has('out'))
      checks.push({ probe: make(params, newType, oldType), reason: 'it accepts more than before', addition: true })

    if (hasMembers(ts, old) && hasMembers(ts, next))
      compareMembers(ts, checker, pair, change, checks, params, args)
  }

  return pending
}

// Member by member, for a readable reason: a member removed, a required one added, one whose type moved.
function compareMembers(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair, change: Change, checks: Pending['probes'], params: string, args: string): void {
  const { N, oldRef, newRef, old, next, roles } = pair
  const before = new Map(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(old)).filter(member => isPublic(ts, member)).map(member => [member.name, member]))
  const after = new Map(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(next)).filter(member => isPublic(ts, member)).map(member => [member.name, member]))

  for (const [member, symbol] of before) {
    const now = after.get(member)

    if (now === undefined) {
      change.reasons.push(`${member} removed`)
      change.breaking = true

      continue
    }

    const wasOptional = (symbol.flags & ts.SymbolFlags.Optional) !== 0
    const isOptional = (now.flags & ts.SymbolFlags.Optional) !== 0

    if (wasOptional && !isOptional && roles.has('in')) {
      change.reasons.push(`${member} became required`)
      change.breaking = true
    }

    if (!wasOptional && isOptional && roles.has('out')) {
      change.reasons.push(`${member} became optional`)
      change.breaking = true
    }

    if (pair.isUnchanged(symbol, now, true))
      continue

    const oldMember = `${oldRef.type}${args}[${quoted(member)}]`
    const newMember = `${newRef.type}${args}[${quoted(member)}]`

    if (roles.has('out'))
      checks.push({ probe: probe(N, params, newMember, oldMember), reason: `${member}: what it holds no longer fits code reading it` })

    if (roles.has('in'))
      checks.push({ probe: probe(N, params, oldMember, newMember), reason: `${member}: no longer takes what code passed it` })
  }

  for (const [member, symbol] of after) {
    if (before.has(member))
      continue

    const optional = (symbol.flags & ts.SymbolFlags.Optional) !== 0

    if (!optional && roles.has('in')) {
      change.reasons.push(`required ${member} added`)
      change.breaking = true
    }
    else {
      change.reasons.push(`${member} added`)
      change.addition = true
    }
  }
}

// The argument lists of a class's `count` constructor overloads, as a tuple of tuples: inferring from an overloaded type against as many signatures matches them in order.
function constructorArguments(side: string, count: number): string {
  const indexes = Array.from({ length: count }, (_, index) => index)

  return `(${side} extends { ${indexes.map(index => `new (...args: infer A${index}): any`).join(', ')} } ? [${indexes.map(index => `A${index}`).join(', ')}] : never)`
}

function compareConstructor(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair, change: Change, checks: Pending['probes']): void {
  const { N, oldRef, newRef, old, next } = pair
  const oldCount = checker.getSignaturesOfType(checker.getTypeOfSymbol(old), ts.SignatureKind.Construct).length
  const newCount = checker.getSignaturesOfType(checker.getTypeOfSymbol(next), ts.SignatureKind.Construct).length
  const wasAbstract = isAbstract(ts, old)
  const constructed = (side: string): string => `(${side} extends abstract new (...args: infer P) => any ? P : never)`

  if (!wasAbstract && isAbstract(ts, next)) {
    change.reasons.push('became abstract: it can no longer be constructed')
    change.breaking = true
  }
  else if (oldCount <= 1 && newCount <= 1) {
    checks.push({ probe: probe(N, '', constructed(oldRef.value), constructed(newRef.value)), reason: 'its constructor no longer takes the old arguments' })
  }
  else if (wasAbstract) {
    // Inference reads the overloads of a plain `new` only, which an abstract class does not have.
    change.reasons.push('its constructor overloads could not be checked')
    change.unchecked = true
  }
  else {
    for (let index = 0; index < oldCount; index++)
      checks.push({ probe: probe(N, '', `${constructorArguments(oldRef.value, oldCount)}[${index}]`, `${constructorArguments(newRef.value, newCount)}[number]`), reason: 'its constructor no longer takes the old arguments' })
  }
}

function compareClass(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair, change: Change, checks: Pending['probes']): void {
  const { N, oldRef, newRef, old, next } = pair
  const { params, args } = typeParameters(ts, checker, old)

  compareConstructor(ts, checker, pair, change, checks)

  const instance = (type: ts.Type): Map<string, ts.Symbol> => new Map(checker.getPropertiesOfType(type).filter(member => isPublic(ts, member)).map(member => [member.name, member]))
  const before = instance(checker.getDeclaredTypeOfSymbol(old))
  const after = instance(checker.getDeclaredTypeOfSymbol(next))

  for (const [member, symbol] of before) {
    const now = after.get(member)

    if (now === undefined) {
      change.reasons.push(`${member} removed`)
      change.breaking = true

      continue
    }

    if (oldRef.type !== undefined && newRef.type !== undefined && !pair.isUnchanged(symbol, now, true))
      checks.push({ probe: probe(N, params, `${newRef.type}${args}[${quoted(member)}]`, `${oldRef.type}${args}[${quoted(member)}]`), reason: `${member} changed in a way code using it no longer type-checks` })
  }

  for (const [member, symbol] of after) {
    if (before.has(member))
      continue

    if (isAbstract(ts, symbol)) {
      change.reasons.push(`abstract ${member} added: subclasses must implement it`)
      change.breaking = true
    }
    else {
      change.reasons.push(`${member} added`)
      change.addition = true
    }
  }

  const statics = (symbol: ts.Symbol): Map<string, ts.Symbol> => new Map(checker.getPropertiesOfType(checker.getTypeOfSymbol(symbol)).filter(member => member.name !== 'prototype' && isPublic(ts, member)).map(member => [member.name, member]))
  const oldStatics = statics(old)
  const newStatics = statics(next)

  for (const [member, symbol] of oldStatics) {
    const now = newStatics.get(member)

    if (now === undefined) {
      change.reasons.push(`static ${member} removed`)
      change.breaking = true

      continue
    }

    if (!pair.isUnchanged(symbol, now, true))
      checks.push({ probe: probe(N, '', `(${newRef.value})[${quoted(member)}]`, `(${oldRef.value})[${quoted(member)}]`), reason: `static ${member} changed in a way code using it no longer type-checks` })
  }

  for (const [member] of newStatics) {
    if (!oldStatics.has(member)) {
      change.reasons.push(`static ${member} added`)
      change.addition = true
    }
  }
}

function compareEnum(ts: typeof import('typescript'), checker: ts.TypeChecker, change: Change, old: ts.Symbol, next: ts.Symbol, roles: Set<Role>): void {
  const before = new Map(enumMembers(ts, checker, old))
  const after = new Map(enumMembers(ts, checker, next))

  for (const [member, value] of before) {
    if (!after.has(member)) {
      change.reasons.push(`${member} removed`)
      change.breaking = true
    }
    else if (after.get(member) !== value) {
      change.reasons.push(`${member} changed from ${JSON.stringify(value)} to ${JSON.stringify(after.get(member))}`)
      change.breaking = true
    }
  }

  for (const [member] of after) {
    if (before.has(member))
      continue

    change.reasons.push(`${member} added`)

    if (roles.has('out'))
      change.breaking = true
    else
      change.addition = true
  }
}

// Where each exported type is met in the old API: `in` when code passes it to the package (a parameter, an options field), `out` when the package hands it back (a return, a field read). A type met nowhere counts as both.
function rolesOf(ts: typeof import('typescript'), checker: ts.TypeChecker, exported: Map<string, ts.Symbol>): Map<ts.Symbol, Set<Role>> {
  const types = new Set([...exported.values()].filter(symbol => symbol.flags & ts.SymbolFlags.Type))
  const roles = new Map<ts.Symbol, Set<Role>>()
  const seen = new Set<string>()
  // The declarations whose members were walked, by role: each instantiation of a generic is a new type, and walking each one's members again grows without end on a library like zod.
  const expanded = new Map<ts.Symbol, Set<Role>>()
  const flip = (role: Role): Role => role === 'in' ? 'out' : 'in'
  const add = (symbol: ts.Symbol, role: Role): void => {
    const set = roles.get(symbol) ?? new Set<Role>()

    set.add(role)
    roles.set(symbol, set)
  }

  // The exported types a declaration names in its written type: an alias to a primitive or a single literal (`type Id = string`) leaves no trace on the type the checker gives back.
  function mark(node: ts.Node | undefined, role: Role): void {
    if (node === undefined || ts.isFunctionLike(node))
      return

    if (ts.isTypeReferenceNode(node)) {
      const found = checker.getSymbolAtLocation(node.typeName)
      const symbol = found !== undefined && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found

      if (symbol !== undefined && types.has(symbol))
        add(symbol, role)
    }

    ts.forEachChild(node, child => mark(child, role))
  }

  function visit(type: ts.Type, role: Role, depth: number): void {
    const key = `${(type as { id?: number }).id ?? checker.typeToString(type)}:${role}`

    if (depth > 8 || seen.has(key))
      return

    seen.add(key)

    for (const symbol of [type.aliasSymbol, type.getSymbol()]) {
      if (symbol !== undefined && types.has(symbol))
        add(symbol, role)
    }

    if (type.isUnionOrIntersection()) {
      for (const member of type.types)
        visit(member, role, depth + 1)
    }

    for (const argument of type.aliasTypeArguments ?? [])
      visit(argument, role, depth + 1)

    if (type.flags & ts.TypeFlags.Object) {
      for (const argument of checker.getTypeArguments(type as ts.TypeReference) ?? [])
        visit(argument, role, depth + 1)

      const declared = type.getSymbol()
      const walked = declared === undefined ? undefined : expanded.get(declared) ?? new Set<Role>()

      if (walked?.has(role) === true)
        return

      if (declared !== undefined && walked !== undefined)
        expanded.set(declared, walked.add(role))

      for (const signature of [...checker.getSignaturesOfType(type, ts.SignatureKind.Call), ...checker.getSignaturesOfType(type, ts.SignatureKind.Construct)])
        visitSignature(signature, role, depth + 1)

      for (const member of checker.getPropertiesOfType(type)) {
        mark(member.valueDeclaration !== undefined && 'type' in member.valueDeclaration ? member.valueDeclaration.type as ts.Node | undefined : undefined, role)
        visit(checker.getTypeOfSymbol(member), role, depth + 1)
      }
    }
  }

  function visitSignature(signature: ts.Signature, role: Role, depth: number): void {
    for (const parameter of signature.getParameters()) {
      mark(parameter.valueDeclaration !== undefined && ts.isParameter(parameter.valueDeclaration) ? parameter.valueDeclaration.type : undefined, flip(role))
      visit(checker.getTypeOfSymbol(parameter), flip(role), depth)
    }

    mark(signature.getDeclaration()?.type, role)
    visit(signature.getReturnType(), role, depth)
  }

  for (const symbol of exported.values()) {
    // An enum's own object holds its members, not a use of it.
    if (symbol.flags & ts.SymbolFlags.Value && !(symbol.flags & ts.SymbolFlags.Enum))
      visit(checker.getTypeOfSymbol(symbol), 'out', 0)

    if (symbol.flags & ts.SymbolFlags.Class)
      visit(checker.getDeclaredTypeOfSymbol(symbol), 'out', 0)
  }

  for (const symbol of types) {
    if (!roles.has(symbol))
      roles.set(symbol, new Set(['in', 'out']))
  }

  return roles
}

// The package folder holding a types file: the nearest folder up with a package.json.
function packageRoot(file: string): string {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json')) || dirname(dir) === dir)
      return dir
  }
}

// Declared with the same text on both sides and naming only what is compared on its own (another export, a type of the language or of a dependency, its own parameters): nothing to probe. A library like zod has thousands of these, and probing each between two copies of it runs out of memory.
// For a member, what the class or interface around it declares (its type parameters) counts as its own.
type Unchanged = (old: ts.Symbol, next: ts.Symbol, member?: boolean) => boolean

function unchangedTest(ts: typeof import('typescript'), checker: ts.TypeChecker, known: Set<ts.Symbol>, root: string): Unchanged {
  return (old, next, member) => unchanged(ts, checker, old, next, known, root, member === true)
}

function unchanged(ts: typeof import('typescript'), checker: ts.TypeChecker, old: ts.Symbol, next: ts.Symbol, known: Set<ts.Symbol>, root: string, member: boolean): boolean {
  const oldDeclarations = old.declarations ?? []
  const newDeclarations = next.declarations ?? []

  if (oldDeclarations.length === 0 || oldDeclarations.length !== newDeclarations.length || oldDeclarations.some((declaration, index) => declaration.getText() !== newDeclarations[index]!.getText()))
    return false

  const comparedApart = (symbol: ts.Symbol, inside: ts.Node): boolean => {
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    const declarations = resolved.declarations ?? []

    return known.has(resolved)
      || (resolved.flags & ts.SymbolFlags.Module) !== 0
      || declarations.every(declaration => declaration.getSourceFile() === inside.getSourceFile() && declaration.pos >= inside.pos && declaration.end <= inside.end)
      || declarations.every(declaration => !declaration.getSourceFile().fileName.startsWith(`${root}/`))
  }

  return oldDeclarations.every((declaration) => {
    let contained = true

    const visit = (node: ts.Node): void => {
      if (!contained)
        return

      // `Kind.Member` and `ns.Type`: the left side decides, its members compared with it.
      if (ts.isQualifiedName(node))
        return visit(node.left)

      if (ts.isPropertyAccessExpression(node))
        return visit(node.expression)

      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node)

        if (symbol !== undefined && !comparedApart(symbol, member ? declaration.parent : declaration))
          contained = false
      }

      ts.forEachChild(node, visit)
    }

    ts.forEachChild(declaration, visit)

    return contained
  })
}
