import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '@kaynooo/cli-kit/test'
import { describe, expect, test } from 'bun:test'
import { processPlaces, userOf } from '../src/busy'

const temp = tempDirs()

describe('userOf', () => {
  const processes = [{ path: '/w/app/src', who: 'pid 1 node' }]

  test('names a process inside the folder, never one in a folder beside it or above it', () => {
    expect(userOf('/w/app', processes, [])).toBe('pid 1 node')
    expect(userOf('/w/ap', processes, [])).toBeUndefined()
    expect(userOf('/w/app/src/deep', processes, [])).toBeUndefined()
  })

  test('names a container mounting the folder or a part of it, never one mounting a folder above it', () => {
    const repo = '/home/me/Workspace/app'
    const mounted = (path: string) => userOf(repo, [], [{ path, who: 'container c' }])

    expect(mounted(repo)).toBe('container c')
    expect(mounted(`${repo}/`)).toBe('container c')
    expect(mounted(`${repo}/api`)).toBe('container c')
    expect(mounted(`${repo}/api/`)).toBe('container c')
    expect(mounted('/home/me/Workspace')).toBeUndefined()
    expect(mounted('/home/me/Workspace/')).toBeUndefined()
    expect(mounted('/home/me')).toBeUndefined()
    expect(mounted('/')).toBeUndefined()
    expect(mounted(`${repo}-other`)).toBeUndefined()
  })

  test('a process inside the folder still counts beside a container mounting a folder above it', () => {
    expect(userOf('/w/app', processes, [{ path: '/w', who: 'container all' }])).toBe('pid 1 node')
  })
})

describe('processPlaces', () => {
  test('lists a running bun by its working folder, and leaves out its own run', async () => {
    const dir = join(temp('busy-'), 'app')

    mkdirSync(dir)
    const sleeper = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(30000)'], { cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })

    try {
      const places = await processPlaces()

      expect(userOf(dir, places, [])).toBe(`pid ${sleeper.pid} bun`)
      expect(places.some(place => place.who.startsWith(`pid ${process.pid} `))).toBe(false)
    }
    finally {
      sleeper.kill()
    }
  })
})
