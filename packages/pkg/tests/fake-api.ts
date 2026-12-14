import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

export interface FakeAnswer { code: number, stdout?: string, stderr?: string }

const REAL_PATH = process.env.PATH

// Puts an `api` script first on PATH that answers by its --from version and logs `<cwd> <args>` per call; a version with no answer exits 2.
export function fakeApi(dir: string, answers: Record<string, FakeAnswer>): { calls: () => string[] } {
  const script = join(dir, 'api')

  mkdirSync(`${script}.d`, { recursive: true })

  for (const [from, answer] of Object.entries(answers)) {
    writeFileSync(join(`${script}.d`, `${from}.out`), answer.stdout ?? '')
    writeFileSync(join(`${script}.d`, `${from}.err`), answer.stderr ?? '')
    writeFileSync(join(`${script}.d`, `${from}.code`), String(answer.code))
  }

  writeFileSync(script, `#!/bin/sh\necho "$PWD $*" >> "$0.log"\nd="$0.d/$4"\n[ -f "$d.code" ] || { echo "no answer for $4" >&2; exit 2; }\ncat "$d.out"\ncat "$d.err" >&2\nexit $(cat "$d.code")\n`)
  chmodSync(script, 0o755)
  process.env.PATH = `${dir}:${REAL_PATH}`

  return {
    calls: () => {
      try {
        return readFileSync(`${script}.log`, 'utf8').trim().split('\n')
      }
      catch {
        return []
      }
    },
  }
}

// PATH holding no `api` at all.
export function noApi(emptyDir: string): void {
  process.env.PATH = emptyDir
}

export function restorePath(): void {
  process.env.PATH = REAL_PATH
}
