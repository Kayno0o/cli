import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { gunzipBounded, readNativeArchive, zipUncompressedBytes } from '../src/browse'
import { parse7z, parseRar, parseZip } from '../src/entries'
import { extractArchive } from '../src/extract'
import { byteProgress, ratioSummary } from '../src/proc'

const CLI = new URL('../src/cli.ts', import.meta.url).pathname
const temp = tempDirs()
// GNU tar with ACL and xattr support, and util-linux's findmnt and mountpoint: a busybox image has none of them.
const GNU = Bun.which('zstd') !== null && Bun.which('findmnt') !== null && Bun.which('mountpoint') !== null && Bun.spawnSync(['tar', '--version']).stdout.toString().includes('GNU tar')

function arc(args: string[], cwd = process.cwd(), env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1', ...env } })

  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

function project(): { root: string, folder: string, dest: string } {
  const root = temp()
  const folder = join(root, 'project')
  const dest = join(root, 'dest')

  mkdirSync(join(folder, 'src'), { recursive: true })
  mkdirSync(dest)
  writeFileSync(join(folder, 'src/a.txt'), 'alpha')
  writeFileSync(join(folder, 'b.txt'), 'beta')

  return { root, folder, dest }
}

describe.skipIf(!GNU)('arc pack', () => {
  test('--delete packs, verifies and deletes the folder', () => {
    const { folder, dest } = project()
    const result = arc(['pack', '--delete', folder, dest])

    expect(result.code).toBe(0)
    expect(result.err).toContain('deleted')
    expect(existsSync(folder)).toBe(false)
    expect(existsSync(join(dest, 'project.tar.zst'))).toBe(true)
    expect(existsSync(join(dest, 'project.tar.zst.partial'))).toBe(false)
  })

  test('keeps the folder unless asked to delete it', () => {
    const { folder, dest } = project()
    const result = arc(['pack', folder, dest])

    expect(result.code).toBe(0)
    expect(result.err).toContain('kept')
    expect(existsSync(folder)).toBe(true)
    expect(existsSync(join(dest, 'project.tar.zst'))).toBe(true)
  })

  test('packs a folder holding a dangling symlink without sudo', () => {
    const { root, folder, dest } = project()
    const bin = join(root, 'bin')

    mkdirSync(bin)
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\ntouch '${join(root, 'sudo-ran')}'\nexit 1\n`, { mode: 0o755 })
    symlinkSync('/nonexistent', join(folder, 'x'))

    expect(arc(['pack', folder, dest], process.cwd(), { PATH: `${bin}:${process.env.PATH}` }).code).toBe(0)
    expect(existsSync(join(root, 'sudo-ran'))).toBe(false)
  })

  test('packs a folder holding a file name with a newline', () => {
    const { folder, dest } = project()

    writeFileSync(join(folder, 'nl\nname'), 'x')

    expect(arc(['pack', folder, dest]).code).toBe(0)
  })

  test('a refused pack removes the archive it wrote', () => {
    const { folder, dest } = project()
    const socket = Bun.listen({ unix: join(folder, 'held.sock'), socket: { data() {
      // held open only, so the folder holds a socket tar skips
    } } })

    try {
      const result = arc(['pack', folder, dest])

      expect(result.code).toBe(1)
      expect(result.err).toContain('archive removed')
      expect(existsSync(join(dest, 'project.tar.zst'))).toBe(false)
    }
    finally {
      socket.stop(true)
    }
  })

  test('packs into the current folder when no destination is given', () => {
    const { folder, dest } = project()

    expect(arc(['pack', folder], dest).code).toBe(0)
    expect(existsSync(folder)).toBe(true)
    expect(existsSync(join(dest, 'project.tar.zst'))).toBe(true)
  })

  test('overwrites nothing', () => {
    const { folder, dest } = project()

    writeFileSync(join(dest, 'project.tar.zst'), 'mine')

    const result = arc(['pack', folder, dest])

    expect(result.code).toBe(1)
    expect(result.err).toContain('already exists')
    expect(readFileSync(join(dest, 'project.tar.zst'), 'utf8')).toBe('mine')
    expect(existsSync(folder)).toBe(true)
  })

  test('keeps the folder and reports when an entry cannot be archived', () => {
    const { folder, dest } = project()
    const socket = Bun.listen({ unix: join(folder, 'sock'), socket: { data: () => undefined } })

    try {
      const result = arc(['pack', folder, dest])

      expect(result.code).toBe(1)
      expect(result.err).toContain('kept')
      expect(existsSync(join(folder, 'src/a.txt'))).toBe(true)
    }
    finally {
      socket.stop(true)
    }
  })

  test('sees through a symlinked parent when checking the destination', () => {
    const { root, folder } = project()

    symlinkSync(root, join(root, 'via'))

    const result = arc(['pack', join(root, 'via/project'), join(folder, 'src')])

    expect(result.code).toBe(1)
    expect(result.err).toContain('inside')
    expect(existsSync(folder)).toBe(true)
  })

  test('--exclude skips matching entries and still verifies the rest', () => {
    const { folder, dest } = project()

    mkdirSync(join(folder, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(folder, 'node_modules/pkg/index.js'), 'ignored')
    writeFileSync(join(folder, 'skip.log'), 'ignored')

    const result = arc(['pack', '--exclude', 'node_modules', '--exclude', '*.log', folder, dest])

    expect(result.code).toBe(0)
    const listed = arc(['ls', '-r', join(dest, 'project.tar.zst')]).out

    expect(listed).toContain('project/src/a.txt')
    expect(listed).not.toContain('node_modules')
    expect(listed).not.toContain('skip.log')
  })

  test('packs a single file, verifies it and deletes it with --delete', () => {
    const { root, folder, dest } = project()
    const file = join(folder, 'b.txt')
    const restored = join(root, 'restored')

    mkdirSync(restored)

    const result = arc(['pack', '--delete', file, dest])

    expect(result.code).toBe(0)
    expect(result.err).toContain('1 entries')
    expect(existsSync(file)).toBe(false)
    expect(arc(['unpack', join(dest, 'b.txt.tar.zst'), restored]).code).toBe(0)
    expect(readFileSync(join(restored, 'b.txt'), 'utf8')).toBe('beta')
  })

  test('refuses a symlink, a missing destination and a destination inside the folder', () => {
    const { root, folder, dest } = project()

    symlinkSync(folder, join(root, 'link'))

    expect(arc(['pack', join(root, 'link'), dest]).err).toContain('is a symlink')
    expect(arc(['pack', folder, join(root, 'nope')]).err).toContain('not a folder')

    mkdirSync(join(folder, 'inside'))

    expect(arc(['pack', folder, join(folder, 'inside')]).err).toContain('inside')
    expect(existsSync(folder)).toBe(true)
  })

  test('packs a read-only folder without sudo when --delete is not passed, and asks for sudo with --delete', () => {
    const { root, folder, dest } = project()
    const bin = join(root, 'bin')

    mkdirSync(bin)
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\ntouch '${join(root, 'sudo-ran')}'\nexit 1\n`, { mode: 0o755 })
    chmodSync(folder, 0o555)

    try {
      const kept = arc(['pack', folder, dest], process.cwd(), { PATH: `${bin}:${process.env.PATH}` })

      expect(kept.code).toBe(0)
      expect(existsSync(join(root, 'sudo-ran'))).toBe(false)

      const dest2 = join(root, 'dest2')

      mkdirSync(dest2)

      const del = arc(['pack', '--delete', folder, dest2], process.cwd(), { PATH: `${bin}:${process.env.PATH}` })

      expect(del.code).toBe(1)
      expect(existsSync(join(root, 'sudo-ran'))).toBe(true)
    }
    finally {
      chmodSync(folder, 0o755)
    }
  })

  test('accepts --level and --threads and rejects out-of-range values', () => {
    const { folder, dest } = project()

    expect(arc(['pack', '--level', '1', '--threads', '1', folder, dest]).code).toBe(0)
    expect(arc(['pack', '--level', '0', folder, dest]).code).toBe(2)
    expect(arc(['pack', '--level', '20', folder, dest]).code).toBe(2)
    expect(arc(['pack', '--threads', '0', folder, dest]).code).toBe(2)
  })

  test('prints a progress bar and no red ANSI on a real TTY for pack, unpack and extract', () => {
    if (Bun.which('python3') === null)
      return

    const { folder, dest, root } = project()
    const restored = join(root, 'restored')
    const extracted = join(root, 'extracted')

    mkdirSync(restored)
    mkdirSync(extracted)
    writeFileSync(join(folder, 'big.bin'), Buffer.alloc(256 * 1024, 0x41))

    const runPty = (args: string[]) => {
      const script = `import os, pty, select, subprocess, sys
master, slave = pty.openpty()
env = dict(os.environ)
env["KIT_MODE"] = "terminal"
env["TERM"] = "xterm-256color"
env.pop("NO_COLOR", None)
env.pop("NODE_DISABLE_COLORS", None)
env.pop("CLAUDECODE", None)
env.pop("AI_AGENT", None)
env.pop("ANTIGRAVITY_AGENT", None)
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, env=env)
os.close(slave)
chunks = []
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break
    elif p.poll() is not None:
        break
p.wait()
os.close(master)
sys.stdout.buffer.write(b"".join(chunks))
sys.exit(p.returncode)`
      const res = Bun.spawnSync(['python3', '-c', script, process.execPath, CLI, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })

      return { code: res.exitCode, out: res.stdout.toString() }
    }

    const packed = runPty(['pack', folder, dest])

    expect(packed.code).toBe(0)
    expect(packed.out).not.toContain('\x1B[31m')
    expect(packed.out).toContain('━')
    expect(packed.out).toContain('✓')

    const unpacked = runPty(['unpack', join(dest, 'project.tar.zst'), restored])

    expect(unpacked.code).toBe(0)
    expect(unpacked.out).not.toContain('\x1B[31m')
    expect(unpacked.out).toContain('━')
    expect(unpacked.out).toContain('✓')

    const ext = runPty(['extract', join(dest, 'project.tar.zst'), extracted])

    expect(ext.code).toBe(0)
    expect(ext.out).not.toContain('\x1B[31m')
    expect(ext.out).toMatch(/[━─]/)
    expect(ext.out).toContain('✓')
  })
})

