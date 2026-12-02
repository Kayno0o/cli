import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { OSV_LOCKFILES, osvAuditLockfiles } from '../src/audit'
import { tempDirs } from '../src/test'

const temp = tempDirs()

describe('osvAuditLockfiles', () => {
  test('populates the installed package version from the lockfile alongside fix', async () => {
    const dir = temp('kit-audit-')

    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: { 'vendor/pkg': '^1.0' } }))
    writeFileSync(join(dir, 'composer.lock'), JSON.stringify({
      'packages': [{ name: 'vendor/pkg', version: 'v1.2.3' }],
      'packages-dev': [{ name: 'vendor/dev-tool', version: '0.4.0' }],
    }))

    const fetcher = async (url: string): Promise<Response> => {
      if (url.endsWith('/querybatch')) {
        return new Response(JSON.stringify({
          results: [{ vulns: [{ id: 'GHSA-1111-2222-3333' }] }, { vulns: [] }],
        }), { status: 200 })
      }

      return new Response(JSON.stringify({
        id: 'GHSA-1111-2222-3333',
        summary: 'Sample vuln',
        database_specific: { severity: 'HIGH' },
        affected: [{ package: { name: 'vendor/pkg' }, ranges: [{ events: [{ fixed: '1.5.0' }] }] }],
      }), { status: 200 })
    }

    const { findings, below } = await osvAuditLockfiles(dir, OSV_LOCKFILES, 'moderate', [], fetcher)

    expect(below).toBe(0)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      package: 'vendor/pkg',
      version: '1.2.3',
      fix: '1.5.0',
      severity: 'high',
      scope: 'prod',
      direct: true,
    })
  })
})
