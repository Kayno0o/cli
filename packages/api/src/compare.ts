import type ts from 'typescript'
import type { Usage } from './used'
import { dirname, join } from 'node:path'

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
}

// One version of a package: its entry points, `.` or a subpath, each mapped to the file holding its types.
export interface Side {
  entries: Map<string, string>
}

type Role = 'in' | 'out'

const PROBE_NAME = '__api_probe__.ts'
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

// A probe is one function per check: its parameter is the source side, its return type the target, so an error on its `return` line means the source does not fit the target.
interface Probe {
  id: string
  typeParams: string
  source: string
  target: string
}

interface Pending {
  change: Change
  // `addition`: the probe failing marks a feature (the new side accepts more), not a break; `fallback`: its reason only shows when no other reason explains the break.
  probes: { probe: Probe, reason: string, addition?: boolean, fallback?: boolean, unchecked?: string }[]
  // Probes both ways: all passing means the two sides are the same type, only written differently.
  same: Probe[]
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
      changes.push({ entry, name: '*', kind: 'changed', breaking: false, addition: false, reasons: ['types could not be read: the entry has no module exports'] })

      continue
    }

    const O = `O${index}`
    const N = `N${index}`

    probes.push(`import type * as ${O} from ${JSON.stringify(specifier(before.entries.get(entry)!))}`, `import type * as ${N} from ${JSON.stringify(specifier(after.entries.get(entry)!))}`)

    const oldExports = exportsOf(ts, checker, oldModule)
    const newExports = exportsOf(ts, checker, newModule)
    const roles = rolesOf(ts, checker, oldExports)
    const names = only?.get(entry) ?? 'all'
    const used = (name: string): boolean => names === 'all' || names.has(name)

    for (const [name, symbol] of oldExports) {
      if (!used(name))
        continue

      const next = newExports.get(name)

      if (next === undefined) {
        changes.push({ entry, name, kind: 'removed', breaking: true, addition: false, before: shorten(describe(ts, checker, symbol)), reasons: ['export removed'] })

        continue
      }

      const found = compareSymbol(ts, checker, { entry, name, O, N, old: symbol, next, roles: roles.get(symbol) ?? new Set(['in', 'out']) })

      if (found !== undefined)
        pending.push(found)
    }

    for (const [name, symbol] of newExports) {
      if (!oldExports.has(name) && only === undefined)
        changes.push({ entry, name, kind: 'added', breaking: false, addition: true, after: shorten(describe(ts, checker, symbol)), reasons: ['export added'] })
    }
  }

  const lines = [...probes]
  const at = new Map<string, number>()

  for (const { probes: checks, same } of pending) {
    for (const probe of [...checks.map(check => check.probe), ...same]) {
      lines.push(`export function ${probe.id}${probe.typeParams}(source: ${probe.source}): ${probe.target} {`)
      at.set(probe.id, lines.length + 1)
      lines.push('  return source', '}')
    }
  }

  const failed = probeFailures(ts, options, files, join(anchor, PROBE_NAME), lines.join('\n'), at)

  for (const { change, probes: checks, same } of pending) {
    const added: string[] = []
    let fallback: string | undefined

    for (const { probe, reason, addition, unchecked, fallback: isFallback } of checks) {
      const outcome = failed.get(probe.id)

      if (outcome === 'unchecked') {
        change.reasons.push(unchecked ?? `${reason} (could not be checked)`)
      }
      else if (outcome === 'fails' && addition === true) {
        change.addition = true
        added.push(reason)
      }
      else if (outcome === 'fails' && isFallback === true) {
        change.breaking = true
        fallback = reason
      }
      else if (outcome === 'fails') {
        change.breaking = true
        change.reasons.push(reason)
      }
    }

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

// Which probes failed: `fails` when the error sits on their `return` line, `unchecked` when it sits on their signature (a constraint or a name the probe could not write).
function probeFailures(ts: typeof import('typescript'), options: ts.CompilerOptions, files: string[], path: string, text: string, at: Map<string, number>): Map<string, 'fails' | 'unchecked'> {
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)

  host.getSourceFile = (name, language, ...rest) => name === path ? ts.createSourceFile(name, text, language, true) : getSourceFile(name, language, ...rest)
  host.fileExists = name => name === path || fileExists(name)

  const program = ts.createProgram([...files, path], options, host)
  const probe = program.getSourceFile(path)!
  const byLine = new Map([...at].map(([id, line]) => [line, id]))
  const failed = new Map<string, 'fails' | 'unchecked'>()

  for (const diagnostic of program.getSemanticDiagnostics(probe)) {
    const line = probe.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
    const onReturn = byLine.get(line)
    const onSignature = byLine.get(line + 1)

    if (onReturn !== undefined)
      failed.set(onReturn, 'fails')
    else if (onSignature !== undefined)
      failed.set(onSignature, 'unchecked')
  }

  return failed
}

