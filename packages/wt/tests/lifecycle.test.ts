/** addTask, removeTask, cloneData and whilePaused against fake docker and mkcert on a PATH of their own and a HOME of their own, so nothing reaches the real stack. */

import type { TCPSocketListener } from 'bun'
import type { Sandbox } from './sandbox'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { onTerminal } from '@kaynooo/cli-kit/test'
import { $ } from 'bun'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { stringToPort } from '../src/port'
import { makeSandbox } from './sandbox'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const DRIVER = join(import.meta.dir, 'sandbox_driver.ts')
const HEX_VOLUME = 'a'.repeat(64)
const IDENTITY = { GIT_AUTHOR_NAME: 'wt', GIT_AUTHOR_EMAIL: 'wt@test', GIT_COMMITTER_NAME: 'wt', GIT_COMMITTER_EMAIL: 'wt@test' }
const MAIN_CONFIG = { name: 'notes', services: { 'api-php': { networks: { default: null } }, 'mailhog': { container_name: 'notes-mailhog', ports: [{}] } }, volumes: { mailpit: {} } }
const WORKTREE_CONFIG = { ...MAIN_CONFIG, name: 'notes--planning' }
const MANIFEST = {
  root: '~/Workspace/notes',
  repos: [],
  copy: ['.env', '.docker/nginx/certs', 'api/.env.local', 'api/config/jwt', 'client/.env', 'client/.nuxtrc'],
  clone: ['mailpit'],
  certs: '.docker/nginx/certs',
  routes: [
    { host: 'notes.localhost', to: 'client' },
    { host: 'api.notes.localhost', to: 'api-php:443', passthrough: true },
    { host: 'mail.notes.localhost', to: 'mailhog:8025' },
  ],
}

interface Run {
  code: number
  out: string
  err: string
}

async function spawn(argv: string[], cwd: string, sandbox: Sandbox): Promise<Run> {
  const child = Bun.spawn(argv, { cwd, env: { ...sandbox.env, ...IDENTITY }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, out, err }
}

/** A sandbox holding the `notes` checkout wt knows by its manifest, with a git history, and every wt path at its default under the sandbox's HOME. */
async function notesSandbox() {
  const sandbox = makeSandbox()
  const workspace = join(sandbox.home, 'Workspace')
  const root = join(workspace, 'notes')
  const manifests = join(sandbox.home, '.config', 'wt', 'projects')

  mkdirSync(manifests, { recursive: true })
  writeFileSync(join(manifests, 'notes.ts'), `export default ${JSON.stringify(MANIFEST)}\n`)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'compose.yml'), 'services: {}\n')
  writeFileSync(join(root, '.gitignore'), '.env*\n.nuxtrc\n.docker/\napi/config/jwt\n')
  writeFileSync(join(root, '.env'), 'APP_HOST=notes.localhost\n')

  for (const file of ['api/.env.local', 'api/config/jwt/private.pem', 'client/.env', 'client/.nuxtrc', '.docker/nginx/certs/main.pem']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), 'x')
  }

  await $`git init -q -b main && git add -A && git commit -q -m init`.cwd(root).env({ ...sandbox.env, ...IDENTITY })

  sandbox.seed('config.json', JSON.stringify(MAIN_CONFIG))
  sandbox.seed('config-planning.json', JSON.stringify(WORKTREE_CONFIG))
  sandbox.seed('config-other.json', JSON.stringify({ ...WORKTREE_CONFIG, name: 'notes--other' }))

  return {
    sandbox,
    root,
    wt: async (...args: string[]) => spawn([process.execPath, '--no-env-file', CLI, ...args], root, sandbox),
    git: async (cwd: string, ...args: string[]) => (await $`git -C ${cwd} ${args}`.env({ ...sandbox.env, ...IDENTITY }).quiet().text()).trim(),
    dirOf: (task: string) => join(workspace, '.worktrees', 'notes', task),
    override: (id: string) => join(sandbox.home, '.local', 'share', 'wt', 'overrides', `${id}.override.yml`),
    stop: () => sandbox.remove(),
  }
}