describe('progress formatting', () => {
  test('scales byte progress across B, KiB and MiB with percent and throughput', () => {
    expect(byteProgress(0, 0)).toEqual({})
    expect(byteProgress(0, undefined)).toEqual({})
    expect(byteProgress(256, 512)).toEqual({ done: 256, total: 512, unit: 'B (50%)' })
    expect(byteProgress(50 * 1024, 100 * 1024, 1000)).toEqual({ done: 50, total: 100, unit: 'KiB (50%, 50K/s)' })
    expect(byteProgress(25 * 1024 ** 2, 50 * 1024 ** 2, 1000)).toEqual({ done: 25, total: 50, unit: 'MiB (50%, 25M/s)' })
    // Clamps when tar header overhead pushes streamed bytes slightly past estimated total.
    expect(byteProgress(600, 512)).toEqual({ done: 512, total: 512, unit: 'B (100%)' })
    expect(ratioSummary(1024 * 1024, 512 * 1024)).toBe('1.0M -> 512K (50%)')
  })
})

describe.skipIf(!GNU)('arc unpack', () => {
  test('round-trips what pack made', () => {
    const { folder, dest, root } = project()
    const restored = join(root, 'restored')

    mkdirSync(restored)
    arc(['pack', folder, dest])

    const result = arc(['unpack', join(dest, 'project.tar.zst'), restored])

    expect(result.code).toBe(0)
    expect(result.err).toContain('every file matches')
    expect(readFileSync(join(restored, 'project/src/a.txt'), 'utf8')).toBe('alpha')
    expect(existsSync(join(dest, 'project.tar.zst'))).toBe(true)
  })

  test('unpacks into the current folder when no destination is given', () => {
    const { folder, dest, root } = project()
    const restored = join(root, 'restored')

    mkdirSync(restored)
    arc(['pack', folder, dest])

    expect(arc(['unpack', join(dest, 'project.tar.zst')], restored).code).toBe(0)
    expect(readFileSync(join(restored, 'project/src/a.txt'), 'utf8')).toBe('alpha')
  })

  test('refuses to overwrite a top-level entry', () => {
    const { folder, dest, root } = project()

    arc(['pack', folder, dest])

    const result = arc(['unpack', join(dest, 'project.tar.zst'), root])

    expect(result.code).toBe(1)
    expect(result.err).toContain('already exists')
  })

  test('refuses a file that is not an archive', () => {
    const { dest } = project()

    writeFileSync(join(dest, 'x.tar.zst'), 'not zstd')

    expect(arc(['unpack', join(dest, 'x.tar.zst'), dest]).err).toContain('fails its checksum')
  })
})