function exportsOf(ts: typeof import('typescript'), checker: ts.TypeChecker, module: ts.Symbol): Map<string, ts.Symbol> {
  return new Map(checker.getExportsOfModule(module).map(symbol => [symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol]))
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

// The type parameters of a generic type, written once for both sides: `<T1 extends string, T2>` and the arguments `<T1, T2>`.
function typeParameters(ts: typeof import('typescript'), checker: ts.TypeChecker, symbol: ts.Symbol): { params: string, args: string } {
  const declared = checker.getDeclaredTypeOfSymbol(symbol)
  const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration)
  const list: readonly ts.Type[] | undefined = alias === undefined ? (declared as ts.InterfaceType).typeParameters : alias.typeParameters?.map(parameter => checker.getTypeAtLocation(parameter))

  if (list === undefined || list.length === 0)
    return { params: '', args: '' }

  const names = list.map((_, index) => `T${index + 1}`)
  const params = list.map((parameter, index) => {
    const constraint = checker.getBaseConstraintOfType(parameter)
    const written = constraint === undefined || constraint.flags & ts.TypeFlags.Unknown ? '' : ` extends ${checker.typeToString(constraint, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType)}`

    return `${names[index]}${written}`
  })

  return { params: `<${params.join(', ')}>`, args: `<${names.join(', ')}>` }
}

interface Pair {
  entry: string
  name: string
  O: string
  N: string
  old: ts.Symbol
  next: ts.Symbol
  roles: Set<Role>
}

let probeCount = 0

function probe(typeParams: string, source: string, target: string): Probe {
  probeCount++

  return { id: `p_${probeCount}`, typeParams, source, target }
}

function quoted(name: string): string {
  return JSON.stringify(name)
}

function compareSymbol(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair): Pending | undefined {
  const { entry, name, O, N, old, next, roles } = pair
  const change: Change = { entry, name, kind: 'changed', breaking: false, addition: false, before: shorten(describe(ts, checker, old)), after: shorten(describe(ts, checker, next)), reasons: [] }
  const checks: Pending['probes'] = []
  const same: Probe[] = []
  const pending: Pending = { change, probes: checks, same }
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
    const oldValue = `typeof ${O}.${name}`
    const newValue = `typeof ${N}.${name}`

    checks.push({ probe: probe('', newValue, oldValue), reason: 'its type changed in a way code using it no longer type-checks', fallback: true })
    same.push(probe('', newValue, oldValue), probe('', oldValue, newValue))

    if (isCallable(checker, checker.getTypeOfSymbol(old)) && isCallable(checker, checker.getTypeOfSymbol(next))) {
      checks.push({ probe: probe('', `Parameters<${oldValue}>`, `Parameters<${newValue}>`), reason: 'no longer accepts the arguments it took' })
      checks.push({ probe: probe('', `ReturnType<${newValue}>`, `ReturnType<${oldValue}>`), reason: 'returns what code reading its result does not expect' })
      checks.push({ probe: probe('', `Parameters<${newValue}>`, `Parameters<${oldValue}>`), reason: 'it accepts more arguments', addition: true })
    }
  }

  if (old.flags & type && next.flags & type) {
    const { params, args } = typeParameters(ts, checker, old)
    const oldType = `${O}.${name}${args}`
    const newType = `${N}.${name}${args}`

    same.push(probe(params, newType, oldType), probe(params, oldType, newType))

    if (roles.has('out'))
      checks.push({ probe: probe(params, newType, oldType), reason: 'code reading it no longer type-checks' })

    if (roles.has('in'))
      checks.push({ probe: probe(params, oldType, newType), reason: 'code building it no longer type-checks' })

    if (roles.has('in') && !roles.has('out'))
      checks.push({ probe: probe(params, newType, oldType), reason: 'it accepts more than before', addition: true })

    if (hasMembers(ts, old) && hasMembers(ts, next))
      compareMembers(ts, checker, pair, change, checks, params, args)
  }

  return pending
}

