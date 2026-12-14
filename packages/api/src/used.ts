import type ts from 'typescript'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCommand } from '@kaynooo/cli-kit'

// The names a project imports from a package, by entry point (`.`, `./sub`); `all` when a namespace, default-everything or dynamic import keeps them all in play.
export type Usage = Map<string, Set<string> | 'all'>

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/
const SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/g
const SKIPPED = /(?:^|\/)(?:node_modules|dist|build|\.output|\.nuxt|\.git)\//

async function codeFiles(cwd: string): Promise<string[]> {
  const listed = await runCommand(['git', 'ls-files', '--cached', '--others', '--exclude-standard'], { cwd })

  if (listed.code === 0)
    return listed.stdout.split('\n').filter(file => CODE.test(file) && !SKIPPED.test(file))

  return [...new Bun.Glob('**/*').scanSync({ cwd, onlyFiles: true })].filter(file => CODE.test(file) && !SKIPPED.test(file))
}

// The script of a file: the `<script>` blocks of a component, the whole text otherwise.
function scriptOf(file: string, text: string): string {
  if (!file.endsWith('.vue') && !file.endsWith('.svelte') && !file.endsWith('.astro'))
    return text

  return [...text.matchAll(SCRIPT_BLOCK)].map(block => block[1]).join('\n')
}

export async function usageOf(name: string, cwd: string): Promise<Usage> {
  const ts = (await import('typescript')).default
  const usage: Usage = new Map()

  function entryOf(spec: string): string | undefined {
    if (spec === name)
      return '.'

    return spec.startsWith(`${name}/`) ? `.${spec.slice(name.length)}` : undefined
  }

  const useAll = (entry: string): void => {
    usage.set(entry, 'all')
  }
  const use = (entry: string, imported: string): void => {
    const names = usage.get(entry) ?? new Set<string>()

    if (names !== 'all') {
      names.add(imported)
      usage.set(entry, names)
    }
  }

  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const entry = entryOf(node.moduleSpecifier.text)

      if (entry !== undefined)
        record(node, entry)
    }
    else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const entry = entryOf((node.arguments[0]).text)

      if (entry !== undefined)
        useAll(entry)
    }

    ts.forEachChild(node, visit)
  }

  function record(node: ts.ImportDeclaration | ts.ExportDeclaration, entry: string): void {
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause === undefined || !ts.isNamedExports(node.exportClause))
        return useAll(entry)

      for (const element of node.exportClause.elements)
        use(entry, (element.propertyName ?? element.name).text)

      return
    }

    const clause = node.importClause

    if (clause === undefined)
      return

    if (clause.name !== undefined)
      use(entry, 'default')

    const bindings = clause.namedBindings

    if (bindings !== undefined && ts.isNamespaceImport(bindings))
      return useAll(entry)

    for (const element of bindings?.elements ?? [])
      use(entry, (element.propertyName ?? element.name).text)
  }

  for (const file of await codeFiles(cwd)) {
    let text: string

    try {
      text = readFileSync(join(cwd, file), 'utf8')
    }
    catch {
      continue
    }

    if (!text.includes(name))
      continue

    visit(ts.createSourceFile(file, scriptOf(file, text), ts.ScriptTarget.Latest, false))
  }

  return usage
}
