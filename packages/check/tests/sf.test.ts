import type { Command, Entry } from '../src/sf'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { version } from '../package.json'
import { answered, argumentsOf, commandFor, consoleAt, entryJson, key, live, marked, optionLabel, phpService, signature } from '../src/sf'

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

    migrate.definition.options = { env: { name: '--env', shortcut: '-e', accept_value: true, description: '' }, force: { name: '--force', shortcut: '', accept_value: false, description: '' } }

    expect(commandFor(entry(migrate), ['--env=prod']).at(-1)).toEqual({ ask: 'target' })
    expect(commandFor(entry(migrate), ['--env', 'prod', '-e', 'dev', '--force']).at(-1)).toEqual({ ask: 'target' })
    expect(commandFor(entry(migrate), ['--force', 'v2']).at(-1)).toEqual({ given: 'v2' })
    expect(commandFor(entry(migrate), ['--', '--odd']).at(-1)).toEqual({ given: '--odd' })
    expect(commandFor(entry(migrate), ['--env', '-e', 'dev']).at(-1)).toEqual({ ask: 'target' })
  })

  test('labels an option once dashed, with its shortcuts', () => {
    expect(optionLabel({ name: '--env', shortcut: '-e', accept_value: true, description: '' })).toBe('-e, --env=')
    expect(optionLabel({ name: '--verbose', shortcut: '-v|-vv|-vvv', accept_value: false, description: '' })).toBe('-v, -vv, -vvv, --verbose')
    expect(optionLabel({ name: '--help', shortcut: '', accept_value: false, description: '' })).toBe('    --help')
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
  test('turns console markup into colors on a TTY, stays plain off a TTY or under NO_COLOR, and drops links', () => {
    const savedNoColor = process.env.NO_COLOR
    const savedKitMode = process.env.KIT_MODE

    try {
      delete process.env.NO_COLOR
      delete process.env.KIT_MODE

      const plain = marked('<info>ok</info> <href=https://x.dev>docs</>', { isTTY: false })

      expect(plain).not.toContain('<info>')
      expect(plain).not.toContain('<href')
      expect(plain).toContain('ok')
      expect(plain).not.toContain('\x1B[')

      const colored = marked('<info>ok</info> <href=https://x.dev>docs</>', { isTTY: true })

      expect(colored).toContain('\x1B[')
      expect(colored).toContain('ok')
      expect(colored).not.toContain('<info>')
      expect(colored).not.toContain('<href')

      process.env.NO_COLOR = '1'
      expect(marked('<info>ok</info>', { isTTY: true })).toBe('ok')
    }
    finally {
      if (savedNoColor === undefined)
        delete process.env.NO_COLOR
      else
        process.env.NO_COLOR = savedNoColor

      if (savedKitMode === undefined)
        delete process.env.KIT_MODE
      else
        process.env.KIT_MODE = savedKitMode
    }
  })
})