function isCallable(checker: ts.TypeChecker, type: ts.Type): boolean {
  return checker.getSignaturesOfType(type, 0).length > 0
}

// Member by member, for a readable reason: a member removed, a required one added, one whose type moved.
function compareMembers(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair, change: Change, checks: Pending['probes'], params: string, args: string): void {
  const { O, N, name, old, next, roles } = pair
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

    const oldMember = `${O}.${name}${args}[${quoted(member)}]`
    const newMember = `${N}.${name}${args}[${quoted(member)}]`

    if (roles.has('out'))
      checks.push({ probe: probe(params, newMember, oldMember), reason: `${member}: what it holds no longer fits code reading it` })

    if (roles.has('in'))
      checks.push({ probe: probe(params, oldMember, newMember), reason: `${member}: no longer takes what code passed it` })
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

function compareClass(ts: typeof import('typescript'), checker: ts.TypeChecker, pair: Pair, change: Change, checks: Pending['probes']): void {
  const { O, N, name, old, next } = pair
  const { params, args } = typeParameters(ts, checker, old)
  const oldStatic = `typeof ${O}.${name}`
  const newStatic = `typeof ${N}.${name}`
  const constructed = (side: string): string => `(${side} extends abstract new (...args: infer P) => any ? P : never)`

  checks.push({ probe: probe('', constructed(oldStatic), constructed(newStatic)), reason: 'its constructor no longer takes the old arguments' })

  const instance = (type: ts.Type): Map<string, ts.Symbol> => new Map(checker.getPropertiesOfType(type).filter(member => isPublic(ts, member)).map(member => [member.name, member]))
  const before = instance(checker.getDeclaredTypeOfSymbol(old))
  const after = instance(checker.getDeclaredTypeOfSymbol(next))

  for (const [member] of before) {
    if (!after.has(member)) {
      change.reasons.push(`${member} removed`)
      change.breaking = true

      continue
    }

    checks.push({ probe: probe(params, `${N}.${name}${args}[${quoted(member)}]`, `${O}.${name}${args}[${quoted(member)}]`), reason: `${member} changed in a way code using it no longer type-checks` })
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

  for (const [member] of oldStatics) {
    if (!newStatics.has(member)) {
      change.reasons.push(`static ${member} removed`)
      change.breaking = true

      continue
    }

    checks.push({ probe: probe('', `(${newStatic})[${quoted(member)}]`, `(${oldStatic})[${quoted(member)}]`), reason: `static ${member} changed in a way code using it no longer type-checks` })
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
  const flip = (role: Role): Role => role === 'in' ? 'out' : 'in'

  function visit(type: ts.Type, role: Role, depth: number): void {
    const key = `${(type as { id?: number }).id ?? checker.typeToString(type)}:${role}`

    if (depth > 8 || seen.has(key))
      return

    seen.add(key)

    for (const symbol of [type.aliasSymbol, type.getSymbol()]) {
      if (symbol !== undefined && types.has(symbol)) {
        const set = roles.get(symbol) ?? new Set<Role>()

        set.add(role)
        roles.set(symbol, set)
      }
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

      for (const signature of [...checker.getSignaturesOfType(type, ts.SignatureKind.Call), ...checker.getSignaturesOfType(type, ts.SignatureKind.Construct)])
        visitSignature(signature, role, depth + 1)

      for (const member of checker.getPropertiesOfType(type))
        visit(checker.getTypeOfSymbol(member), role, depth + 1)
    }
  }

  function visitSignature(signature: ts.Signature, role: Role, depth: number): void {
    for (const parameter of signature.getParameters())
      visit(checker.getTypeOfSymbol(parameter), flip(role), depth)

    visit(signature.getReturnType(), role, depth)
  }

  for (const symbol of exported.values()) {
    if (symbol.flags & ts.SymbolFlags.Value)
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