describe('arc extract', () => {
  test('extracts a tarbomb into a subfolder by default, and directly with --flat', () => {
    const { folder, dest } = project()

    Bun.spawnSync(['tar', 'czf', join(dest, 'p.tar.gz'), '-C', folder, '.'])

    const out = temp()

    expect(arc(['extract', join(dest, 'p.tar.gz')], out).code).toBe(0)
    expect(readFileSync(join(out, 'p/b.txt'), 'utf8')).toBe('beta')

    const flatOut = temp()

    expect(arc(['extract', '--flat', join(dest, 'p.tar.gz')], flatOut).code).toBe(0)
    expect(readFileSync(join(flatOut, 'b.txt'), 'utf8')).toBe('beta')
  })

  test('extracts a single-root tarball directly into the destination and supports --verify', () => {
    const { folder, dest } = project()

    Bun.spawnSync(['tar', 'czf', join(dest, 'wrapped.tar.gz'), '-C', join(folder, '..'), 'project'])

    const out = temp()
    const result = arc(['extract', '--verify', join(dest, 'wrapped.tar.gz'), out])

    expect(result.code).toBe(0)
    expect(readFileSync(join(out, 'project/src/a.txt'), 'utf8')).toBe('alpha')
  })

  test('keeps the source of a lone compressed file and matches the suffix in any case', () => {
    const out = temp()
    const source = join(out, 'note.txt.GZ')

    writeFileSync(source, Bun.gzipSync('hello'))

    expect(arc(['extract', source], out).code).toBe(0)
    expect(existsSync(source)).toBe(true)
    expect(readFileSync(join(out, 'note.txt'), 'utf8')).toBe('hello')
  })

  test('writes a lone compressed file into the current folder, wherever it sits', () => {
    const { dest } = project()
    const source = join(dest, 'note.txt.bz2')

    writeFileSync(source, Bun.spawnSync(['bzip2', '-c'], { stdin: Buffer.from('hello') }).stdout)

    const out = temp()

    expect(arc(['extract', source], out).code).toBe(0)
    expect(existsSync(source)).toBe(true)
    expect(readFileSync(join(out, 'note.txt'), 'utf8')).toBe('hello')
  })

  // Making one takes the xz binary, which busybox's tar calls and the CI image lacks.
  test.skipIf(Bun.which('xz') === null)('extracts a .txz', () => {
    const { folder, dest } = project()

    Bun.spawnSync(['tar', 'cJf', join(dest, 'p.TXZ'), '-C', folder, '.'])

    const out = temp()

    expect(arc(['extract', '--flat', join(dest, 'p.TXZ')], out).code).toBe(0)
    expect(readFileSync(join(out, 'b.txt'), 'utf8')).toBe('beta')
  })

  test('keeps a file already there unless --overwrite', () => {
    const { folder, dest } = project()

    Bun.spawnSync(['tar', 'czf', join(dest, 'p.tar.gz'), '-C', folder, '.'])

    const out = temp()

    writeFileSync(join(out, 'b.txt'), 'mine')

    expect(arc(['extract', '--flat', join(dest, 'p.tar.gz')], out).code).toBe(1)
    expect(readFileSync(join(out, 'b.txt'), 'utf8')).toBe('mine')
    expect(readFileSync(join(out, 'src/a.txt'), 'utf8')).toBe('alpha')
    expect(arc(['extract', '--flat', '--overwrite', join(dest, 'p.tar.gz')], out).code).toBe(0)
    expect(readFileSync(join(out, 'b.txt'), 'utf8')).toBe('beta')
  })

  test('refuses a lone compressed file whose output exists, and never removes it on a failed --overwrite', () => {
    const out = temp()

    writeFileSync(join(out, 'note.txt'), 'mine')
    writeFileSync(join(out, 'note.txt.gz'), Bun.gzipSync('hello'))

    const refused = arc(['extract', join(out, 'note.txt.gz')], out)

    expect(refused.code).toBe(1)
    expect(refused.err).toContain('already exists')
    expect(readFileSync(join(out, 'note.txt'), 'utf8')).toBe('mine')

    writeFileSync(join(out, 'note.txt.gz'), 'not gzip')

    expect(arc(['extract', '--overwrite', join(out, 'note.txt.gz')], out).code).toBe(1)
    expect(readFileSync(join(out, 'note.txt'), 'utf8')).toBe('mine')
    expect(existsSync(join(out, 'note.txt.arc-partial'))).toBe(false)
  })

  test('says so for an unknown extension', () => {
    const { dest } = project()

    writeFileSync(join(dest, 'x.weird'), '')

    expect(arc(['extract', join(dest, 'x.weird')]).err).toContain('unknown extension')
  })
})

