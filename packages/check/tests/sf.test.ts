import type { Command, Entry } from '../src/sf'
import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'
import { answered, argumentsOf, commandFor, entryJson, key, live, marked, phpService, signature } from '../src/sf'

const J = new URL('../src/j-cli.ts', import.meta.url).pathname

function command(name: string, args: Record<string, { is_required: boolean, is_array?: boolean }> | [] = []): Command {
  return {
    name,
    description: '',
    help: '',
    usage: [],
    hidden: false,
    definition: {
      arguments: Array.isArray(args) ? [] : Object.fromEntries(Object.entries(args).map(([argument, found]) => [argument, { name: argument, is_required: found.is_required, is_array: found.is_array ?? false, description: '' }])),
      options: [],
    },
  }
}

const entry = (found: Command, dir = '.'): Entry => ({ app: { dir, run: dir === '.' ? ['php', 'bin/console'] : ['env', '-C', dir, 'php', 'bin/console'], list: { argv: [], cwd: dir, env: {} } }, command: found })

describe('j sf cli', () => {
  test('prints its version and usage', () => {
    expect(Bun.spawnSync([process.execPath, J, '--version'], { stdout: 'pipe' }).stdout.toString().trim()).toBe(version)
    expect(Bun.spawnSync([process.execPath, J, 'sf', '--help'], { stdout: 'pipe' }).stdout.toString()).toContain('j sf [--service <name>] [command] [args...]')
  })
})

describe('live', () => {
  test('falls back to an empty list when the output is not JSON, as a PHP deprecation leaves it', async () => {
    const app = { dir: '/nonexistent-sf-test', run: [], list: { argv: ['sh', '-c', 'echo "Deprecated: x"; echo "$@" >/dev/null', 'sh'], cwd: '/', env: {} } }

    expect(await live(app)).toEqual([])
  })
})

describe('phpService', () => {
  test('prefers configured service, then php, then *-php, then image/build profile mentioning php/frankenphp', () => {
    expect(phpService(['db', 'shop-php', 'php'])).toBe('php')
    expect(phpService(['db', 'blog_php'])).toBe('blog_php')
    expect(phpService(['db', 'node'])).toBeUndefined()
    expect(phpService(['db', 'phpmyadmin'])).toBeUndefined()
    expect(phpService(['phpmyadmin', 'app-php'])).toBe('app-php')
    expect(phpService([{ name: 'db', profile: 'db postgres:16' }, { name: 'app', profile: 'app dunglas/frankenphp:1' }])).toBe('app')
    expect(phpService([{ name: 'backend', profile: 'backend custom:latest' }, { name: 'php', profile: 'php php:8.4' }], 'backend')).toBe('backend')
  })
})

describe('signature', () => {
  test('writes required arguments in angle brackets, optional ones in square brackets, lists with dots', () => {
    expect(signature(command('x', { name: { is_required: true }, extra: { is_required: false }, rest: { is_required: false, is_array: true } }))).toBe('<name> [extra] [rest...]')
  })

  test('reads an empty array as no arguments', () => {
    expect(argumentsOf(command('x', []))).toEqual([])
    expect(signature(command('x', []))).toBe('')
  })
})

describe('entryJson', () => {
  test('names the command with its folder, signature and arguments', () => {
    const found = { ...command('cache:clear', { env: { is_required: true }, paths: { is_required: false, is_array: true } }), description: 'Clears the cache' }

    expect(entryJson(entry(found, 'api'))).toEqual({
      name: 'api/cache:clear',
      command: 'cache:clear',
      dir: 'api',
      description: 'Clears the cache',
      signature: '<env> [paths...]',
      arguments: [{ name: 'env', required: true, array: false, description: '' }, { name: 'paths', required: false, array: true, description: '' }],
      options: [],
    })
  })
})

describe('key', () => {
  test('is the bare name for this folder and prefixed for a child folder', () => {
    expect(key(entry(command('cache:clear')))).toBe('cache:clear')
    expect(key(entry(command('cache:clear'), 'api'))).toBe('api/cache:clear')
  })
})

describe('commandFor', () => {
  const make = command('make:entity', { name: { is_required: true }, fields: { is_required: true }, force: { is_required: false } })

  test('prompts for each required argument', () => {
    expect(commandFor(entry(make), [])).toEqual(['php', 'bin/console', 'make:entity', { ask: 'name' }, { ask: 'fields' }])
  })

  test('keeps the arguments given and prompts only for the rest', () => {
    expect(commandFor(entry(make), ['User'])).toEqual(['php', 'bin/console', 'make:entity', { given: 'User' }, { ask: 'fields' }])
    expect(commandFor(entry(make), ['User', 'a', '--force'])).toEqual(['php', 'bin/console', 'make:entity', { given: 'User' }, { given: 'a' }, { given: '--force' }])
  })

  test('counts only the arguments against the required ones, not the options or their values', () => {
    const migrate = command('app:x', { target: { is_required: true } })

    migrate.definition.options = { env: { name: 'env', shortcut: '-e', accept_value: true, description: '' }, force: { name: 'force', shortcut: '', accept_value: false, description: '' } }

    expect(commandFor(entry(migrate), ['--env=prod']).at(-1)).toEqual({ ask: 'target' })
    expect(commandFor(entry(migrate), ['--env', 'prod', '-e', 'dev', '--force']).at(-1)).toEqual({ ask: 'target' })
    expect(commandFor(entry(migrate), ['--force', 'v2']).at(-1)).toEqual({ given: 'v2' })
    expect(commandFor(entry(migrate), ['--', '--odd']).at(-1)).toEqual({ given: '--odd' })
    expect(commandFor(entry(migrate), ['--env', '-e', 'dev']).at(-1)).toEqual({ ask: 'target' })
  })

  test('runs from the child folder with env -C', () => {
    expect(commandFor(entry(command('about'), 'api'), [])).toEqual(['env', '-C', 'api', 'php', 'bin/console', 'about'])
  })
})

describe('answered', () => {
  test('asks for each prompt and remembers given and answered arguments', async () => {
    const asked: string[] = []
    const done = await answered(['php', { given: 'User' }, { ask: 'fields' }], async (name) => {
      asked.push(name)

      return 'a:string'
    })

    expect(asked).toEqual(['fields'])
    expect(done).toEqual({ argv: ['php', 'User', 'a:string'], given: ['User', 'a:string'] })
  })

  test('gives up once a prompt is cancelled', async () => {
    expect(await answered(['php', { ask: 'name' }], async () => undefined)).toBeUndefined()
  })
})

describe('marked', () => {
  test('turns console markup into colors and drops links', () => {
    const text = marked('<info>ok</info> <href=https://x.dev>docs</>')

    expect(text).not.toContain('<info>')
    expect(text).toContain('ok')
    expect(text).not.toContain('<href')
  })
})
