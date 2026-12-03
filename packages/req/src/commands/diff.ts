import type { Change, ExitRow } from '@kaynooo/cli-kit'
import process from 'node:process'
import { badUsage, changeLines, formatSize, jsonOption, marked, parse, printJson, role, section } from '@kaynooo/cli-kit'
import { buildUrl, maskUrl, redactText, resolveHeaders } from '../env'
import { executeRequest, loadDataInput } from '../http'
import { diffJson, diffJsonMasked, diffText } from '../inspect'
import { parseMethod, parseTimeout, SHARED_AUTH_OPTIONS } from './shared'

const DIFF_USAGE = `req diff [options] <urlA> <urlB>: fetch two URLs and report status and semantic JSON (or text) differences

Object key order is ignored when both responses are JSON, reporting exact $.path changes.`

const DIFF_EXITS: ExitRow[] = [
  [0, 'responses match'],
  [1, 'responses differ or a request failed'],
  [2, 'a usage error'],
  [124, 'a request timed out'],
]

const DIFF_OPTIONS = {
  ...SHARED_AUTH_OPTIONS,
  method: { type: 'string', short: 'X', description: 'HTTP method sent to both URLs (GET, or POST when -d is set)' },
  data: { type: 'string', short: 'd', description: 'request body sent to both URLs: inline text, @file or -' },
  timeout: { type: 'string', short: 't', description: 'request timeout per URL (20s)' },
  follow: { type: 'boolean', negative: 'do not follow HTTP redirects' },
  raw: { type: 'boolean', description: 'disable secret masking before diffing bodies' },
  json: jsonOption('{equal, status, kind, changes, a, b}'),
} as const

const MASKED_DIFFERS = '(masked, differs)'

