import { basename } from 'node:path'
import { isSecretName, MASK, maskEnviron, maskText, maskValue } from '@kaynooo/cli-kit'

export { MASK, maskEnviron, maskText, maskValue }

const FLAG = /^-{1,2}([\w.-]+)(=|$)/
const ASSIGNMENT_NAME = /^[\w.-]+$/
// Commands whose short -p flag carries a password; for the others (ssh, docker, psql) it is a port.
const PASSWORD_SPLIT = new Set(['sshpass'])
const PASSWORD_JOINED = new Set(['mysql', 'mysqldump', 'mysqladmin', 'mariadb', 'mariadb-dump'])

// A command line with secrets masked: `--password=x`, `--token x` and `API_KEY=x` words, and secret shapes in any other.
export function maskArgs(args: string[]): string[] {
  const command = basename(args[0] ?? '')
  let hidden = false

  return args.map((arg, index) => {
    if (hidden) {
      hidden = false

      return arg.startsWith('-') ? maskText(arg) : MASK
    }

    if (index > 0 && arg === '-p' && PASSWORD_SPLIT.has(command)) {
      hidden = true

      return arg
    }

    if (index > 0 && arg.length > 2 && arg.startsWith('-p') && PASSWORD_JOINED.has(command))
      return `-p${MASK}`

    const flag = FLAG.exec(arg)

    if (flag !== null) {
      if (flag[2] === '=')
        return `${arg.slice(0, flag[0].length)}${maskValue(flag[1]!, arg.slice(flag[0].length))}`

      hidden = isSecretName(flag[1]!)

      return arg
    }

    const equals = arg.indexOf('=')

    return equals > 0 && ASSIGNMENT_NAME.test(arg.slice(0, equals)) ? `${arg.slice(0, equals + 1)}${maskValue(arg.slice(0, equals), arg.slice(equals + 1))}` : maskText(arg)
  })
}
