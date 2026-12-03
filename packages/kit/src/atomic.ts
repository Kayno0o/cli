import { chmod, chown, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'

// Writes through a temp file in the same folder renamed over the target, so a crash or a full disk never leaves a half-written file. The target keeps its mode, owner and group and a new file is 0600.
export async function writeAtomic(path: string, text: string): Promise<void> {
  let target = path
  let mode = 0o600
  let owner: { uid: number, gid: number } | undefined

  try {
    target = await realpath(path)

    const current = await stat(target)

    mode = current.mode & 0o777
    owner = current
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
  }

  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`)

  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' })

    if (owner !== undefined)
      await keepOwner(temp, owner)

    await chmod(temp, mode)
    await rename(temp, target)
  }
  finally {
    await rm(temp, { force: true })
  }
}

// Gives the file back to its owner when a root run would otherwise take it; anyone else cannot change owners and already owns what they write.
async function keepOwner(path: string, owner: { uid: number, gid: number }): Promise<void> {
  try {
    await chown(path, owner.uid, owner.gid)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM')
      throw error
  }
}