describe.skipIf(!GNU)('arc ls, tree and cat', () => {
  function archived(): string {
    const { folder, dest } = project()

    symlinkSync('b.txt', join(folder, 'link'))
    arc(['pack', folder, dest])

    return join(dest, 'project.tar.zst')
  }

  test('ls lists the top level, a folder and everything with -r', () => {
    const file = archived()

    expect(arc(['ls', file]).out).toMatch(/project\/\n$/)
    expect(arc(['ls', file, 'project']).out).toContain(' b.txt\n')
    expect(arc(['ls', file, 'project']).out).toContain(' link -> b.txt\n')
    expect(arc(['ls', file, 'project']).out).not.toContain('a.txt')
    expect(arc(['ls', '-r', file]).out).toContain('project/src/a.txt')
  })

  test('ls --json gives the entries', () => {
    const entries = JSON.parse(arc(['ls', '-r', '--json', archived()]).out) as { path: string, kind: string, size: number }[]

    expect(entries.find(entry => entry.path === 'project/src/a.txt')).toMatchObject({ kind: 'file', size: 5 })
    expect(entries.find(entry => entry.path === 'project/src')?.kind).toBe('dir')
  })

  test('tree draws the paths and honours -L', () => {
    const file = archived()

    expect(arc(['tree', file]).out).toContain('a.txt')
    expect(arc(['tree', '-L', '1', file]).out).not.toContain('a.txt')
  })

  test('cat prints a file of the archive', () => {
    const file = archived()

    expect(arc(['cat', file, 'project/src/a.txt']).out).toBe('alpha')
    expect(arc(['cat', file, 'project/nope']).code).toBe(1)
    expect(arc(['cat', file, 'project/src']).err).toContain('folder')
  })

  test('reads a zip too', () => {
    const { folder, dest } = project()
    const zip = join(dest, 'p.zip')

    if (Bun.which('zip') === null)
      return

    Bun.spawnSync(['zip', '-qr', zip, '.'], { cwd: folder })

    expect(arc(['ls', '-r', zip]).out).toContain('src/a.txt')
    expect(arc(['cat', zip, 'src/a.txt']).out).toBe('alpha')
  })

  test('reads the backslashes of a zip made on Windows as folders', () => {
    const entries = parseZip('        5  2026-06-23 05:06   mod\\src\\a.lua\n        0  2026-06-23 05:06   mod\\src\\\n')

    expect(entries.map(entry => [entry.path, entry.kind, entry.raw])).toEqual([['mod/src/a.lua', 'file', 'mod\\src\\a.lua'], ['mod/src', 'dir', 'mod\\src\\']])
  })

  test('grep searches text inside an archive without extracting it', () => {
    const file = archived()
    const hit = arc(['grep', 'alp', file])

    expect(hit.code).toBe(0)
    expect(hit.out).toContain('project/src/a.txt:1: alpha')
    expect(arc(['grep', '-i', '-l', 'BETA', file]).out.trim()).toBe('project/b.txt')
    expect(JSON.parse(arc(['grep', '--json', 'alpha', file]).out)).toEqual([{ path: 'project/src/a.txt', line: 1, text: 'alpha' }])
    expect(arc(['grep', 'nonexistent', file]).code).toBe(1)
  })

  test('parses 7z and rar listings', () => {
    const seven = parse7z('----------\nPath = app/main.ts\nSize = 42\nModified = 2026-06-23 05:06:00\nAttributes = A\n\nPath = app\nFolder = +\nSize = 0\n')
    const rar = parseRar('Name: app/main.ts\nType: File\nSize: 42\nmtime: 2026-06-23 05:06:00\nAttributes: -rw-r--r--\n\nName: app\nType: Directory\nSize: 0\n')

    expect(seven.map(entry => [entry.path, entry.kind, entry.size])).toEqual([['app/main.ts', 'file', 42], ['app', 'dir', 0]])
    expect(rar.map(entry => [entry.path, entry.kind, entry.size])).toEqual([['app/main.ts', 'file', 42], ['app', 'dir', 0]])
  })

  test('refuses what is not an archive', () => {
    const { dest } = project()

    writeFileSync(join(dest, 'x.txt'), '')

    expect(arc(['ls', join(dest, 'x.txt')]).code).toBe(1)
  })

  test('grep -l --json emits matching file paths as a JSON array', () => {
    const file = archived()
    const matched = arc(['grep', '-i', '-l', '--json', 'BETA', file])

    expect(matched.code).toBe(0)
    expect(JSON.parse(matched.out)).toEqual(['project/b.txt'])

    const missed = arc(['grep', '-l', '--json', 'nonexistent', file])

    expect(missed.code).toBe(1)
    expect(JSON.parse(missed.out)).toEqual([])
  })

  test('grep streams tar entries in a single pass including GNU LongName, PAX long paths and binary skipping', () => {
    const root = temp()
    const src = join(root, 'src')
    const segA = 'a'.repeat(70)
    const segB = 'b'.repeat(70)
    const deepDir = join(src, segA, segB)

    mkdirSync(deepDir, { recursive: true })
    writeFileSync(join(deepDir, 'deep-match.txt'), 'line one\nneedle here\n')
    // Binary file > 8 KiB with an early NUL byte so the streaming sniffer skips the rest.
    const bin = Buffer.alloc(16 * 1024, 0x41)

    bin[100] = 0
    bin.write('needle here', 200)
    writeFileSync(join(src, 'binary.dat'), bin)

    for (const fmt of ['gnu', 'posix'] as const) {
      const archive = join(root, `${fmt}.tar.gz`)

      expect(Bun.spawnSync(['tar', '--create', `--format=${fmt}`, '-z', '-f', archive, '-C', src, '.']).exitCode).toBe(0)

      const hit = arc(['grep', '--json', 'needle', archive])

      expect(hit.code).toBe(0)
      expect(JSON.parse(hit.out)).toEqual([{ path: `${segA}/${segB}/deep-match.txt`, line: 2, text: 'needle here' }])

      const scoped = arc(['grep', '-l', '--json', 'needle', archive, `${segA}/${segB}`])

      expect(scoped.code).toBe(0)
      expect(JSON.parse(scoped.out)).toEqual([`${segA}/${segB}/deep-match.txt`])

      expect(arc(['grep', 'needle', archive, 'missing/prefix']).code).toBe(1)
    }
  })

  test('grep searches inside a zip archive and supports -l --json', () => {
    if (Bun.which('zip') === null)
      return

    const { folder, dest } = project()
    const zip = join(dest, 'p.zip')

    Bun.spawnSync(['zip', '-qr', zip, '.'], { cwd: folder })

    const hit = arc(['grep', '--json', 'alpha', zip])

    expect(hit.code).toBe(0)
    expect(JSON.parse(hit.out)).toEqual([{ path: 'src/a.txt', line: 1, text: 'alpha' }])

    const files = arc(['grep', '-l', '--json', 'beta', zip])

    expect(files.code).toBe(0)
    expect(JSON.parse(files.out)).toEqual(['b.txt'])
  })

  test('tree --json emits nested nodes and honours -L', () => {
    const file = archived()
    const full = arc(['tree', '--json', file])

    expect(full.code).toBe(0)
    const nodes = JSON.parse(full.out) as { name: string, path: string, kind: string, children?: { name: string, kind: string, target?: string, children?: { name: string }[] }[] }[]

    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ name: 'project', path: 'project', kind: 'dir' })
    expect(nodes[0]?.children?.find(child => child.name === 'link')).toMatchObject({ kind: 'link', target: 'b.txt' })
    expect(nodes[0]?.children?.find(child => child.name === 'src')?.children?.[0]).toMatchObject({ name: 'a.txt' })

    const shallow = JSON.parse(arc(['tree', '-L', '1', '--json', file]).out) as { name: string, children?: unknown[] }[]

    expect(shallow[0]?.children).toBeUndefined()
  })

  test('grep handles raw .tar with PAX global (g) and per-file (x) extended headers', () => {
    const root = temp()
    const archive = join(root, 'pax.tar')
    const paxRecord = (key: string, value: string): string => {
      const rest = ` ${key}=${value}\n`
      let len = rest.length + String(rest.length).length

      while (len !== rest.length + String(len).length)
        len = rest.length + String(len).length

      return `${len}${rest}`
    }
    const longPath = `${'p'.repeat(65)}/${'q'.repeat(65)}/match.txt`
    const tar = makeTar([
      { name: 'pax_global_header', typeflag: 'g', data: paxRecord('comment', 'global-meta') },
      { name: 'PaxHeaders/match.txt', typeflag: 'x', data: paxRecord('path', longPath) },
      { name: 'truncated', typeflag: '0', data: 'found via pax' },
    ])

    writeFileSync(archive, tar)

    const hit = arc(['grep', '--json', 'found via pax', archive])

    expect(hit.code).toBe(0)
    expect(JSON.parse(hit.out)).toEqual([{ path: longPath, line: 1, text: 'found via pax' }])
  })
})