function compactValue(value: unknown): string {
  const text = JSON.stringify(value)

  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

export async function diffCmd(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, DIFF_USAGE, DIFF_OPTIONS, {
    positionals: ['<urlA>', '<urlB>'],
    allowNegative: true,
    exits: DIFF_EXITS,
    examples: [
      'req diff https://staging.example.com/v1/users https://prod.example.com/v1/users',
      ['req diff http://localhost:3000/api http://localhost:3001/api --bearer-env API_TOKEN', 'compare two authenticated endpoints'],
    ],
  })

  let method = values.data !== undefined ? 'POST' : 'GET'

  if (values.method !== undefined)
    method = parseMethod(values.method)

  if ((method === 'GET' || method === 'HEAD') && values.data !== undefined)
    badUsage(`${method} requests cannot carry a body (-d)`)

  const timeoutMs = parseTimeout(values.timeout)
  const urlA = buildUrl(positionals[0], values.query ?? [])
  const urlB = buildUrl(positionals[1], values.query ?? [])
  const { headers, secrets } = await resolveHeaders({
    headers: values.header,
    headerEnv: values['header-env'],
    bearerEnv: values['bearer-env'],
    basicEnv: values['basic-env'],
    envFiles: values['env-file'],
  })
  const body = await loadDataInput(values.data)
  const common = {
    method,
    headers,
    body,
    timeoutMs,
    follow: values.follow !== false,
    insecure: values.insecure === true,
    secrets,
  }

  const [resA, resB] = await Promise.all([
    executeRequest({ ...common, url: urlA }),
    executeRequest({ ...common, url: urlB }),
  ])

  const raw = values.raw === true
  const statusEqual = resA.status === resB.status
  const maskedUrlA = maskUrl(resA.url, secrets)
  const maskedUrlB = maskUrl(resB.url, secrets)

  if (resA.isJson && resB.isJson) {
    const changes = raw ? diffJson(resA.parsedJson, resB.parsedJson) : diffJsonMasked(resA.parsedJson, resB.parsedJson, secrets)
    const equal = statusEqual && changes.length === 0

    if (values.json === true) {
      printJson({
        equal,
        status: { a: resA.status, b: resB.status, equal: statusEqual },
        kind: 'json',
        changes,
        a: { url: maskedUrlA, status: resA.status, ms: resA.ms, bytes: resA.bytes },
        b: { url: maskedUrlB, status: resB.status, ms: resB.ms, bytes: resB.bytes },
      })

      return equal ? 0 : 1
    }

    const label = role('label', process.stdout)

    console.log(`${label('A')} ${resA.status} ${maskedUrlA} ${label(`(${resA.ms}ms, ${formatSize(resA.bytes)})`)}`)
    console.log(`${label('B')} ${resB.status} ${maskedUrlB} ${label(`(${resB.ms}ms, ${formatSize(resB.bytes)})`)}`)

    if (equal) {
      console.log(marked('ok', 'responses match', process.stdout))

      return 0
    }

    const rows: Change[] = []

    if (!statusEqual)
      rows.push({ kind: 'change', label: 'status', detail: `${resA.status} → ${resB.status}` })

    for (const entry of changes) {
      if (entry.masked === true)
        rows.push({ kind: 'change', label: entry.path, detail: MASKED_DIFFERS })
      else if (entry.kind === 'add')
        rows.push({ kind: 'add', label: entry.path, detail: compactValue(entry.after) })
      else if (entry.kind === 'remove')
        rows.push({ kind: 'remove', label: entry.path, detail: compactValue(entry.before) })
      else
        rows.push({ kind: 'change', label: entry.path, detail: `${compactValue(entry.before)} → ${compactValue(entry.after)}` })
    }

    console.log('')
    console.log(section('Differences', rows.length, process.stdout))

    for (const line of changeLines(rows, process.stdout))
      console.log(line)

    return 1
  }

  const textA = raw ? resA.rawBody : redactText(resA.rawBody, secrets)
  const textB = raw ? resB.rawBody : redactText(resB.rawBody, secrets)
  const lines = diffText(textA, textB)
  const bodyChanges = lines.filter(entry => entry.kind !== 'same')
  // Masking can make two different bodies read alike: compared raw, they still differ.
  const maskedDiffers = !raw && diffText(resA.rawBody, resB.rawBody).filter(entry => entry.kind !== 'same').length > bodyChanges.length
  const equal = statusEqual && bodyChanges.length === 0 && !maskedDiffers

  if (values.json === true) {
    printJson({
      equal,
      status: { a: resA.status, b: resB.status, equal: statusEqual },
      kind: 'text',
      changes: bodyChanges,
      ...(maskedDiffers ? { masked: true } : {}),
      a: { url: maskedUrlA, status: resA.status, ms: resA.ms, bytes: resA.bytes },
      b: { url: maskedUrlB, status: resB.status, ms: resB.ms, bytes: resB.bytes },
    })

    return equal ? 0 : 1
  }

  const label = role('label', process.stdout)

  console.log(`${label('A')} ${resA.status} ${maskedUrlA} ${label(`(${resA.ms}ms, ${formatSize(resA.bytes)})`)}`)
  console.log(`${label('B')} ${resB.status} ${maskedUrlB} ${label(`(${resB.ms}ms, ${formatSize(resB.bytes)})`)}`)

  if (equal) {
    console.log(marked('ok', 'responses match', process.stdout))

    return 0
  }

  console.log('')
  console.log(section('Differences', bodyChanges.length + (statusEqual ? 0 : 1) + (maskedDiffers ? 1 : 0), process.stdout))

  if (!statusEqual)
    console.log(changeLines([{ kind: 'change', label: 'status', detail: `${resA.status} → ${resB.status}` }], process.stdout)[0])

  if (maskedDiffers)
    console.log(changeLines([{ kind: 'change', label: 'body', detail: MASKED_DIFFERS }], process.stdout)[0])

  const ok = role('ok', process.stdout)
  const problem = role('problem', process.stdout)

  for (const entry of lines) {
    if (entry.kind === 'add')
      console.log(`${ok('+')} ${entry.line}`)
    else if (entry.kind === 'remove')
      console.log(`${problem('-')} ${entry.line}`)
  }

  return 1
}