describe('addTask', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    env.sandbox.seed('running', 'main-db\nmain-web\n')
    env.sandbox.seed('volumes', 'notes_mailpit\n')
  })

  afterAll(() => env?.stop())

  test('checks the worktree out on wt/<task> and writes its env, override with the proxy labels, and certificates', async () => {
    const { sandbox, wt, git, dirOf, override } = env
    const run = await wt('add', 'planning')

    expect(run.err).toBe('')
    expect(run.code).toBe(0)
    expect(run.out).toContain(`wt: created ${dirOf('planning')} on wt/planning`)
    expect(run.out).toContain('https://planning.notes.localhost')
    expect(run.out).toContain('wt up planning')
    expect(await git(dirOf('planning'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('wt/planning')

    const dotenv = readFileSync(join(dirOf('planning'), '.env'), 'utf8')

    expect(dotenv).toContain('APP_HOST=planning.notes.localhost')
    expect(dotenv).toContain('COMPOSE_PROJECT_NAME=notes--planning')
    expect(dotenv).toContain(`COMPOSE_FILE=compose.yml:${override('notes--planning')}`)

    const rendered = readFileSync(override('notes--planning'), 'utf8')

    expect(rendered).toContain('"mailhog":')
    expect(rendered).toContain('container_name: !reset null')
    expect(rendered).toContain('ports: !reset []')

    expect(rendered).toContain('"devproxy.wt0.host": "planning.notes.localhost"')
    expect(existsSync(join(dirOf('planning'), '.docker', 'nginx', 'certs', 'planning.notes.localhost.pem'))).toBe(true)
    expect(sandbox.forbidden()).toEqual([])
  })

  test('warns about manifest settings naming a service compose does not know', async () => {
    const { sandbox, wt } = env

    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), `export default ${JSON.stringify({ ...MANIFEST, skip: ['mailhog', 'ghost', 'worker'], run: { service: 'php', dir: '.', provision: [] } })}\n`)
    // worker sits behind a profile, so only `--profile '*'` lists it
    sandbox.seed('services', 'api-php\nmailhog\nworker\n')

    const run = await wt('add', 'planning')

    expect(run.code).toBe(0)
    expect(run.err).toContain('notes: skip names ghost, which is not a service of notes')
    expect(run.err).toContain('notes: run.service names php, which is not a service of notes')
    expect(run.err).not.toContain('names mailhog')
    expect(run.err).not.toContain('names worker')
    expect(run.err).not.toContain('names api-php')
  })

  test('warns when the dev server port is in use or another worktree\'s, and takes the one ports gives', async () => {
    const { sandbox, wt, override } = env
    const port = stringToPort('notes--planning')
    let held: TCPSocketListener | undefined

    try {
      held = Bun.listen({ hostname: '127.0.0.1', port, socket: { data: () => undefined } })
    }
    // Something else holds it already, which is as good for this test
    catch {}

    try {
      const planning = await wt('add', 'planning')

      expect(planning.code).toBe(0)
      expect(planning.err).toContain(`dev server port ${port} of planning is in use already: give it its own in the manifest's ports`)
    }
    finally {
      held?.stop(true)
    }

    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), `export default ${JSON.stringify({ ...MANIFEST, ports: { other: port } })}\n`)

    const other = await wt('add', 'other')

    expect(other.err).toContain(`dev server port ${port} of other is also the one of notes/planning: give one of them its own in the manifest's ports`)
    expect(readFileSync(override('notes--other'), 'utf8')).toContain(`"devproxy.wt0.to": "host:${port}"`)

    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), `export default ${JSON.stringify({ ...MANIFEST, ports: { other: 70000 } })}\n`)
    expect((await wt('path', '-p', 'notes')).err).toContain('notes: ports gives other 70000, expected a whole number from 1024 to 65535')
  }, 30_000)

  test('says what a new branch forks from, main\'s current commit or the ref --from names', async () => {
    const { root, wt, git, dirOf } = env
    const first = await git(root, 'rev-parse', '--short', 'HEAD')

    await git(root, 'commit', '-q', '--allow-empty', '-m', 'second')

    const second = await git(root, 'rev-parse', '--short', 'HEAD')
    const fresh = await wt('add', 'planning')

    expect(fresh.code).toBe(0)
    expect(fresh.out).toContain(`on wt/planning, forked from main (${second})`)

    const picked = await wt('add', 'other', '--from', 'HEAD~1')

    expect(picked.code).toBe(0)
    expect(picked.out).toContain(`on wt/other, forked from HEAD~1 (${first})`)
    expect(await git(dirOf('other'), 'rev-parse', '--short', 'HEAD')).toBe(first)
  })

  test('turns a task name into a label and says so, the branch following it unless named, and finds it again by the typed name', async () => {
    const { wt, git, dirOf } = env
    const added = await wt('add', 'ABC-123')

    expect(added.code).toBe(0)
    expect(added.out).toContain('wt: task ABC-123 is named abc-123')
    expect(added.out).toContain(`wt: created ${dirOf('abc-123')} on wt/abc-123`)
    expect(added.out).toContain('wt up abc-123')

    const named = await wt('add', 'feat/x', 'feat/x')

    expect(named.out).toContain(`wt: created ${dirOf('feat-x')} on feat/x`)
    expect(await git(dirOf('feat-x'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x')
    expect((await wt('path', 'ABC-123')).out).toBe(`${dirOf('abc-123')}\n`)
    expect((await wt('rm', 'ABC-123')).code).toBe(0)
    expect((await wt('rm', 'feat/x')).code).toBe(0)
    expect(existsSync(dirOf('abc-123'))).toBe(false)
  })

  test('refuses --from on a branch that already exists, before making anything', async () => {
    const { root, wt, git, dirOf } = env

    await git(root, 'branch', 'wt/planning')

    const run = await wt('add', 'planning', '--from', 'main')

    expect(run.code).toBe(1)
    expect(run.err).toContain('wt/planning already exists, so it is checked out as it is\n  hint: drop --from, or name a new branch')
    expect(existsSync(dirOf('planning'))).toBe(false)
  })

  test('refuses before making anything when a program the project needs is missing', async () => {
    const { sandbox, wt, dirOf } = env

    rmSync(join(sandbox.home, '..', 'bin', 'mkcert'))

    const run = await wt('add', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toContain('mkcert is not on PATH, https://github.com/FiloSottile/mkcert, then `mkcert -install`')
    expect(run.err).toContain('cli doctor')
    expect(existsSync(dirOf('planning'))).toBe(false)
    expect(sandbox.dockerCalls().filter(call => !call.args.startsWith('compose version'))).toEqual([])
  })

  test('reads main and the worktree through compose with the worktree\'s own project name, and the tidy env after', async () => {
    const { sandbox, wt, root, dirOf } = env

    await wt('add', 'planning')

    const configs = sandbox.dockerCalls().filter(call => call.args === 'compose config --format json')

    expect(configs.map(call => call.cwd)).toEqual([root, dirOf('planning'), dirOf('planning')])
    expect(configs[0]).toMatchObject({ composeFile: '', composeProject: '' })
    expect(configs[1]).toMatchObject({ composeFile: 'compose.yml', composeProject: 'notes--planning' })
    expect(configs[2]).toMatchObject({ composeFile: '', composeProject: '' })
  })

  test('clones main\'s volume into the worktree\'s while main\'s containers are paused, and unpauses them', async () => {
    const { sandbox, wt } = env

    await wt('add', 'planning')

    const calls = sandbox.dockerCalls()
    const created = calls.find(call => call.args.startsWith('volume create'))
    const copy = calls.find(call => call.args.startsWith('run --rm'))

    expect(created?.args).toContain('com.docker.compose.project=notes--planning')
    expect(created?.args).toEndWith('notes--planning_mailpit')
    expect(copy?.args).toContain('notes_mailpit:/from:ro')
    expect(copy?.args).toContain('notes--planning_mailpit:/to')
    expect(copy?.paused).toEqual(['main-db', 'main-web'])
    expect(calls.find(call => call.args === 'unpause main-db main-web')).toBeDefined()
    expect(sandbox.read('paused')).toBe('')
    expect(sandbox.read('volumes')).toContain('notes--planning_mailpit')
  })

  test('puts the worktree on the branch it is given', async () => {
    const { wt, git, dirOf } = env

    expect((await wt('add', 'planning', 'feature/x')).code).toBe(0)
    expect(await git(dirOf('planning'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature/x')
  })

  test('refuses a task whose folder exists already, and a worktree whose compose files do not read, naming the way out', async () => {
    const { sandbox, wt, dirOf } = env

    expect((await wt('add', 'planning')).code).toBe(0)

    const again = await wt('add', 'planning')

    expect(again.code).toBe(1)
    expect(again.err).toContain(`${dirOf('planning')} already exists`)

    sandbox.seed('config-fails-other', '')

    const broken = await wt('add', 'other')

    expect(broken.code).toBe(1)
    expect(broken.err).toContain('\n  hint: the worktree is checked out but not ready: `wt sync other -p notes` resumes it')
    expect(existsSync(dirOf('other'))).toBe(true)
  })
})

describe('removeTask', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    env.sandbox.seed('volumes', 'notes_mailpit\n')
    expect((await env.wt('add', 'planning')).code).toBe(0)
  })

  afterAll(() => env?.stop())

  function removals(): string[] {
    return env.sandbox.dockerCalls().map(call => call.args).filter(args => args.startsWith('volume rm') || args.includes('down'))
  }

  test('refuses uncommitted changes, and removes nothing', async () => {
    const { wt, dirOf, override } = env

    writeFileSync(join(dirOf('planning'), 'notes.txt'), 'wip')

    const run = await wt('rm', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toContain('uncommitted changes in root\n  hint: commit them, or pass --force to drop them')
    expect(existsSync(dirOf('planning'))).toBe(true)
    expect(existsSync(override('notes--planning'))).toBe(true)
    expect(removals()).toEqual([])
  })

  test('refuses commits on no branch, which removing would lose', async () => {
    const { wt, git, dirOf } = env

    await git(dirOf('planning'), 'switch', '-q', '--detach')
    await git(dirOf('planning'), 'commit', '-q', '--allow-empty', '-m', 'lost')

    const run = await wt('rm', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toContain('commits on no branch in root (1 commit) would be lost')
    expect(existsSync(dirOf('planning'))).toBe(true)
    expect(removals()).toEqual([])
  })

  test('stops the stack, then removes the worktree, its own volumes, files and routes, and keeps its branch', async () => {
    const { sandbox, wt, git, root, dirOf, override } = env

    sandbox.seed('containers', 'c1\n')
    sandbox.seed('mounts', `${HEX_VOLUME} notes--planning_named \n`)
    sandbox.seed('volumes', 'notes--planning_mailpit\nnotes--planning_data\nnotes_mailpit\nfixed_name_volume\n')

    const run = await wt('rm', 'planning')

    expect(run.err).toBe('')
    expect(run.code).toBe(0)
    expect(run.out).toContain('wt: removed notes--planning, its branches are kept')

    const calls = sandbox.dockerCalls().map(call => `${call.cwd} ${call.args}`)
    const listed = calls.findIndex(call => call.includes('ps -aq --filter label=com.docker.compose.project=notes--planning'))
    const down = calls.findIndex(call => call === `${dirOf('planning')} compose down --remove-orphans`)

    // The anonymous volumes are read before the containers go, as nothing ties them to the worktree afterwards
    expect(listed).toBeGreaterThanOrEqual(0)
    expect(down).toBeGreaterThan(listed)
    expect(sandbox.read('volumes').split('\n').filter(Boolean)).toEqual(['notes_mailpit', 'fixed_name_volume'])
    expect(sandbox.dockerCalls().find(call => call.args.startsWith('volume rm'))?.args).toBe(`volume rm notes--planning_mailpit notes--planning_data ${HEX_VOLUME}`)

    expect(existsSync(dirOf('planning'))).toBe(false)
    expect(existsSync(override('notes--planning'))).toBe(false)

    expect(await git(root, 'branch', '--list', 'wt/planning')).toContain('wt/planning')
    expect(await git(root, 'worktree', 'list')).not.toContain('planning')
    expect(sandbox.forbidden()).toEqual([])
  })

  test('removes it all with --force whatever the worktree holds', async () => {
    const { wt, git, dirOf } = env

    writeFileSync(join(dirOf('planning'), 'notes.txt'), 'wip')
    await git(dirOf('planning'), 'switch', '-q', '--detach')
    await git(dirOf('planning'), 'commit', '-q', '--allow-empty', '-m', 'lost')

    const run = await wt('rm', 'planning', '--force')

    expect(run.code).toBe(0)
    expect(existsSync(dirOf('planning'))).toBe(false)
  })

  test('leaves the files in place when its volumes cannot be removed', async () => {
    const { sandbox, wt, dirOf, override } = env

    sandbox.seed('volumes', 'notes--planning_mailpit\n')
    sandbox.seed('volume-rm-fails', '')

    const run = await wt('rm', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toContain('could not remove the volumes of notes--planning')
    expect(run.err).toContain('volume is in use')
    expect(existsSync(override('notes--planning'))).toBe(true)
    expect(existsSync(dirOf('planning'))).toBe(true)
  })

  test('finishes a worktree whose folder is gone, without stopping a stack there is none of', async () => {
    const { sandbox, wt, git, root, dirOf, override } = env

    await $`rm -rf ${dirOf('planning')}`.quiet()

    const run = await wt('rm', 'planning')

    expect(run.code).toBe(0)
    expect(removals().filter(args => args.includes('down'))).toEqual([])
    expect(existsSync(override('notes--planning'))).toBe(false)
    expect(await git(root, 'worktree', 'list')).not.toContain('planning')
    expect(sandbox.forbidden()).toEqual([])
  })

  test('stops the containers a worktree whose folder is gone left, by their compose project, before its volumes go', async () => {
    const { sandbox, wt, dirOf } = env

    await $`rm -rf ${dirOf('planning')}`.quiet()
    sandbox.seed('containers', 'abc123\n')

    const run = await wt('rm', 'planning')

    expect(run.code).toBe(0)
    expect(removals()[0]).toBe('compose -p notes--planning down --remove-orphans')
    expect(removals().slice(1).every(args => args.startsWith('volume rm'))).toBe(true)
    expect(sandbox.forbidden()).toEqual([])
  })

  test('says so when there is nothing under that name', async () => {
    const run = await env.wt('rm', 'nothing')

    expect(run.code).toBe(1)
    expect(run.err).toContain('no worktree nothing of notes, nothing removed')
    expect(existsSync(join(env.sandbox.home, '.cache', 'wt', 'jobs', 'notes--nothing.json'))).toBe(false)
  })
})

describe('wt prune', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    env.sandbox.seed('running', 'main-db\nmain-web\n')
    env.sandbox.seed('volumes', 'notes_mailpit\n')
  })

  afterAll(() => env?.stop())

  test('lists what a worktree deleted by hand left, removes it with -y, and leaves the worktrees there alone', async () => {
    const { sandbox, wt, git, root, dirOf, override } = env
    const state = join(sandbox.home, '.cache', 'wt')
    const jobs = join(state, 'jobs')

    expect((await wt('add', 'planning')).code).toBe(0)
    expect((await wt('add', 'other')).code).toBe(0)
    mkdirSync(join(state, 'queues', 'notes--planning.provision'), { recursive: true })
    writeFileSync(join(jobs, 'notes--planning.json'), '{}')
    writeFileSync(join(jobs, 'notes--planning.log'), '')
    rmSync(dirOf('planning'), { recursive: true, force: true })

    const listed = await wt('prune')

    expect(listed.code).toBe(0)
    expect(listed.out).toBe('notes/planning: compose override, queue, job record, volume\nnotes: 1 git worktree registration for a folder gone\n')
    expect(listed.err).toContain('nothing removed, `wt prune -y` removes it')
    expect(existsSync(override('notes--planning'))).toBe(true)

    const pruned = await wt('prune', '-y')

    expect(pruned.code).toBe(0)
    expect(existsSync(override('notes--planning'))).toBe(false)
    expect(existsSync(join(state, 'queues', 'notes--planning.provision'))).toBe(false)
    expect(existsSync(join(jobs, 'notes--planning.json'))).toBe(false)
    expect(sandbox.read('volumes')).not.toContain('notes--planning_')
    expect(await git(root, 'worktree', 'list')).not.toContain(dirOf('planning'))
    expect(existsSync(override('notes--other'))).toBe(true)
    expect((await wt('prune')).out).toBe('wt: nothing left behind\n')
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)

  test('asks on a terminal, and removes nothing when told no', async () => {
    const { sandbox, root, override } = env

    mkdirSync(dirname(override('notes--ghost')), { recursive: true })
    writeFileSync(override('notes--ghost'), '')

    await onTerminal([process.execPath, '--no-env-file', CLI, 'prune'], async ({ until, type, exited, screen }) => {
      await until('Remove it all?')
      type('n')

      expect(await exited).toBe(1)
      expect(await screen()).toContain('notes/ghost: compose override')
      expect(existsSync(override('notes--ghost'))).toBe(true)
    }, { cwd: root, env: { ...sandbox.env, ...IDENTITY }, cols: 120 })
  }, 30_000)

  test('looks at the current project only, and at every one with -a', async () => {
    const { sandbox, wt, override } = env

    mkdirSync(join(sandbox.home, 'Elsewhere', 'other', '.git'), { recursive: true })
    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'other.ts'), `export default ${JSON.stringify({ ...MANIFEST, root: '~/Elsewhere/other' })}\n`)
    mkdirSync(dirname(override('notes--ghost')), { recursive: true })
    writeFileSync(override('notes--ghost'), '')
    writeFileSync(override('other--ghost'), '')

    expect((await wt('prune')).out).toBe('notes/ghost: compose override\n')
    expect((await wt('prune', '-a')).out).toBe('notes/ghost: compose override\nother/ghost: compose override\n')
  }, 30_000)
})

describe('cd, url and tasks', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
  })

  afterAll(() => env?.stop())

  test('are listed in --help; tasks prints nothing for none and says why a manifest does not load; cd run as a program points at the wrapper', async () => {
    const { sandbox, wt, dirOf } = env
    const help = (await wt('--help')).out

    for (const heading of ['Worktrees:', 'Stack and run:', 'Inspect and navigate:', 'Setup:'])
      expect(help).toContain(heading)

    for (const command of ['cd', 'url', 'tasks'])
      expect(help).toMatch(new RegExp(`^\\s+${command}\\s`, 'm'))

    expect((await wt('add', '--help')).out).toContain('Exit codes:')

    expect(await wt('tasks')).toMatchObject({ code: 0, out: '' })
    expect((await wt('add', 'planning')).code).toBe(0)
    expect((await wt('tasks')).out).toBe('planning\n')

    const cd = await wt('cd', 'planning')

    expect(cd).toMatchObject({ code: 1, out: `${dirOf('planning')}\n` })
    expect(cd.err).toContain('cd needs the shell function')
    expect((await wt('cd', 'nothing')).err).toContain('no worktree nothing')

    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), 'export default {\n')

    const broken = await wt('tasks', '-p', 'notes')

    expect(broken.code).toBe(1)
    expect(broken.err).toContain('Expected identifier but found end of file')
  }, 30_000)
})

