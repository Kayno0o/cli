import type { Host } from './checks'
import { homedir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { runCommand } from '@kaynooo/cli-kit'

// Longest any command a check runs may take, since one network call stuck would hold the whole report.
const RUN_TIMEOUT_MS = 20_000

// The machine the bins run on; kept out of cli.ts, whose top-level run would fire inside any bundle importing it.
export function hostHere(): Host {
  const home = homedir()
  let loginShell: string | null | undefined

  try {
    loginShell = userInfo().shell
  }
  catch {
    // Missing passwd entry (e.g. arbitrary container UID).
  }

  return {
    home,
    globalModules: join(process.env.BUN_INSTALL ?? join(home, '.bun'), 'install', 'global', 'node_modules'),
    bunVersion: Bun.version,
    shell: basename((loginShell !== undefined && loginShell !== null && loginShell !== '' ? loginShell : process.env.SHELL) ?? ''),
    which: bin => Bun.which(bin),
    run: async (argv, env) => {
      const ran = await runCommand(argv, { timeoutMs: RUN_TIMEOUT_MS, ...(env === undefined ? {} : { env: { ...process.env, ...env } }) })

      if (ran.timedOut)
        return { code: 1, stdout: '', stderr: `timed out after ${RUN_TIMEOUT_MS / 1000}s` }

      const of = (stream: 'stdout' | 'stderr') => Buffer.concat(ran.chunks.filter(chunk => chunk.stream === stream).map(chunk => chunk.data)).toString()

      return { code: ran.code, stdout: of('stdout'), stderr: of('stderr') }
    },
  }
}