function tarBlock(name: string, content: Uint8Array, typeflag = '0', linkname = ''): Uint8Array {
  const header = new Uint8Array(512)
  const enc = new TextEncoder()

  header.set(enc.encode(name).subarray(0, 100), 0)
  header.set(enc.encode('0000644\0'), 100)
  header.set(enc.encode(`${(process.getuid?.() ?? 1000).toString(8).padStart(7, '0')}\0`), 108)
  header.set(enc.encode(`${(process.getgid?.() ?? 1000).toString(8).padStart(7, '0')}\0`), 116)
  header.set(enc.encode(`${content.length.toString(8).padStart(11, '0')}\0`), 124)
  header.set(enc.encode(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`), 136)
  header.fill(0x20, 148, 156)
  header[156] = typeflag.charCodeAt(0)
  header.set(enc.encode(linkname).subarray(0, 100), 157)
  header.set(enc.encode('ustar\0'), 257)
  header.set(enc.encode('00'), 263)

  let sum = 0

  for (const byte of header)
    sum += byte

  header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)

  const pad = (512 - (content.length % 512)) % 512
  const out = new Uint8Array(512 + content.length + pad)

  out.set(header, 0)
  out.set(content, 512)

  return out
}

function makeTar(entries: { name: string, data?: string, typeflag?: string, linkname?: string }[]): Uint8Array {
  const enc = new TextEncoder()
  const blocks = entries.map(entry => tarBlock(entry.name, enc.encode(entry.data ?? ''), entry.typeflag ?? '0', entry.linkname ?? ''))

  return Buffer.concat([...blocks, new Uint8Array(1024)])
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xFFFFFFFF

  for (const byte of bytes) {
    crc ^= byte

    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xEDB88320 : 0)
  }

  return (crc ^ 0xFFFFFFFF) >>> 0
}

function makeZip(entries: { name: string, data: string }[]): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name)
    const dataBytes = enc.encode(entry.data)
    const crc = crc32(dataBytes)
    const local = new DataView(new ArrayBuffer(30))

    local.setUint32(0, 0x04034B50, true)
    local.setUint16(4, 20, true)
    local.setUint16(12, 0x5421, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, dataBytes.length, true)
    local.setUint32(22, dataBytes.length, true)
    local.setUint16(26, nameBytes.length, true)
    localParts.push(new Uint8Array(local.buffer), nameBytes, dataBytes)

    const central = new DataView(new ArrayBuffer(46))

    central.setUint32(0, 0x02014B50, true)
    central.setUint16(4, 20, true)
    central.setUint16(6, 20, true)
    central.setUint16(14, 0x5421, true)
    central.setUint32(16, crc, true)
    central.setUint32(20, dataBytes.length, true)
    central.setUint32(24, dataBytes.length, true)
    central.setUint16(28, nameBytes.length, true)
    central.setUint32(42, offset, true)
    centralParts.push(new Uint8Array(central.buffer), nameBytes)

    offset += 30 + nameBytes.length + dataBytes.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new DataView(new ArrayBuffer(22))

  eocd.setUint32(0, 0x06054B50, true)
  eocd.setUint16(8, entries.length, true)
  eocd.setUint16(10, entries.length, true)
  eocd.setUint32(12, centralSize, true)
  eocd.setUint32(16, offset, true)

  return Buffer.concat([...localParts, ...centralParts, new Uint8Array(eocd.buffer)])
}

describe('Zip-Slip path traversal guard', () => {
  test('extract refuses ../ traversal, absolute paths, escaping symlinks and hardlinks in tar archives', async () => {
    const root = temp()
    const dest = join(root, 'dest')

    mkdirSync(dest)

    const cases: [string, Uint8Array][] = [
      ['dotdot.tar', makeTar([{ name: '../escape.txt', data: 'evil' }])],
      ['abs.tar', makeTar([{ name: '/abs/escape.txt', data: 'evil' }])],
      ['symlink-escape.tar', makeTar([{ name: 'ok/link', typeflag: '2', linkname: '../../escape.txt' }])],
      ['symlink-abs.tar', makeTar([{ name: 'ok/link', typeflag: '2', linkname: '/etc/passwd' }])],
      ['hardlink-escape.tar', makeTar([{ name: 'ok/hlink', typeflag: '1', linkname: '../escape.txt' }])],
    ]

    for (const [name, bytes] of cases) {
      const archive = join(root, name)

      writeFileSync(archive, bytes)

      const res = arc(['extract', archive, dest])

      expect(res.code).toBe(1)
      expect(res.err).toContain('refusing unsafe')

      const flatRes = arc(['extract', '--flat', archive, dest])

      expect(flatRes.code).toBe(1)
      expect(flatRes.err).toContain('refusing unsafe')

      let rejected: unknown

      try {
        await extractArchive(archive, dest)
      }
      catch (error) {
        rejected = error
      }

      expect(rejected).toBeInstanceOf(Error)
      expect((rejected as Error).message).toContain('refusing unsafe')
    }

    expect(existsSync(join(root, 'escape.txt'))).toBe(false)
  })

  test('extract allows safe internal relative symlinks inside the archive root', () => {
    const root = temp()
    const dest = join(root, 'dest')
    const archive = join(root, 'safe.tar')

    mkdirSync(dest)
    writeFileSync(archive, makeTar([
      { name: 'project/b.txt', data: 'beta' },
      { name: 'project/sub/link', typeflag: '2', linkname: '../b.txt' },
    ]))

    const res = arc(['extract', archive, dest])

    expect(res.code).toBe(0)
    expect(readFileSync(join(dest, 'project/sub/link'), 'utf8')).toBe('beta')
  })

  test('extract refuses ../ traversal and absolute paths in zip archives', () => {
    if (Bun.which('unzip') === null)
      return

    const root = temp()
    const dest = join(root, 'dest')

    mkdirSync(dest)

    const dotdot = join(root, 'dotdot.zip')
    const abs = join(root, 'abs.zip')

    writeFileSync(dotdot, makeZip([{ name: '../escape.txt', data: 'evil' }]))
    writeFileSync(abs, makeZip([{ name: '/abs/escape.txt', data: 'evil' }]))

    const res1 = arc(['extract', '--flat', dotdot, dest])

    expect(res1.code).toBe(1)
    expect(res1.err).toContain('refusing unsafe')

    const res2 = arc(['extract', abs, dest])

    expect(res2.code).toBe(1)
    expect(res2.err).toContain('refusing unsafe')
    expect(existsSync(join(root, 'escape.txt'))).toBe(false)
  })

  test.skipIf(!GNU)('unpack refuses traversal, absolute paths, escaping symlinks and hardlinks in .tar.zst', () => {
    const root = temp()
    const dest = join(root, 'dest')

    mkdirSync(dest)

    const cases: [string, Uint8Array][] = [
      ['dotdot.tar.zst', makeTar([{ name: '../escape.txt', data: 'evil' }])],
      ['abs.tar.zst', makeTar([{ name: '/abs/escape.txt', data: 'evil' }])],
      ['symlink.tar.zst', makeTar([{ name: 'ok/link', typeflag: '2', linkname: '../../escape.txt' }])],
      ['hardlink.tar.zst', makeTar([{ name: 'ok/hlink', typeflag: '1', linkname: '../escape.txt' }])],
    ]

    for (const [name, tarBytes] of cases) {
      const archive = join(root, name)
      const compressed = Bun.spawnSync(['zstd', '-q', '-o', archive], { stdin: tarBytes })

      expect(compressed.exitCode).toBe(0)

      const res = arc(['unpack', archive, dest])

      expect(res.code).toBe(1)
      expect(res.err).toContain('refusing unsafe')
    }

    expect(existsSync(join(root, 'escape.txt'))).toBe(false)
  })
})

describe.skipIf(!GNU)('UX, reliability and --json', () => {
  test('extract --verify cleans up empty created subfolder when unpack delegation fails', () => {
    const root = temp()
    const src = join(root, 'src')
    const out = join(root, 'out')
    const bin = join(root, 'bin')
    const archive = join(root, 'bomb.tar.zst')

    mkdirSync(src)
    mkdirSync(out)
    mkdirSync(bin)
    writeFileSync(join(src, 'a.txt'), 'alpha')
    writeFileSync(join(src, 'b.txt'), 'beta')
    // Fake sudo exits 1 so unpack fails on foreign owner (0/0) after extract created the subfolder.
    writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })

    const tarBytes = Bun.spawnSync(['tar', '--create', '--owner=0', '--group=0', '-C', src, 'a.txt', 'b.txt']).stdout
    const zstd = Bun.spawnSync(['zstd', '-q', '-o', archive], { stdin: tarBytes })

    expect(zstd.exitCode).toBe(0)

    const res = arc(['extract', '--verify', archive, out], process.cwd(), { PATH: `${bin}:${process.env.PATH}` })

    expect(res.code).toBe(1)
    expect(res.err).toContain('sudo authentication failed')
    expect(existsSync(join(out, 'bomb'))).toBe(false)
  })

  test('ensureSudo uses non-interactive sudo -n true off-TTY instead of sudo -v', () => {
    const { root, folder, dest } = project()
    const bin = join(root, 'bin')
    const log = join(root, 'sudo-args.txt')

    mkdirSync(bin)
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\nprintf '%s' "$*" > '${log}'\nexit 1\n`, { mode: 0o755 })
    chmodSync(folder, 0o555)

    try {
      const res = arc(['pack', '--delete', folder, dest], process.cwd(), { PATH: `${bin}:${process.env.PATH}` })

      expect(res.code).toBe(1)
      expect(readFileSync(log, 'utf8')).toBe('-n true')
    }
    finally {
      chmodSync(folder, 0o755)
    }
  })

  test('pack, unpack and extract support --json with clean stdout', () => {
    const { root, folder, dest } = project()
    const packed = arc(['pack', '--json', folder, dest])

    expect(packed.code).toBe(0)
    const packJson = JSON.parse(packed.out) as { source: string, archive: string, entries: number, sourceBytes: number, archiveBytes: number, deleted: boolean }

    expect(packJson).toMatchObject({
      archive: join(dest, 'project.tar.zst'),
      entries: 4,
      deleted: false,
    })
    expect(packJson.sourceBytes).toBeGreaterThan(0)
    expect(packJson.archiveBytes).toBeGreaterThan(0)

    const restored = join(root, 'restored')

    mkdirSync(restored)

    const unpacked = arc(['unpack', '--json', packJson.archive, restored])

    expect(unpacked.code).toBe(0)
    expect(JSON.parse(unpacked.out)).toMatchObject({
      archive: packJson.archive,
      destination: restored,
      entries: 4,
      verified: true,
    })

    // extract --verify --json delegates to unpack and prints extract's JSON shape.
    const verifiedOut = join(root, 'verified')

    mkdirSync(verifiedOut)

    const extVerified = arc(['extract', '--verify', '--json', packJson.archive, verifiedOut])

    expect(extVerified.code).toBe(0)
    expect(JSON.parse(extVerified.out)).toEqual({
      archive: packJson.archive,
      destination: verifiedOut,
      wrapped: false,
      verified: true,
    })

    // extract --json on a tarbomb reports wrapped: true.
    const bomb = join(dest, 'bomb.tar.gz')

    Bun.spawnSync(['tar', 'czf', bomb, '-C', folder, '.'])

    const bombOut = join(root, 'bomb-out')

    mkdirSync(bombOut)

    const extBomb = arc(['extract', '--json', bomb, bombOut])

    expect(extBomb.code).toBe(0)
    expect(JSON.parse(extBomb.out)).toEqual({
      archive: bomb,
      destination: join(bombOut, 'bomb'),
      wrapped: true,
      verified: false,
    })

    // extract --json on a lone compressed file reports output path.
    const loneOut = join(root, 'lone-out')

    mkdirSync(loneOut)

    const gz = join(loneOut, 'note.txt.gz')

    writeFileSync(gz, Bun.gzipSync('hello'))

    const extLone = arc(['extract', '--json', gz, loneOut])

    expect(extLone.code).toBe(0)
    expect(JSON.parse(extLone.out)).toEqual({
      archive: gz,
      destination: loneOut,
      output: join(loneOut, 'note.txt'),
      wrapped: false,
      verified: false,
    })

    // extract --json on a zip keeps unzip noise off stdout.
    if (Bun.which('zip') !== null && Bun.which('unzip') !== null) {
      const zip = join(dest, 'p.zip')

      Bun.spawnSync(['zip', '-qr', zip, '.'], { cwd: folder })

      const zipOut = join(root, 'zip-out')

      mkdirSync(zipOut)

      const extZip = arc(['extract', '--json', zip, zipOut])

      expect(extZip.code).toBe(0)
      expect(JSON.parse(extZip.out)).toEqual({
        archive: zip,
        destination: join(zipOut, 'p'),
        wrapped: true,
        verified: false,
      })
    }

    // pack --delete --json reports deleted: true.
    const dest2 = join(root, 'dest2')

    mkdirSync(dest2)

    const deleted = arc(['pack', '--delete', '--json', folder, dest2])

    expect(deleted.code).toBe(0)
    expect(JSON.parse(deleted.out)).toMatchObject({ deleted: true })
    expect(existsSync(folder)).toBe(false)
  })
})