describe('commands checking their target before any job', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
  })

  afterAll(() => env?.stop())

  const manifest = (name: string, text: string) => writeFileSync(join(env.sandbox.home, '.config', 'wt', 'projects', `${name}.ts`), text)

  // A manifest of a second project checked out at `root`, under the sandbox's home
  const other = (root: string, extra: object = {}, name = 'other') => {
    mkdirSync(join(env.sandbox.home, root, '.git'), { recursive: true })
    manifest(name, `export default ${JSON.stringify({ ...MANIFEST, root: `~/${root}`, ...extra })}\n`)
  }

  // The notes project keeps working beside a manifest skipped, which -p still refuses by name
  const skipsOther = async (name: string, why: string) => {
    const run = await env.wt('path')

    expect(run.code).toBe(0)
    expect(run.out).toBe(`${env.root}\n`)
    expect(run.err).toContain(why)

    const named = await env.wt('path', '-p', name)

    expect(named.code).toBe(1)
    expect(named.err).toContain(why)
  }

  test('skip the second of two projects whose checkout folders compose names alike, as their worktrees would share stacks', async () => {
    other('Elsewhere/Notes.', {}, 'twin')

    const run = await env.wt('path')

    expect(run.out).toBe(`${env.root}\n`)
    expect(run.err).toContain('notes and twin both have a checkout named notes, so their worktrees would share stacks and volumes: twin skipped')
  })

  test('skip a checkout folder that leaves compose no stack name', async () => {
    other('Elsewhere/__')
    await skipsOther('other', 'other.ts: the checkout folder __ holds no letter or digit')
  })

  test('skip a manifest whose root or repos are no git checkout, as git worktree add would fail late', async () => {
    manifest('other', `export default ${JSON.stringify({ ...MANIFEST, root: '~/Gone' })}\n`)
    await skipsOther('other', `other: root ${join(env.sandbox.home, 'Gone')} is not a git checkout, the folder is missing`)

    other('Elsewhere/other', { repos: ['api'] })
    mkdirSync(join(env.sandbox.home, 'Elsewhere', 'other', 'api'))
    await skipsOther('other', 'other: repo api is not a git checkout')
  })

  test('skip a manifest that does not load or has no root, naming its file; repos and routes may be left out', async () => {
    const file = join(env.sandbox.home, '.config', 'wt', 'projects', 'other.ts')

    manifest('other', 'export default {\n')
    await skipsOther('other', `${file} does not load:`)
    // -p reads that one manifest alone
    expect((await env.wt('path', '-p', 'notes')).err).toBe('')

    manifest('other', 'export default { repos: [] }\n')
    await skipsOther('other', `${file} has no \`root\``)

    mkdirSync(join(env.sandbox.home, 'Elsewhere', 'bare', '.git'), { recursive: true })
    manifest('other', 'export default { root: \'~/Elsewhere/bare\' }\n')

    const bare = await env.wt('path', '-p', 'other')

    expect(bare.err).toBe('')
    expect(bare.out).toBe(`${join(env.sandbox.home, 'Elsewhere', 'bare')}\n`)
  })

  test('warns about a key the manifest does not know, naming it, and goes on', async () => {
    other('Elsewhere/other', { skp: ['web'], run: { service: 'php', dir: '.', provision: [], dsn: '1.1.1.1' } })

    const run = await env.wt('path', '-p', 'other')

    expect(run.code).toBe(0)
    expect(run.err).toContain('other.ts: unknown key skp, ignored')
    expect(run.err).toContain('other.ts: unknown key run.dsn, ignored')
  })

  test.each([
    [['up', 'nothing'], 'no worktree nothing'],
    [['down', 'nothing'], 'no worktree nothing'],
    [['sync', 'nothing'], 'no worktree nothing'],
    [['add', '___'], 'invalid task name "___"'],
  ])('%p fails before claiming a job, leaving no job record', async (args, message) => {
    const jobs = join(env.sandbox.home, '.cache', 'wt', 'jobs')
    const run = await env.wt(...args)

    expect(run.code).toBe(1)
    expect(run.err).toContain(message)
    expect((existsSync(jobs) ? readdirSync(jobs) : []).filter(file => file.startsWith(`notes--${args[1]}.`))).toEqual([])
  })

  test('notify a --bg refusal, as its caller may be a popup that closed meanwhile', async () => {
    const run = await env.wt('up', 'nothing', '--bg')
    const notified = env.sandbox.calls().filter(call => call.startsWith('notify-send'))

    expect(run.code).toBe(1)
    expect(notified).toHaveLength(1)
    expect(notified[0]).toContain('wt up nothing not started')
    expect(notified[0]).toContain('no worktree nothing')
  })
})

