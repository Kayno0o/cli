import type { Candidate, Mark, Role } from '@kaynooo/cli-kit'
import type { Scope, SystemdExecutor } from './systemd'
import process from 'node:process'
import { badUsage, role, takesControlCodes } from '@kaynooo/cli-kit'
import { bunExecutor, listUnits } from './systemd'

export const SCOPE_OPTIONS = {
  user: { type: 'boolean', conflicts: ['system'] as const, description: 'query the user systemd instance (default)' },
  system: { type: 'boolean', conflicts: ['user'] as const, description: 'query the system systemd instance' },
} as const

export function resolveScope(values: { user?: boolean | undefined, system?: boolean | undefined }): Scope {
  return values.system === true ? 'system' : 'user'
}

export const GLOB = /[*?[]/

// A name systemctl would read as an option (`-H host`, `--root=/`) is refused, and so is a glob where the command changes units.
export function checkUnits(units: readonly string[], { glob = true } = {}): void {
  for (const unit of units) {
    if (unit.startsWith('-'))
      badUsage(`${unit} is not a unit name`)

    if (!glob && GLOB.test(unit))
      badUsage(`${unit}: name each unit, a glob acts on every loaded unit it matches`)
  }
}

/** Compiles an optional case-insensitive regex, throwing a usage error if invalid. */
export function compileRegex(pattern: string | undefined, optionName: string): RegExp | undefined {
  if (pattern === undefined)
    return undefined

  try {
    return new RegExp(pattern, 'i')
  }
  catch {
    return badUsage(`${optionName} takes a regex, ${pattern} is not one`)
  }
}

export function activeTone(active: string, sub?: string): Mark | Role {
  if (active === 'failed' || sub === 'failed')
    return 'problem'

  if (active === 'active')
    return 'ok'

  if (active === 'activating' || active === 'deactivating' || active === 'reloading' || active === 'maintenance' || sub === 'auto-restart')
    return 'warn'

  return 'label'
}

const STATE_GLYPHS: Record<Mark | 'label', string> = {
  ok: '●',
  problem: '✗',
  warn: '◐',
  note: '○',
  plan: '◇',
  label: '○',
}

export function formatActiveCell(active: string, sub?: string, stream: { isTTY?: boolean } = process.stdout): string {
  const tone = activeTone(active, sub)
  const tint = role(tone, stream)

  if (!takesControlCodes(stream))
    return active

  const glyph = tone in STATE_GLYPHS ? STATE_GLYPHS[tone as keyof typeof STATE_GLYPHS] : '○'

  return tint(`${glyph} ${active}`)
}

export function formatSubCell(active: string, sub: string, stream: { isTTY?: boolean } = process.stdout): string {
  const tone = activeTone(active, sub)

  return role(tone, stream)(sub)
}

/** Completion candidates for systemd units; swallows errors cleanly when D-Bus is unavailable. */
export async function unitCandidates(_typed: string[], executor: SystemdExecutor = bunExecutor): Promise<Candidate[]> {
  try {
    const { units } = await listUnits('user', { type: 'service', all: true }, executor)

    return units.map(unit => [unit.unit, `${unit.active} (${unit.sub})`])
  }
  catch {
    return []
  }
}