function makeDeflatedZip(entries: { name: string, data: Uint8Array<ArrayBuffer> }[]): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name)
    const compressed = Bun.deflateSync(entry.data)
    const crc = crc32(entry.data)
    const local = new DataView(new ArrayBuffer(30))

    local.setUint32(0, 0x04034B50, true)
    local.setUint16(4, 20, true)
    local.setUint16(8, 8, true)
    local.setUint16(12, 0x5421, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, compressed.byteLength, true)
    local.setUint32(22, entry.data.byteLength, true)
    local.setUint16(26, nameBytes.byteLength, true)
    localParts.push(new Uint8Array(local.buffer), nameBytes, compressed)

    const central = new DataView(new ArrayBuffer(46))

    central.setUint32(0, 0x02014B50, true)
    central.setUint16(4, 20, true)
    central.setUint16(6, 20, true)
    central.setUint16(10, 8, true)
    central.setUint16(14, 0x5421, true)
    central.setUint32(16, crc, true)
    central.setUint32(20, compressed.byteLength, true)
    central.setUint32(24, entry.data.byteLength, true)
    central.setUint16(28, nameBytes.byteLength, true)
    central.setUint32(42, offset, true)
    centralParts.push(new Uint8Array(central.buffer), nameBytes)

    offset += 30 + nameBytes.byteLength + compressed.byteLength
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0)
  const eocd = new DataView(new ArrayBuffer(22))

  eocd.setUint32(0, 0x06054B50, true)
  eocd.setUint16(8, entries.length, true)
  eocd.setUint16(10, entries.length, true)
  eocd.setUint32(12, centralSize, true)
  eocd.setUint32(16, offset, true)

  return Buffer.concat([...localParts, ...centralParts, new Uint8Array(eocd.buffer)])
}