describe('whilePaused', () => {
  let sandbox: Sandbox

  beforeEach(() => {
    sandbox?.remove()
    sandbox = makeSandbox()
  })

  afterAll(() => sandbox?.remove())

  test('pauses the containers around the work and unpauses them when it fails', async () => {
    const run = await spawn([process.execPath, DRIVER, 'paused-error', 'main-db,main-web'], sandbox.home, sandbox)

    expect(run.out.trim()).toBe('copy failed')
    expect(sandbox.dockerCalls().map(call => call.args)).toEqual(['pause main-db main-web', 'unpause main-db main-web'])
    expect(sandbox.read('paused')).toBe('')
  })

  test('keeps the ids it paused in the record while the work runs, and removes it once they are unpaused', async () => {
    const record = join(sandbox.home, '.cache', 'wt', 'queues', 'notes.paused')
    const run = await spawn([process.execPath, DRIVER, 'paused-record', record], sandbox.home, sandbox)

    expect(run.out.trim()).toBe('main-db,main-web')
    expect(existsSync(record)).toBe(false)
  })

  test('runs the docker commands only for containers there are', async () => {
    await spawn([process.execPath, DRIVER, 'paused-error', ''], sandbox.home, sandbox)

    expect(sandbox.dockerCalls()).toEqual([])
  })

  test.each(['SIGTERM', 'SIGINT', 'SIGHUP'])('aborts the copies, unpauses main and exits on %s', async (signal) => {
    const run = await spawn([process.execPath, DRIVER, 'paused-signal', signal], sandbox.home, sandbox)

    expect(run.out.trim()).toBe('aborted')
    expect(run.code).toBe(128 + { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal])
    expect(sandbox.dockerCalls().map(call => call.args)).toEqual(['pause main-db main-web', 'unpause main-db main-web'])
    expect(sandbox.read('paused')).toBe('')
  })
})

describe('cloneData', () => {
  let sandbox: Sandbox
  let root: string

  const project = (clone: string[]) => ({ name: 'notes', root, repos: [], clone, routes: [] })
  const main = { name: 'notes', services: {}, volumes: { mailpit: {}, shared: { name: 'fixed_shared' }, bound: { driver_opts: { device: '/srv/data' } } } }

  async function clone(entries: string[]): Promise<{ warnings?: string[], error?: string, code: number }> {
    const run = await spawn([process.execPath, DRIVER, 'clone', JSON.stringify({ project: project(entries), task: 'planning', main })], sandbox.home, sandbox)
    const parsed = JSON.parse(run.out.trim().split('\n').at(-1)!) as string[] | { error: string }

    return Array.isArray(parsed) ? { warnings: parsed, code: run.code } : { error: parsed.error, code: run.code }
  }

  const pending = () => join(sandbox.home, '.cache', 'wt', 'notes--planning.clones-pending')

  beforeEach(() => {
    sandbox?.remove()
    sandbox = makeSandbox()
    root = join(sandbox.home, 'Workspace', 'notes')
    mkdirSync(root, { recursive: true })
  })

  afterAll(() => sandbox?.remove())

  test('unpauses the main containers a clone cut short left paused, and says so, leaving one paused by hand', async () => {
    const record = join(sandbox.home, '.cache', 'wt', 'queues', 'notes.paused')

    sandbox.seed('paused', 'left-1\nleft-2\nby-hand\n')
    mkdirSync(dirname(record), { recursive: true })
    writeFileSync(record, 'left-1\nleft-2\n')

    const { warnings } = await clone(['mailpit'])

    expect(warnings).toEqual(['clone: unpaused 2 of main\'s containers a clone cut short had left paused', 'clone: main has no volume notes_mailpit yet, the worktree starts with an empty one'])
    expect(sandbox.dockerCalls().map(call => call.args)).toContain('unpause left-1 left-2')
    expect(sandbox.read('paused')).toBe('by-hand\n')
    expect(existsSync(record)).toBe(false)
  })

  test('copies a volume of main\'s with main paused, and records nothing pending once whole', async () => {
    sandbox.seed('volumes', 'notes_mailpit\nfixed_shared\n')
    sandbox.seed('running', 'main-db\n')

    const { warnings } = await clone(['mailpit', 'shared'])

    expect(warnings).toEqual([])

    const copies = sandbox.dockerCalls().filter(call => call.args.startsWith('run --rm'))

    // The copies run side by side, so their order is not fixed
    expect(copies.map(call => call.args.match(/-v (\S+):\/from:ro/)?.[1]).sort()).toEqual(['fixed_shared', 'notes_mailpit'])
    expect(copies.every(call => call.paused.join() === 'main-db')).toBe(true)
    expect(sandbox.read('volumes')).toContain('notes--planning_shared')
    expect(existsSync(pending())).toBe(false)
    expect(sandbox.read('paused')).toBe('')
  })

  test('skips a target that exists already, copying nothing and pausing nothing', async () => {
    sandbox.seed('volumes', 'notes_mailpit\nnotes--planning_mailpit\n')
    sandbox.seed('running', 'main-db\n')

    expect((await clone(['mailpit'])).warnings).toEqual([])
    expect(sandbox.dockerCalls().filter(call => (/^(?:pause|run|volume (?:create|rm))/).test(call.args))).toEqual([])
  })

  test('keeps a failed copy pending, unpausing main, and redoes it from an empty volume the next time', async () => {
    sandbox.seed('volumes', 'notes_mailpit\n')
    sandbox.seed('running', 'main-db\n')
    sandbox.seed('run-fails', '')

    const failed = await clone(['mailpit'])

    expect(failed.code).toBe(1)
    expect(failed.error).toContain('clone failed:')
    expect(failed.error).toContain('\n`wt sync planning` starts it again')
    expect(failed.error).toContain('no space left on device')
    expect(readFileSync(pending(), 'utf8')).toBe('notes--planning_mailpit\n')
    expect(sandbox.read('paused')).toBe('')
    expect(sandbox.read('volumes')).toContain('notes--planning_mailpit')

    rmSync(join(sandbox.state, 'run-fails'))

    const before = sandbox.dockerCalls().length
    const redone = await clone(['mailpit'])
    const calls = sandbox.dockerCalls().slice(before).map(call => call.args)

    expect(redone.warnings).toEqual([])
    expect(calls.findIndex(args => args === 'volume rm notes--planning_mailpit')).toBeGreaterThanOrEqual(0)
    expect(calls.findIndex(args => args.startsWith('volume create'))).toBeGreaterThan(calls.indexOf('volume rm notes--planning_mailpit'))
    expect(existsSync(pending())).toBe(false)
  })

  test('copies a path of main\'s through a container as root, under a partial name renamed once whole', async () => {
    mkdirSync(join(root, 'data'))

    await clone(['data'])

    const copy = sandbox.dockerCalls().find(call => call.args.startsWith('run --rm'))

    expect(copy?.args).toContain(`${join(root, 'data')}:/from:ro`)
    expect(copy?.args).toContain('cp -a /from/. \'/to/data.wt-partial/\' && mv \'/to/data.wt-partial\' \'/to/data\'')
  })

  test('warns about an entry that is neither a path nor a volume, and refuses a volume that is a bind', async () => {
    expect((await clone(['nothing'])).warnings).toEqual(['clone: nothing is neither a path in main nor a volume of its stack'])
    expect((await clone(['bound'])).error).toBe('clone: volume bound is a bind to /srv/data\nlist that path in clone instead')
  })
})

