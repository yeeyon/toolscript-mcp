// `toolscript-mcp onboard tasks` (issue #384): finds the build and test commands below the current folder and prints
// them as tasks of the built-in Workspace. A dry run only: it reads files, runs no command, starts no process or server,
// uses no network and writes nothing. The choice of the tasks is in src/core/onboardtasks.ts.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  chooseTasks,
  DETECT_LIMITS,
  isInputName,
  LOCK_FILES,
  ONBOARD_TASKS_USAGE,
  planText,
  taskLines,
  type Input,
  type Npm,
} from '../core/onboardtasks.ts'
import { errorText } from '../core/protocol.ts'
import { DEFAULT_SKIP } from '../core/workspace.ts'
import type { CheckIo } from './diagnose.ts'
import { readRegular } from './regularfile.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

const exists = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined

/**
 * The lockfile of pnpm or yarn that covers `folder`: in it or above it up to the start folder, or above the start folder
 * inside the same git repository.
 */
const lockAbove = (folder: string, root: string): string | undefined => {
  let lock: string | undefined
  let above = false
  for (let dir = folder; ; dir = path.dirname(dir)) {
    lock ??= LOCK_FILES.find(name => exists(path.join(dir, name)))
    if (lock !== undefined && !above) return lock
    if ((above || dir === root) && exists(path.join(dir, '.git'))) return lock
    if (path.dirname(dir) === dir) return undefined
    above ||= dir === root
  }
}

/**
 * The input files below `root`, the folders of one level before the next, names in order. A link is never followed.
 * `stopped`: the line for a bound that ended the scan.
 */
export const scan = (root: string, now: () => number): { inputs: Input[]; stopped: string[] } => {
  const inputs: Input[] = []
  const deadline = now() + DETECT_LIMITS.millis
  const stop = (what: string) => ({
    inputs,
    stopped: ['the scan stopped after ' + what + '. The list can lack tasks.'],
  })
  const late = () => now() > deadline
  const seconds = DETECT_LIMITS.millis / 1000 + ' s'
  let queue: string[][] = [[]]
  let files = 0
  for (let depth = 0; depth <= DETECT_LIMITS.depth; depth++) {
    const next: string[][] = []
    for (const folder of queue) {
      const here = path.join(root, ...folder)
      const entries: fs.Dirent[] = []
      try {
        const dir = fs.opendirSync(here)
        try {
          for (let e = dir.readSync(); e !== null; e = dir.readSync()) {
            if (late()) return stop(seconds)
            entries.push(e)
          }
        } finally {
          dir.closeSync()
        }
      } catch {
        inputs.push({ folder: folder.slice(0, -1), name: folder.at(-1) ?? '.', problem: 'the folder cannot be read' })
        continue
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1))
      for (const e of entries) {
        const skipped = e.name.startsWith('.') || DEFAULT_SKIP.includes(e.name)
        if (e.isSymbolicLink()) {
          if (!skipped || isInputName(e.name))
            inputs.push({ folder, name: e.name, problem: 'it is a link, which the scan does not follow' })
        } else if (e.isDirectory()) {
          if (!skipped) next.push([...folder, e.name])
        } else if (isInputName(e.name)) {
          if (late()) return stop(seconds)
          if (files++ >= DETECT_LIMITS.files) return stop(DETECT_LIMITS.files + ' files')
          const read = readRegular(path.join(here, e.name), DETECT_LIMITS.fileBytes)
          const lock = e.name === 'package.json' ? lockAbove(here, root) : undefined
          inputs.push({
            folder,
            name: e.name,
            ...(read.ok ? { text: read.text } : { problem: read.reason }),
            ...(lock !== undefined && { lock }),
          })
        }
      }
    }
    queue = next
  }
  return { inputs, stopped: [] }
}

/** `file` with its links resolved, or as it is when that fails. */
const realFile = (file: string): string => {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

/**
 * How an npm script starts. On Windows `npm` is a .cmd file, which a task cannot start, so node runs the npm-cli.js in
 * the folder of node.exe. A version manager can start node through a link that lasts only as long as one shell (fnm), so
 * the task names the real folder.
 */
const npmStart = (platform: string, started: string): Npm => {
  if (platform !== 'win32') return { command: 'npm', args: [] }
  const execPath = realFile(started)
  const cli = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return fs.statSync(cli, { throwIfNoEntry: false })?.isFile()
    ? { command: execPath, args: [cli] }
    : { reason: 'there is no node_modules/npm/bin/npm-cli.js beside node.exe, and a task cannot start npm.cmd' }
}

export type DetectOptions = {
  readonly root: string
  readonly platform: string
  readonly execPath: string
  readonly now: () => number
}

/** The lines of the dry run for `root`. */
export const detectLines = ({ root, platform, execPath, now }: DetectOptions): string[] => {
  const { inputs, stopped } = scan(root, now)
  const found = chooseTasks(inputs, npmStart(platform, execPath), platform, digest)
  const plan = digest(planText(root, inputs, found, digest)).slice(0, 16)
  return taskLines(root, found, stopped, plan)
}

/** Runs `onboard tasks` in the current folder and returns the exit code. */
export const runOnboardTasks = (args: readonly string[], io: CheckIo): number => {
  try {
    const { values } = parseArgs({ args: [...args], options: { help: { type: 'boolean', short: 'h' } } })
    if (values.help) {
      io.print(ONBOARD_TASKS_USAGE)
      return 0
    }
  } catch (err) {
    io.print(errorText(err) + '\n' + ONBOARD_TASKS_USAGE)
    return 2
  }
  try {
    const root = fs.realpathSync.native(process.cwd())
    io.print(detectLines({ root, platform: io.platform, execPath: process.execPath, now: Date.now }).join('\n'))
    return 0
  } catch (err) {
    io.print('cannot read the current folder: ' + errorText(err))
    return 1
  }
}