describe('consoleAt and j sf end-to-end', () => {
  function setupSymfonyRepo(composeYml: string, consoleSubdir = '.') {
    const dir = mkdtempSync(join(tmpdir(), 'sf-e2e-'))
    const bin = mkdtempSync(join(tmpdir(), 'sf-bin-'))
    const cache = mkdtempSync(join(tmpdir(), 'sf-cache-'))
    const calls = join(bin, 'calls')
    const consoleDir = consoleSubdir === '.' ? dir : join(dir, consoleSubdir)

    mkdirSync(join(dir, '.git'))
    mkdirSync(join(consoleDir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'compose.yml'), composeYml)

    const payload = JSON.stringify({
      commands: [
        {
          name: 'cache:clear',
          description: 'Clear the cache',
          help: '',
          usage: ['cache:clear'],
          hidden: false,
          definition: { arguments: [], options: [] },
        },
        {
          name: 'app:greet',
          description: 'Greet someone',
          help: '',
          usage: ['app:greet <who>'],
          hidden: false,
          definition: {
            arguments: { who: { name: 'who', is_required: true, is_array: false, description: 'Who to greet' } },
            options: [],
          },
        },
      ],
    })

    writeFileSync(join(consoleDir, 'bin/console'), [
      '#!/bin/sh',
      'if [ "$1" = list ]; then',
      `  printf '%s\\n' '${payload}'`,
      '  exit 0',
      'fi',
      'echo "ran:$*"',
      '',
    ].join('\n'))
    chmodSync(join(consoleDir, 'bin/console'), 0o755)

    // Fake php executes the given script directly.
    writeFileSync(join(bin, 'php'), [
      '#!/bin/sh',
      `echo "php $*" >> ${calls}`,
      'SCRIPT="$1"',
      'shift',
      'exec "$SCRIPT" "$@"',
      '',
    ].join('\n'))
    chmodSync(join(bin, 'php'), 0o755)

    // Fake docker records its args and maps container workdir back to host dir.
    writeFileSync(join(bin, 'docker'), [
      '#!/bin/sh',
      `echo "docker $*" >> ${calls}`,
      'if [ "$2" != exec ]; then exit 1; fi',
      'shift 2',
      'W=""',
      'while true; do',
      '  case "$1" in',
      '    -T) shift;;',
      '    -w) W="$2"; shift 2;;',
      '    -e) shift 2;;',
      '    *) break;;',
      '  esac',
      'done',
      'SVC="$1"',
      'shift',
      'case "$W" in',
      `  /app) cd "${dir}" ;;`,
      `  /app/*) cd "${dir}/\${W#/app/}" ;;`,
      `  /var/www/html) cd "${consoleDir}" ;;`,
      `  *) cd "${dir}" ;;`,
      'esac',
      'if [ "$1" = bin/console ] && [ "$2" != list ]; then echo "svc:$SVC wd:$W"; fi',
      'exec "$@"',
      '',
    ].join('\n'))
    chmodSync(join(bin, 'docker'), 0o755)
    writeFileSync(calls, '')

    const runSf = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const proc = Bun.spawnSync([process.execPath, J, 'sf', ...args], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: cache, NO_COLOR: '1', ...extraEnv },
      })

      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
    }

    const cleanup = () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
      rmSync(cache, { recursive: true, force: true })
    }

    return { dir, bin, calls, runSf, cleanup }
  }

  test('consoleAt uses place()/argvIn() with -w for subdirectory bin/console, supports --host, and fails on unknown -s', async () => {
    const compose = 'services:\n  php:\n    image: php:8.4\n    volumes:\n      - .:/app\n  app:\n    image: dunglas/frankenphp:1\n    volumes:\n      - .:/app\n  db:\n    image: postgres:16\n'
    const env = setupSymfonyRepo(compose, 'api')
    const savedPath = process.env.PATH
    const savedCwd = process.cwd()

    try {
      process.env.PATH = `${env.bin}:${savedPath}`
      process.chdir(env.dir)

      const auto = await consoleAt('api')

      expect(auto.run).toEqual(['docker', 'compose', 'exec', '-T', '-w', '/app/api', '-e', 'NO_COLOR=1', '-e', 'FORCE_COLOR=0', 'php', 'bin/console'])

      const custom = await consoleAt('api', { service: 'app' })

      expect(custom.run).toEqual(['docker', 'compose', 'exec', '-T', '-w', '/app/api', '-e', 'NO_COLOR=1', '-e', 'FORCE_COLOR=0', 'app', 'bin/console'])

      const hosted = await consoleAt('api', { host: true })

      expect(hosted.run).toEqual(['env', '-C', 'api', 'php', 'bin/console'])

      const failure = async (run: Promise<unknown>) => {
        try {
          await run
        }
        catch (error) {
          return error instanceof Error ? error.message : String(error)
        }

        return ''
      }

      expect(await failure(consoleAt('api', { service: 'nope' }))).toContain('no such service, found php, app, db')
      expect(await failure(consoleAt('api', { service: 'db' }))).toContain('the service does not mount')
    }
    finally {
      process.chdir(savedCwd)
      process.env.PATH = savedPath
      env.cleanup()
    }
  })

  test('j sf -s app --json, --host --json, -s unknown failure, subdir -w, --list modes, and j sf - flags', () => {
    const compose = 'services:\n  php:\n    image: php:8.4\n    volumes:\n      - .:/app\n  app:\n    image: dunglas/frankenphp:1\n    volumes:\n      - .:/app\n'
    const env = setupSymfonyRepo(compose, 'api')

    try {
      // -s app --json works (previously failed with unknown option --json)
      const jsonApp = env.runSf(['-s', 'app', '--json'])

      expect(jsonApp.code).toBe(0)
      expect((JSON.parse(jsonApp.out) as { name: string }[]).map(item => item.name)).toEqual(['api/cache:clear', 'api/app:greet'])

      // -s unknown fails cleanly instead of falling back to php
      const badService = env.runSf(['-s', 'nope', '--json'])

      expect(badService.code).not.toBe(0)
      expect(badService.err).toContain('no such service')

      // -s app --host fails as conflicting
      const conflict = env.runSf(['-s', 'app', '--host'])

      expect(conflict.code).not.toBe(0)
      expect(conflict.err).toContain('cannot be used with')

      // Running a command in a subdirectory console passes -w /app/api
      const ran = env.runSf(['-s', 'app', 'api/cache:clear'])

      expect(ran.code).toBe(0)
      expect(ran.out).toContain('svc:app wd:/app/api')
      expect(ran.out).toContain('ran:cache:clear')

      // j sf - --host re-runs last command on local php without calling docker
      writeFileSync(env.calls, '')

      const rerunHost = env.runSf(['-', '--host'])

      expect(rerunHost.code).toBe(0)
      expect(rerunHost.out).toContain('ran:cache:clear')
      expect(rerunHost.out).not.toContain('svc:')

      // j sf - -s app re-runs last command in app service
      const rerunApp = env.runSf(['-', '-s', 'app'])

      expect(rerunApp.code).toBe(0)
      expect(rerunApp.out).toContain('svc:app wd:/app/api')

      // --host --json works on local php
      const hostJson = env.runSf(['--host', '--json'])

      expect(hostJson.code).toBe(0)
      expect((JSON.parse(hostJson.out) as { name: string }[]).map(item => item.name)).toContain('api/cache:clear')

      // --list on terminal/agent prints human table, piped --list keeps term-pick JSON
      const humanList = env.runSf(['--list'], { KIT_MODE: 'terminal' })

      expect(humanList.code).toBe(0)
      expect(humanList.out).toContain('api/cache:clear')
      expect(humanList.out).not.toContain('"typed"')

      const pipedList = env.runSf(['--list'])

      expect(pipedList.code).toBe(0)
      expect((JSON.parse(pipedList.out) as { typed: string }[]).map(item => item.typed)).toContain('api/cache:clear')
    }
    finally {
      env.cleanup()
    }
  })
})