describe('forgetTestDatabases', () => {
  let sandbox: Sandbox
  let root: string

  const markers = () => join(sandbox.home, '.cache', 'wt')
  const project = () => ({ name: 'notes', root, repos: [], routes: [] })

  async function forget(task: string) {
    return spawn([process.execPath, DRIVER, 'forget', JSON.stringify({ project: project(), task })], sandbox.home, sandbox)
  }

  beforeEach(() => {
    sandbox?.remove()
    sandbox = makeSandbox()
    root = join(sandbox.home, 'Workspace', 'notes')
    mkdirSync(markers(), { recursive: true })

    for (const marker of ['notes--zz-forget.test-aaa', 'notes--zz-forget.test-bbb', 'notes--zz-forget.setup', 'notes--other.test-aaa'])
      writeFileSync(join(markers(), marker), '')
  })

  afterAll(() => sandbox?.remove())

  test('drops the databases ending in the worktree\'s token from the project\'s test server, and its provisioning markers, and nothing else', async () => {
    sandbox.seed('test-db-id', 'abc123\n')
    sandbox.seed('databases', 'postgres\napp_test\napp_testzz_forget\nbilling_testzz_forget\napp_testother\napp_testforget\n')

    const run = await forget('zz-forget')

    expect(run.code).toBe(0)
    expect(sandbox.read('databases')).toBe('postgres\napp_test\napp_testother\napp_testforget\n')

    const drops = sandbox.dockerCalls().filter(call => call.args.includes('dropdb'))

    expect(drops.map(call => call.args.split(' ').at(-1)).sort()).toEqual(['app_testzz_forget', 'billing_testzz_forget'])
    expect(drops.every(call => call.args.startsWith('exec wt-notes-test-db '))).toBe(true)
    expect(readdirSync(markers()).filter(name => name.endsWith('.test-aaa') || name.endsWith('.test-bbb') || name.endsWith('.setup')).sort()).toEqual(['notes--other.test-aaa', 'notes--zz-forget.setup'])
    expect(sandbox.forbidden()).toEqual([])
  })

  test('only removes the markers when the test server is not running', async () => {
    sandbox.seed('databases', 'app_testzz_forget\n')

    await forget('zz-forget')

    expect(sandbox.dockerCalls().some(call => call.args.startsWith('exec'))).toBe(false)
    expect(sandbox.read('databases')).toBe('app_testzz_forget\n')
    expect(existsSync(join(markers(), 'notes--zz-forget.test-aaa'))).toBe(false)
    expect(existsSync(join(markers(), 'notes--other.test-aaa'))).toBe(true)
  })
})

describe('writeStackCerts', () => {
  let sandbox: Sandbox

  const task = 'zzroutes'
  const workspace = () => join(sandbox.home, 'Workspace')
  const dir = () => join(workspace(), '.worktrees', 'notes', task, '.docker', 'certs')
  const name = `${task}.notes.localhost`
  const project = { name: 'notes', repos: [], certs: '.docker/certs', routes: [{ host: 'notes.localhost', to: 'api-nginx:443', passthrough: true }] }
  const certs = async () => spawn([process.execPath, DRIVER, 'stack-certs', JSON.stringify({ project: { ...project, root: join(workspace(), 'notes') }, task })], sandbox.home, sandbox)
  const mkcerts = () => sandbox.calls().filter(call => call.startsWith('mkcert'))

  beforeEach(() => {
    sandbox?.remove()
    sandbox = makeSandbox()
    mkdirSync(dir(), { recursive: true })
    writeFileSync(join(dir(), `${name}.pem`), 'cert')
    writeFileSync(join(dir(), `${name}-key.pem`), 'key')
  })

  afterAll(() => sandbox?.remove())

  test('keeps a host\'s pair of the stack\'s own nginx when whole', async () => {
    expect((await certs()).code).toBe(0)
    expect(mkcerts()).toEqual([])
  })

  test.each([['the key', '-key'], ['the certificate', '']])('issues the pair again when %s alone is gone', async (_, gone) => {
    rmSync(join(dir(), `${name}${gone}.pem`))

    expect((await certs()).code).toBe(0)
    expect(mkcerts()).toHaveLength(1)
    expect(mkcerts()[0]).toContain(`-cert-file ${join(dir(), `${name}.pem`)} -key-file ${join(dir(), `${name}-key.pem`)} ${name}`)
    expect(readFileSync(join(dir(), `${name}.pem`), 'utf8')).toBe('cert\n')
    expect(readFileSync(join(dir(), `${name}-key.pem`), 'utf8')).toBe('key\n')
  })
})

describe('cloneData of two worktrees of one project', () => {
  let sandbox: Sandbox
  let root: string

  const clone = async (task: string) => spawn([process.execPath, DRIVER, 'clone', JSON.stringify({ project: { name: 'notes', root, repos: [], clone: ['mailpit'], routes: [] }, task, main: { name: 'notes', services: {}, volumes: { mailpit: {} } } })], sandbox.home, sandbox)

  beforeEach(() => {
    sandbox?.remove()
    sandbox = makeSandbox()
    root = join(sandbox.home, 'Workspace', 'notes')
    mkdirSync(root, { recursive: true })
    sandbox.seed('volumes', 'notes_mailpit\n')
    sandbox.seed('running', 'main-db\n')
    sandbox.seed('delay-run', '1.5')
  })

  afterAll(() => sandbox?.remove())

  test('never has main paused by one while the other copies: the pause and unpause pairs do not interleave', async () => {
    const first = clone('zzclonea')

    // The pause call is logged before the fake docker writes its state, so the state itself is what is waited for.
    for (let tries = 0; tries < 200 && sandbox.read('paused') !== 'main-db\n'; tries++)
      await Bun.sleep(50)

    // The first is mid-copy, main paused
    expect(sandbox.read('paused')).toBe('main-db\n')

    const second = clone('zzcloneb')
    const [one, two] = await Promise.all([first, second])

    expect(one.code).toBe(0)
    expect(two.code).toBe(0)
    expect(two.err).toContain('wt: notes\'s main is busy cloning zzclonea, waiting')

    const pauses = sandbox.dockerCalls().filter(call => (/^(?:pause|unpause) /).test(call.args))

    expect(pauses.map(call => call.args)).toEqual(['pause main-db', 'unpause main-db', 'pause main-db', 'unpause main-db'])
    // Each pause found main running, so none was cut across the other's copy
    expect(pauses.filter(call => call.args.startsWith('pause ')).map(call => call.paused)).toEqual([[], []])

    const copies = sandbox.dockerCalls().filter(call => call.args.startsWith('run --rm'))

    expect(copies).toHaveLength(2)
    expect(copies.every(call => call.paused.join() === 'main-db')).toBe(true)
    expect(sandbox.read('volumes')).toContain('notes--zzclonea_mailpit')
    expect(sandbox.read('volumes')).toContain('notes--zzcloneb_mailpit')
    expect(sandbox.read('paused')).toBe('')
  }, 30_000)
})

describe('wt sync as a job', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    env.sandbox.seed('config-zzsync.json', JSON.stringify({ ...MAIN_CONFIG, name: 'notes--zzsync' }))
  })

  afterAll(() => env?.stop())

  test('holds the worktree stack\'s lock while it runs, so a second sync is refused, and records how it ended', async () => {
    const { sandbox, wt } = env
    const jobs = join(sandbox.home, '.cache', 'wt', 'jobs')

    expect((await wt('add', 'zzsync')).code).toBe(0)
    expect(JSON.parse(readFileSync(join(jobs, 'notes--zzsync.json'), 'utf8'))).toMatchObject({ ref: 'notes/zzsync', verb: 'add', code: 0 })
    sandbox.seed('delay-config', '0.7')

    const first = wt('sync', 'zzsync')

    for (let tries = 0; tries < 100 && !existsSync(join(jobs, 'notes--zzsync.lock')); tries++)
      await Bun.sleep(100)

    expect(existsSync(join(jobs, 'notes--zzsync.lock'))).toBe(true)

    const refused = await wt('sync', 'zzsync')

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('notes/zzsync is already syncing')
    expect(refused.out).toBe('')

    const done = await first

    expect(done.code).toBe(0)
    expect(existsSync(join(jobs, 'notes--zzsync.lock'))).toBe(false)
    expect(JSON.parse(readFileSync(join(jobs, 'notes--zzsync.json'), 'utf8'))).toMatchObject({ ref: 'notes/zzsync', verb: 'sync', code: 0 })

    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)

  test('is refused while any action holds the stack, naming it', async () => {
    const { sandbox, wt } = env
    const jobs = join(sandbox.home, '.cache', 'wt', 'jobs')

    mkdirSync(env.dirOf('zzsync'), { recursive: true })
    mkdirSync(jobs, { recursive: true })
    writeFileSync(join(jobs, 'notes--zzsync.lock'), String(process.pid))
    writeFileSync(join(jobs, 'notes--zzsync.json'), JSON.stringify({ ref: 'notes/zzsync', verb: 'up', pid: process.pid, startedAt: Date.now(), log: '' }))

    const refused = await wt('sync', 'zzsync')

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('notes/zzsync is already coming up')
    expect(sandbox.dockerCalls()).toEqual([])
  })
})

