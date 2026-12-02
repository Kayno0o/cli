#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import type { ExitRow } from '@kaynooo/cli-kit'
import { existsSync } from 'node:fs'
import process from 'node:process'
import { badUsage, duration, fail, formatDuration, formatElapsed, jsonOption, paint, parse, printJson, runCli, wholeNumber } from '@kaynooo/cli-kit'
import { liveRegion } from '@kaynooo/cli-kit/progress'
import { exitCode, isTranscript, taskEnd, taskFile } from './task'
import { numbered, POLL_MS, TIMEOUT_EXIT, TIMEOUT_OPTION, waitConditions } from './wait'

const TASK_USAGE = `waitfor task [options] <task id | file>

Waits for a Claude Code background task to end, then prints its exit code, its last lines and the (fail) and error: lines above them.
The task is the id a background Bash call returned, or the path of its .output file.`

const TASK_EXITS: ExitRow[] = [
  [0, 'the task exited 0'],
  [1, 'it exited with another code'],
  [124, 'it timed out'],
  [2, 'a usage error'],
]

const TASK_OPTIONS = {
  lines: { type: 'string', short: 'n', description: 'how many of its last lines to print (20)' },
  timeout: TIMEOUT_OPTION,
  json: jsonOption('{met, task, path, code, ms, failures, tail, reason?}'),
  quiet: { type: 'boolean', short: 'q', description: 'no live progress line' },
} as const

async function waitTask(args: string[]): Promise<number> {
  const { values, positionals: [task] } = parse(args, TASK_USAGE, TASK_OPTIONS, {
    positionals: ['<task>'],
    exits: TASK_EXITS,
    examples: ['waitfor task b92stimuo', 'waitfor task /tmp/claude/tasks/b92.output -n 40'],
  })
  const path = taskFile(task)

  if (path === undefined)
    badUsage(`no background task ${task}: give the id a background Bash call returned, or the path of its .output file`)

  if (!existsSync(path))
    badUsage(`no output file ${path}: ${task} is no background task of this machine`)

  if (isTranscript(path))
    badUsage(`${task} is a subagent, whose end its notification reports: waitfor task waits on a background Bash task`)

  const lines = wholeNumber(values.lines, 'lines', 20)
  const timeout = duration(values.timeout, 'timeout', 5 * 60_000)
  const started = Date.now()
  const { dim } = paint(process.stderr)
  const region = values.quiet === true ? undefined : liveRegion(spinner => [`${spinner} task ${task}: still running ${dim(formatElapsed(Date.now() - started))}`])
  let code: number | undefined

  try {
    for (;;) {
      code = await exitCode(path)

      if (code !== undefined || Date.now() - started >= timeout)
        break

      await Bun.sleep(POLL_MS)
    }
  }
  finally {
    region?.stop()
  }

  const { failures, tail } = await taskEnd(path, lines)
  const ms = Date.now() - started

  if (code === undefined) {
    if (values.json === true) {
      printJson({ met: false, reason: 'timeout', task, path, code: null, ms, failures, tail })

      return TIMEOUT_EXIT
    }

    const last = tail.length === 0 ? '' : `\nlast lines of ${path}:\n${numbered(tail)}`

    fail(`gave up after ${formatDuration(timeout)}: task ${task} is still running${last}`, TIMEOUT_EXIT)
  }

  if (values.json === true) {
    printJson({ met: true, task, path, code, ms, failures, tail })

    return code === 0 ? 0 : 1
  }

  const last = tail.length === 0 ? '' : `\nlast lines of ${path}:\n${numbered(tail)}`
  const failed = failures.length === 0 ? '' : `\n(fail) and error: lines above them:\n${numbered(failures)}`

  console.log(`task ${task} exited with code ${code}, waited ${formatDuration(ms)}${failed}${last}`)

  return code === 0 ? 0 : 1
}

process.exitCode = await runCli({
  name: 'waitfor',
  about: 'waits until a file shows a line or goes idle, a port listens or frees up, a URL answers 2xx, a Docker service is healthy, a process exits or a command exits 0',
  replaces: 'sleep loops, tail -f and until ! pgrep -f',
  defaultCommand: 'wait',
  runBare: true,
  examples: [
    ['waitfor --file dev.log --from-end --until "ready in" --fail error', 'a dev server up from new log lines, or its first error'],
    ['waitfor --port 5432 --while-pid 1234 -t 2m', 'Postgres accepting connections while its launcher is alive'],
    ['waitfor --port-free 8000', 'old server has released port 8000'],
    ['waitfor --file out.bin --idle 2s', 'file finished writing and stayed unchanged for 2s'],
    ['waitfor task b92stimuo', 'wait for a Claude Code background Bash task to finish'],
  ],
  commands: {
    wait: { run: waitConditions, summary: 'wait for file, port, URL, Docker health, pid or command conditions' },
    task: { run: waitTask, summary: 'wait for a Claude Code background Bash task to end' },
  },
})