describe('Zip-bomb uncompressed-size guard', () => {
  test('zipUncompressedBytes sums declared entry sizes and rejects non-zip or truncated data', () => {
    const zip = makeDeflatedZip([
      { name: 'a.txt', data: new TextEncoder().encode('alpha') },
      { name: 'zeros.bin', data: new Uint8Array(2 * 1024 * 1024) },
    ])

    expect(zip.byteLength).toBeLessThan(16 * 1024)
    expect(zipUncompressedBytes(zip)).toBe(5 + 2 * 1024 * 1024)
    expect(zipUncompressedBytes(new TextEncoder().encode('not a zip archive at all'))).toBeUndefined()
    expect(zipUncompressedBytes(zip.subarray(0, 20))).toBeUndefined()
  })

  test('gunzipBounded returns bytes at the cap and aborts when uncompressed output exceeds it', async () => {
    const payload = new Uint8Array(256 * 1024)
    const gz = Bun.gzipSync(payload)
    const exact = await gunzipBounded(new Response(gz).body!, payload.byteLength)

    expect(exact?.byteLength).toBe(payload.byteLength)

    const over = await gunzipBounded(new Response(gz).body!, payload.byteLength - 1)

    expect(over).toBeUndefined()
  })

  test('readNativeArchive skips Bun.Archive when zip or tar.gz uncompressed size exceeds the cap', async () => {
    const root = temp()
    const zipPath = join(root, 'bomb.zip')
    const tgzPath = join(root, 'bomb.tar.gz')
    const twoMiB = new Uint8Array(2 * 1024 * 1024)

    writeFileSync(zipPath, makeDeflatedZip([
      { name: 'note.txt', data: new TextEncoder().encode('hello') },
      { name: 'zeros.bin', data: twoMiB },
    ]))

    const tarBytes = Buffer.concat([
      tarBlock('note.txt', new TextEncoder().encode('hello')),
      tarBlock('zeros.bin', twoMiB),
      new Uint8Array(1024),
    ])

    writeFileSync(tgzPath, Bun.gzipSync(tarBytes))

    expect(await readNativeArchive(zipPath, 1024 * 1024)).toBeUndefined()
    expect((await readNativeArchive(zipPath, 3 * 1024 * 1024))?.has('note.txt')).toBe(true)

    expect(await readNativeArchive(tgzPath, 1024 * 1024)).toBeUndefined()
    expect((await readNativeArchive(tgzPath, 3 * 1024 * 1024))?.has('note.txt')).toBe(true)
  })
})