describe('a config runner', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  // Logs what it was asked and the locks it runs under; as `down`, it brings the stack up again through wt, as a runner calling back into wt would.
  function writeRunner(): string {
    const script = join(env.sandbox.state, 'runner')

    writeFileSync(script, `#!/bin/sh
echo "runner $* held=$WT_JOBS_HELD" >> "$FAKE_DIR/calls.log"
[ "$1" = down ] && exec "${process.execPath}" --no-env-file "${CLI}" up "$3"
exit 0
`, { mode: 0o755 })

    return script
  }

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()

    const runner = writeRunner()
    const config = { runner: { up: [runner, 'up', '{project}/{task}'], down: [runner, 'down', '{project}/{task}', '{task}'], removed: [runner, 'removed', '{id}'] } }

    writeFileSync(join(env.sandbox.home, '.config', 'wt', 'config.ts'), `export default ${JSON.stringify(config)}\n`)
  })

  afterAll(() => env?.stop())

  test('runs the config\'s commands in place of compose, and a wt command they run works inside the job holding the stack', async () => {
    const { sandbox, wt } = env
    const lock = join(sandbox.home, '.cache', 'wt', 'jobs', 'notes--planning.lock')

    expect((await wt('add', 'planning')).code).toBe(0)
    expect((await wt('up', 'planning')).code).toBe(0)

    const run = await wt('rm', 'planning')

    expect(run.err).toBe('')
    expect(run.code).toBe(0)
    // Each entry names its holder's pid, which differs between the up and the rm
    expect(sandbox.calls().filter(call => call.startsWith('runner')).map(call => call.replace(/held=\d+ /, 'held='))).toEqual([
      `runner up notes/planning held=${lock}`,
      `runner down notes/planning planning held=${lock}`,
      `runner up notes/planning held=${lock}`,
      `runner removed notes--planning held=${lock}`,
    ])
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose up') || call.args.startsWith('compose down'))).toEqual([])
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)
})

describe('a config runner naming no executable', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    writeFileSync(join(env.sandbox.home, '.config', 'wt', 'config.ts'), `export default ${JSON.stringify({ runner: { up: ['no-such-runner', 'up'] } })}\n`)
  })

  afterAll(() => env?.stop())

  test('fails naming the command and the config, with no stack trace', async () => {
    const { wt } = env

    expect((await wt('add', 'planning')).code).toBe(0)

    const run = await wt('up', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toBe(`error: wt up: \`no-such-runner\` is not on PATH\n  hint: fix runner.up in ${join(env.sandbox.home, '.config', 'wt', 'config.ts')}\n`)
  }, 30_000)
})

describe('wt run', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
  })

  afterAll(() => env?.stop())

  // The planning worktree, with a run service and a test database answering
  async function runnable() {
    const { sandbox, wt, dirOf, root } = env
    const manifest = join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts')

    writeFileSync(manifest, `export default ${JSON.stringify({ ...MANIFEST, run: { service: 'api-php', dir: 'api', provision: ['true'] } })}\n`)
    expect((await wt('add', 'planning')).code).toBe(0)
    writeFileSync(join(dirOf('planning'), 'api', '.env.dist'), 'DATABASE_URL=postgresql://app:pw@db:5432/app\n')
    sandbox.seed('config-notes.json', JSON.stringify({ ...MAIN_CONFIG, services: { ...MAIN_CONFIG.services, 'api-php': { volumes: [{ type: 'bind', source: join(root, 'api'), target: '/app' }] }, 'db': { image: 'postgres:16' } } }))
    sandbox.seed('test-db-id', 'abcdef1234567890')
  }

  test('keeps wt rm off the worktree while it runs, forced or not', async () => {
    const { sandbox, wt, dirOf } = env
    const runs = join(sandbox.home, '.cache', 'wt', 'queues', 'notes--planning.runs')

    await runnable()
    sandbox.seed('delay-run', '2')

    const running = wt('run', 'planning', '--', 'phpunit')

    for (let tries = 0; tries < 100 && !(existsSync(runs) && readdirSync(runs).length); tries++)
      await Bun.sleep(20)

    const refused = await wt('rm', 'planning', '--force')

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('planning is in use by wt run (`phpunit`)\n  hint: remove it once that ends')
    expect(existsSync(dirOf('planning'))).toBe(true)
    expect((await running).code).toBe(0)
    expect((await wt('rm', 'planning', '--force')).code).toBe(0)
  }, 30_000)

  test('a repeat on an unchanged stack makes one docker call before the command', async () => {
    const { sandbox, wt, root } = env

    await runnable()

    const commands = () => sandbox.dockerCalls().map(call => call.args).filter(args => !args.startsWith('run --rm') || args.endsWith(' check'))

    const added = commands().length

    expect((await wt('run', 'planning', '--', 'check')).code).toBe(0)

    const first = commands()

    expect(first.slice(added).filter(args => args.startsWith('compose config'))).toHaveLength(1)
    expect((await wt('run', 'planning', '--', 'check')).code).toBe(0)
    expect(commands().slice(first.length).map(args => args.split(' ').slice(0, 2).join(' '))).toEqual(['exec wt-notes-test-db', 'run --rm'])

    // A compose file changed is read again; with no .env the cache still holds
    const configReads = () => commands().filter(args => args.startsWith('compose config')).length
    const before = configReads()

    writeFileSync(join(root, 'compose.yml'), 'services: { db: {} }\n')
    rmSync(join(root, '.env'))
    expect((await wt('run', 'planning', '--', 'check')).code).toBe(0)
    expect((await wt('run', 'planning', '--', 'check')).code).toBe(0)
    expect(configReads()).toBe(before + 1)
  }, 30_000)

  test('runs directly in run.dir without starting Postgres when .env exists without DATABASE_URL', async () => {
    const { sandbox, wt, dirOf } = env
    const manifest = join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts')

    writeFileSync(manifest, `export default ${JSON.stringify({ ...MANIFEST, run: { service: 'api-php', dir: 'api', provision: ['true'], env: { APP_ENV: 'test' } } })}\n`)
    expect((await wt('add', 'planning')).code).toBe(0)
    writeFileSync(join(dirOf('planning'), 'api', '.env'), 'APP_DEBUG=1\n')

    const before = sandbox.dockerCalls().length
    const ran = await wt('run', 'planning', '--', 'sh', '-c', 'printf "%s:%s" "$PWD" "$APP_ENV"')

    expect(ran.err).toBe('')
    expect(ran.code).toBe(0)
    expect(ran.out).toBe(`${join(dirOf('planning'), 'api')}:test`)
    expect(sandbox.dockerCalls().slice(before)).toEqual([])
  }, 30_000)
})

describe('a wt config that does not load', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    writeFileSync(join(env.sandbox.home, '.config', 'wt', 'config.ts'), 'export default {\n')
  })

  afterAll(() => env?.stop())

  test('notifies a --bg command it refuses, like any other refusal', async () => {
    const run = await env.wt('up', 'planning', '--bg')
    const notified = env.sandbox.calls().filter(call => call.startsWith('notify-send'))

    expect(run.code).toBe(1)
    expect(run.err).toContain('config.ts does not load')
    expect(notified).toHaveLength(1)
    expect(notified[0]).toContain('wt up planning not started')
    expect(notified[0]).toContain('config.ts does not load')
  })
})

describe('locate', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    // A second project, so a cwd matching neither is not settled by there being only one
    mkdirSync(join(env.sandbox.home, 'Elsewhere', 'other', '.git'), { recursive: true })
    writeFileSync(join(env.sandbox.home, '.config', 'wt', 'projects', 'other.ts'), `export default ${JSON.stringify({ ...MANIFEST, root: '~/Elsewhere/other' })}\n`)
  })

  afterAll(() => env?.stop())

  // wt run from `cwd` by sh, whose PWD keeps the path once the folder is deleted
  const wtIn = async (cwd: string, script: string, ...args: string[]) => spawn(['sh', '-c', `cd "$0" && ${script} exec "$@"`, cwd, process.execPath, '--no-env-file', CLI, ...args], env.sandbox.home, env.sandbox)

  test('finds the project of a cwd under a root the manifest names through a symlink', async () => {
    const { sandbox, wt, root, dirOf } = env

    symlinkSync(join(sandbox.home, 'Workspace'), join(sandbox.home, 'Linked'))
    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), `export default ${JSON.stringify({ ...MANIFEST, root: '~/Linked/notes' })}\n`)

    expect((await wt('add', 'planning')).code).toBe(0)

    const main = await wtIn(root, '', 'tasks')

    expect(main.err).toBe('')
    expect(main.out).toBe('planning\n')
    expect((await wtIn(dirOf('planning'), '', 'path')).out).toBe(`${join(sandbox.home, 'Linked', 'notes')}\n`)
  }, 30_000)

  test('reads a deleted cwd as the worktree it was, and says so when it was none', async () => {
    const { sandbox, wt, dirOf } = env

    expect((await wt('add', 'planning')).code).toBe(0)

    const gone = await wtIn(dirOf('planning'), `rm -rf "${dirOf('planning')}" &&`, 'up')

    expect(gone.code).toBe(1)
    expect(gone.err).toContain('no worktree planning')

    const nowhere = join(sandbox.home, 'tmp-gone')

    mkdirSync(nowhere)

    const lost = await wtIn(nowhere, `rmdir "${nowhere}" &&`, 'tasks')

    expect(lost.err).toContain(`the current directory ${nowhere} is gone\n  hint: cd into a project or worktree, or pass --project`)
    expect(lost.err).not.toContain('ENOENT')
  }, 30_000)
})

describe('up and down with no runner', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    writeFileSync(join(env.sandbox.home, '.config', 'wt', 'projects', 'notes.ts'), `export default ${JSON.stringify({ ...MANIFEST, setup: ['echo ran >> setup.log'] })}\n`)
  })

  afterAll(() => env?.stop())

  test('bring the proxy up, then compose up in the worktree and its setup once; down is compose down there', async () => {
    const { sandbox, wt, dirOf } = env

    expect((await wt('add', 'planning')).code).toBe(0)
    expect((await wt('up', 'planning')).code).toBe(0)
    expect((await wt('up', 'planning')).code).toBe(0)
    expect((await wt('down', 'planning')).code).toBe(0)

    const stack = sandbox.dockerCalls().filter(call => call.args.startsWith('compose up') || call.args.startsWith('compose down'))

    expect(stack.map(call => `${call.cwd} ${call.args}`)).toEqual([
      `${dirOf('planning')} compose up -d --build`,
      `${dirOf('planning')} compose up -d --build`,
      `${dirOf('planning')} compose down --remove-orphans`,
    ])
    expect(sandbox.calls().filter(call => call.startsWith('devproxy'))).toEqual(['devproxy up', 'devproxy up'])
    expect(readFileSync(join(dirOf('planning'), 'setup.log'), 'utf8')).toBe('ran\n')
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)

  test('down stops a stack whose folder was removed by hand, by its compose project name', async () => {
    const { sandbox, wt, dirOf } = env

    expect((await wt('add', 'planning')).code).toBe(0)
    rmSync(dirOf('planning'), { recursive: true })

    const nothing = await wt('down', 'planning')

    expect(nothing.code).toBe(1)
    expect(nothing.err).toContain('no worktree planning')

    sandbox.seed('compose-ls.json', JSON.stringify([{ Name: 'notes--planning', Status: 'exited(2)' }]))

    expect((await wt('down', 'planning')).code).toBe(0)
    expect(sandbox.dockerCalls().filter(call => call.args.includes('down')).map(call => call.args)).toEqual(['compose -p notes--planning down --remove-orphans'])
  }, 30_000)

  test('add --up starts the stack it made; up and down --all act on every worktree of the project in turn', async () => {
    const { sandbox, wt, dirOf } = env
    const stackCalls = () => sandbox.dockerCalls().filter(call => call.args.startsWith('compose up') || call.args.startsWith('compose down')).map(call => `${call.cwd} ${call.args}`)

    const added = await wt('add', 'planning', '--up')

    expect(added.code).toBe(0)
    expect(added.out).not.toContain('wt up planning')
    expect(stackCalls()).toEqual([`${dirOf('planning')} compose up -d --build`])

    expect((await wt('add', 'other')).code).toBe(0)
    expect((await wt('down', '--all')).code).toBe(0)
    expect((await wt('up', '--all')).code).toBe(0)
    expect(stackCalls().slice(1)).toEqual([
      `${dirOf('other')} compose down --remove-orphans`,
      `${dirOf('planning')} compose down --remove-orphans`,
      `${dirOf('other')} compose up -d --build`,
      `${dirOf('planning')} compose up -d --build`,
    ])

    // One that fails does not stop the others
    sandbox.seed('down-fails-other', '')

    const partly = await wt('down', '--all')

    expect(partly.code).toBe(1)
    expect(partly.err).toContain('down failed for other')
    expect(stackCalls().at(-1)).toBe(`${dirOf('planning')} compose down --remove-orphans`)

    const both = await wt('up', 'planning', '--all')

    expect(both.code).toBe(2)
    expect(both.err).toContain('wt up takes a task or --all, not both')
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)

  test('add --up --bg notifies the stack is up, under a verb of its own', async () => {
    const { sandbox, wt, dirOf } = env
    const lock = join(sandbox.home, '.cache', 'wt', 'jobs', 'notes--planning.lock')

    expect((await wt('add', 'planning', '--up', '--bg')).out).toContain('wt: add --up notes/planning runs out of sight')

    for (let tries = 0; tries < 100 && (existsSync(lock) || !sandbox.calls().some(call => call.startsWith('notify-send'))); tries++)
      await Bun.sleep(100)

    const notified = sandbox.calls().filter(call => call.startsWith('notify-send'))

    expect(notified).toHaveLength(1)
    expect(notified[0]).toContain('notes/planning is up')
    expect(notified[0]).toContain('The worktree is made and its stack came up')
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose up')).map(call => call.cwd)).toEqual([dirOf('planning')])
    expect((await wt('ls')).out).toContain('add --up ok just now')
  }, 30_000)

  test('ls lists the checkouts under a header, with how each worktree\'s last job ended', async () => {
    const { wt } = env

    expect((await wt('add', 'planning')).code).toBe(0)
    expect((await wt('add', 'other')).code).toBe(0)
    expect((await wt('up', 'planning')).code).toBe(0)

    const [header, ...rows] = (await wt('ls')).out.trim().split('\n')

    expect(header).toMatch(/^up\s+project\s+task\s+branch\s+sync\s+url\s+job\s+changes$/)
    expect(rows.find(row => row.includes('wt/planning'))).toContain('up ok just now')
    expect(rows.find(row => row.includes('wt/other'))).toContain('add ok just now')
  }, 30_000)

  test('open starts the browser on the worktree\'s main URL, main\'s from main\'s checkout', async () => {
    const { sandbox, wt } = env
    const browser = join(sandbox.state, 'browser')
    const opened = async (count: number) => {
      for (let tries = 0; tries < 50 && sandbox.calls().length < count; tries++)
        await Bun.sleep(20)

      return sandbox.calls()
    }

    writeFileSync(browser, '#!/bin/sh\necho "browser $*" >> "$FAKE_DIR/calls.log"\n', { mode: 0o755 })
    sandbox.env.BROWSER = browser
    expect((await wt('add', 'planning')).code).toBe(0)

    const before = sandbox.calls().length
    const run = await wt('open', 'planning')

    expect(run).toMatchObject({ code: 0, out: 'wt: opened https://planning.notes.localhost\n' })
    expect((await wt('open')).code).toBe(0)
    expect((await opened(before + 2)).slice(before).sort()).toEqual(['browser https://notes.localhost', 'browser https://planning.notes.localhost'])
    expect((await wt('open', 'nothing')).err).toContain('no worktree nothing')
  }, 30_000)

  test('logs prints the last --bg job\'s log, noting a later job run in a terminal, and -f follows the compose logs', async () => {
    const { sandbox, wt, dirOf } = env
    const jobs = join(sandbox.home, '.cache', 'wt', 'jobs')

    expect((await wt('add', 'planning')).code).toBe(0)

    const none = await wt('logs', 'planning')

    expect(none.code).toBe(1)
    expect(none.err).toContain('no job of notes/planning ran with --bg, which alone keeps a log')

    writeFileSync(join(jobs, 'notes--planning.log'), 'compose said this\n')
    writeFileSync(join(jobs, 'notes--planning.json'), JSON.stringify({ ref: 'notes/planning', verb: 'up', pid: 1, startedAt: 0, endedAt: Date.now(), code: 0, log: join(jobs, 'notes--planning.log') }))

    const shown = await wt('logs', 'planning')

    expect(shown).toMatchObject({ code: 0, out: 'compose said this\n', err: '' })

    expect((await wt('down', 'planning')).code).toBe(0)

    const noted = await wt('logs', 'planning')

    expect(noted.out).toBe('compose said this\n')
    expect(noted.err).toContain('the last job (down ok just now) ran in a terminal; this log is of the last --bg one')

    expect((await wt('logs', 'planning', '-f')).code).toBe(0)
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose logs')).map(call => `${call.cwd} ${call.args}`)).toEqual([`${dirOf('planning')} compose logs --follow --tail 100`])
  }, 30_000)

  test('run up and rm with --bg as detached jobs, their output in the job log, a notification once up', async () => {
    const { sandbox, wt, dirOf } = env
    const jobs = join(sandbox.home, '.cache', 'wt', 'jobs')
    const job = join(jobs, 'notes--planning.json')
    const lock = join(jobs, 'notes--planning.lock')
    const settled = async (done: () => boolean) => {
      for (let tries = 0; tries < 100 && !done(); tries++)
        await Bun.sleep(100)
    }

    expect((await wt('add', 'planning')).code).toBe(0)

    const up = await wt('up', 'planning', '--bg')

    expect(up.code).toBe(0)
    expect(up.out).toContain(`wt: up notes/planning runs out of sight, its output in ${join(jobs, 'notes--planning.log')}`)
    // The job releases its lock before it notifies, so the wait is on both.
    await settled(() => !existsSync(lock) && sandbox.calls().some(call => call.startsWith('notify-send')))
    expect(JSON.parse(readFileSync(job, 'utf8'))).toMatchObject({ ref: 'notes/planning', verb: 'up', code: 0 })
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose up')).map(call => call.cwd)).toEqual([dirOf('planning')])
    const notified = sandbox.calls().filter(call => call.startsWith('notify-send'))

    expect(notified).toHaveLength(1)
    expect(notified[0]).toContain('notes/planning is up')

    // Without notify-send, macOS's osascript tells it; with neither, the detach line points at `wt ls`
    const bin = join(sandbox.home, '..', 'bin')

    rmSync(join(bin, 'notify-send'))
    writeFileSync(join(bin, 'osascript'), '#!/bin/sh\nprintf \'osascript %s\\n\' "$*" >> "$FAKE_DIR/calls.log"\n', { mode: 0o755 })

    const again = await wt('up', 'planning', '--bg')

    expect(again.out).not.toContain('wt ls')
    await settled(() => !existsSync(lock) && sandbox.calls().some(call => call.startsWith('osascript')))
    expect(sandbox.calls().find(call => call.startsWith('osascript'))).toContain('wt: notes/planning is up')

    rmSync(join(bin, 'osascript'))
    expect((await wt('up', 'planning', '--bg')).out).toContain('nothing here notifies its end, `wt ls` shows how it went')
    await settled(() => !existsSync(lock))

    // The setup's log left the tree dirty: refused before any job starts, rather than failing out of sight
    const refused = await wt('rm', 'planning', '--bg')

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('uncommitted changes in root')
    expect(JSON.parse(readFileSync(job, 'utf8'))).toMatchObject({ verb: 'up' })

    expect((await wt('rm', 'planning', '--bg', '--force')).code).toBe(0)
    // The job releases its lock before the removal forgets its jobs, so the wait is on the job record.
    await settled(() => !existsSync(dirOf('planning')) && !existsSync(job))
    expect(existsSync(dirOf('planning'))).toBe(false)
    // A removal that worked forgets the worktree's jobs
    expect(existsSync(job)).toBe(false)
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose down'))).toHaveLength(1)
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)

  test('refuses, saying why, to start routed services on a proxy network nothing created', async () => {
    const { sandbox, wt } = env

    expect((await wt('add', 'planning')).code).toBe(0)
    rmSync(join(sandbox.home, '.config', 'devproxy', 'config.ts'))

    const run = await wt('up', 'planning')

    expect(run.code).toBe(1)
    expect(run.err).toContain('the routed services join the proxy network, which does not exist: install and configure devproxy, or set proxyNetwork in')
    expect(sandbox.dockerCalls().filter(call => call.args.startsWith('compose up'))).toEqual([])
  }, 30_000)
})

describe('wt init', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
  })

  afterAll(() => env?.stop())

  test('drafts a JSON .wt.json manifest for a checkout no tool knows, or <manifests>/<name>.json when --name says otherwise', async () => {
    const { sandbox, wt, root } = env

    sandbox.seed('devproxy-hosts', JSON.stringify([{ host: 'mail.notes.localhost', group: 'docker-notes', to: 'http://notes-mailhog:8025', passthrough: false }]))

    const printed = await wt('init', root, '--print', '--name', 'other')

    expect(printed.err).toBe('')
    expect(printed.code).toBe(0)
    expect(JSON.parse(printed.out)).toMatchObject({
      root: '~/Workspace/notes',
      repos: [],
      copy: ['.env'],
      setup: [],
      routes: [{ host: 'mail.notes.localhost', to: 'mailhog:8025' }],
    })
    expect(existsSync(join(sandbox.home, '.config', 'wt', 'projects', 'other.json'))).toBe(false)

    rmSync(join(sandbox.home, '.config', 'wt', 'projects'), { recursive: true })

    expect((await wt('init', root)).code).toBe(0)
    expect(`${readFileSync(join(root, '.wt.json'), 'utf8')}\n`).toBe(printed.out)
    expect(existsSync(join(sandbox.home, '.config', 'wt', 'projects', 'tsconfig.json'))).toBe(false)
  }, 30_000)

  test('says why the draft has no routes, and names a host of main it cannot place', async () => {
    const { sandbox, wt, root } = env

    expect((await wt('init', root, '--print')).err).toContain('devproxy serves no hosts, so the draft has no routes')

    sandbox.seed('devproxy-hosts', JSON.stringify([
      { host: 'ghost.notes.localhost', group: 'docker-notes', to: 'http://gone:80', passthrough: false },
      { host: 'app.other.localhost', group: 'docker-other', to: 'http://other-web:80', passthrough: false },
    ]))

    const unplaced = await wt('init', root, '--print')

    expect(unplaced.code).toBe(0)
    expect(unplaced.err).toContain('devproxy serves ghost.notes.localhost from notes\'s labels, to http://gone:80, which is no service of it: add its route by hand')
    expect(unplaced.err).not.toContain('app.other.localhost')
    expect(unplaced.err).toContain('none of the hosts devproxy serves leads to notes')

    rmSync(join(sandbox.home, '.config', 'devproxy', 'config.ts'))

    expect((await wt('init', root, '--print')).err).toContain('devproxy is not installed or has no config')
    expect(sandbox.forbidden()).toEqual([])
  }, 30_000)
})

describe('wt ls --json', () => {
  let env: Awaited<ReturnType<typeof notesSandbox>>

  beforeEach(async () => {
    env?.stop()
    env = await notesSandbox()
    env.sandbox.seed('volumes', 'notes_mailpit\n')
  })

  afterAll(() => env?.stop())

  // The shape Herdr's Worktrees section parses
  test('lists main and each worktree of the project the directory is in, every key a reader relies on set', async () => {
    const { sandbox, wt, root, dirOf } = env

    expect((await wt('add', 'planning')).code).toBe(0)
    sandbox.seed('compose-ls.json', JSON.stringify([{ Name: 'notes--planning', Status: 'running(2)' }]))

    const run = await wt('ls', '--json')

    expect(run.err).toBe('')
    expect(run.code).toBe(0)
    expect(JSON.parse(run.out)).toEqual({
      project: 'notes',
      checkouts: [
        { project: 'notes', task: 'main', dir: root, branch: 'main', ahead: 0, behind: 0, url: 'https://notes.localhost', running: false, dirty: 0, unbranched: 0, session: 'notes', job: '' },
        { project: 'notes', task: 'planning', dir: dirOf('planning'), branch: 'wt/planning', ahead: 0, behind: 0, url: 'https://planning.notes.localhost', running: true, dirty: 0, unbranched: 0, session: 'notes--planning', job: 'add ok just now' },
      ],
    })
  }, 30_000)

  test('prints a failure as JSON too', async () => {
    const run = await env.wt('ls', '--json', '-p', 'nothing')

    expect(run.code).toBe(1)
    expect(JSON.parse(run.err)).toMatchObject({ error: expect.stringContaining('nothing') })
  })

  test('finds main running under the name compose gives a folder with capitals and dots', async () => {
    const { sandbox, wt } = env
    const caps = join(sandbox.home, 'Workspace', 'Caps.Dir')

    mkdirSync(caps)
    await $`git init -q -b main`.cwd(caps).env({ ...sandbox.env, ...IDENTITY })
    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'caps.ts'), `export default ${JSON.stringify({ ...MANIFEST, root: '~/Workspace/Caps.Dir' })}\n`)
    sandbox.seed('compose-ls.json', JSON.stringify([{ Name: 'capsdir', Status: 'running(1)' }]))

    const run = await wt('ls', '--json', '-p', 'caps')

    expect(run.code).toBe(0)
    expect((JSON.parse(run.out) as { checkouts: { task: string, running: boolean }[] }).checkouts).toMatchObject([{ task: 'main', running: true }])
  }, 30_000)

  test('lists all projects outside any project, matching human wt ls', async () => {
    const { sandbox, wt } = env
    const otherRoot = join(sandbox.home, 'Elsewhere', 'other')

    mkdirSync(otherRoot, { recursive: true })
    await $`git init -q -b main && git commit -q --allow-empty -m init`.cwd(otherRoot).env({ ...sandbox.env, ...IDENTITY })
    writeFileSync(join(sandbox.home, '.config', 'wt', 'projects', 'other.ts'), `export default ${JSON.stringify({ ...MANIFEST, root: '~/Elsewhere/other' })}\n`)

    expect((await wt('add', 'planning')).code).toBe(0)

    const outside = await spawn([process.execPath, '--no-env-file', CLI, 'ls', '--json'], sandbox.home, sandbox)

    expect(outside.err).toBe('')
    expect(outside.code).toBe(0)

    const parsed = JSON.parse(outside.out) as { project: string | null, checkouts: { project: string, task: string }[] }

    expect(parsed.project).toBeNull()
    expect(parsed.checkouts.map(checkout => `${checkout.project}/${checkout.task}`).sort()).toEqual(['notes/main', 'notes/planning', 'other/main'])
  }, 30_000)
})
