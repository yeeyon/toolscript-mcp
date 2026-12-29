// Removes the saveFile folders that no session used for 7 days, and keeps the folder of this server new. Only a
// regular file directly in a session folder is ever unlinked, and then that folder with rmdir: never a recursive
// remove, never a link or a junction. No error leaves this file: a folder that cannot go stays.

import fs from 'node:fs'
import path from 'node:path'
import {
  CHECK_MS,
  FIRST_PASS_MS,
  FOLDER_ENTRIES_MAX,
  PASS_MS,
  PASS_NAMES_MAX,
  PASS_REMOVE_MAX,
  clockSteady,
  firedLate,
  isOld,
  isSessionFolder,
  needsTouch,
  removedLine,
} from '../core/filesclean.ts'
import { filesFolder } from '../core/paths.ts'

export type CleanFs = Pick<typeof fs.promises, 'lstat' | 'opendir' | 'unlink' | 'rmdir' | 'utimes'>

type Handle = { unref(): void }
export type Timers = {
  setTimeout(run: () => void, ms: number): Handle
  setInterval(run: () => void, ms: number): Handle
  clearTimeout(handle: Handle): void
  clearInterval(handle: Handle): void
}
const NODE_TIMERS: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  setInterval: (run, ms) => setInterval(run, ms),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
  clearInterval: handle => clearInterval(handle as NodeJS.Timeout),
}

const isGone = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** The names in `dir`, at most `max` of them, one read at a time. */
const namesIn = async (io: CleanFs, dir: string, max: number): Promise<string[]> => {
  const handle = await io.opendir(dir)
  const names: string[] = []
  try {
    while (names.length < max) {
      const entry = await handle.read()
      if (entry === null) break
      names.push(entry.name)
    }
  } finally {
    await handle.close()
  }
  return names
}

/** The files of a session folder that a pass may remove, or undefined for a folder that stays. */
const oldFiles = async (io: CleanFs, dir: string, now: () => number): Promise<string[] | undefined> => {
  if (!(await io.lstat(dir)).isDirectory()) return undefined
  const names = await namesIn(io, dir, FOLDER_ENTRIES_MAX + 1)
  if (names.length > FOLDER_ENTRIES_MAX) return undefined
  const files: string[] = []
  let newest = 0
  for (const name of names) {
    const file = path.join(dir, name)
    const info = await io.lstat(file)
    if (!info.isFile()) return undefined
    newest = Math.max(newest, info.mtimeMs)
    files.push(file)
  }
  // The folder last: its time is the freshest one that the pass can have.
  const info = await io.lstat(dir)
  if (!info.isDirectory()) return undefined
  return isOld(Math.max(newest, info.mtimeMs), now()) ? files : undefined
}

/** True when this call removed the folder. The first file that cannot be unlinked leaves the rest where it is. */
const removeFolder = async (io: CleanFs, dir: string, files: readonly string[]): Promise<boolean> => {
  for (const file of files) {
    try {
      await io.unlink(file)
    } catch (err) {
      if (!isGone(err)) return false
    }
  }
  await io.rmdir(dir)
  return true
}

export type Pass = {
  readonly folder: string
  /** The folder of this server. It is never removed. */
  readonly own: string
  readonly now: () => number
  readonly mono: () => number
  readonly fs: CleanFs
  readonly stopped?: () => boolean
}

/** One pass over the session folders. The number of folders that it removed. */
export const cleanPass = async ({ folder, own, now, mono, fs: io, stopped }: Pass): Promise<number> => {
  let removed = 0
  try {
    // A `files` that is a link leads somewhere that is not ours to clean.
    if (!(await io.lstat(folder)).isDirectory()) return 0
    const began = { wall: now(), mono: mono() }
    for (const name of await namesIn(io, folder, PASS_NAMES_MAX)) {
      // Either clock: one stops in a sleep on some systems, and a pass must not go on after one.
      const spent = Math.max(now() - began.wall, mono() - began.mono)
      if (removed >= PASS_REMOVE_MAX || spent > PASS_MS || stopped?.() === true) break
      if (!isSessionFolder(name) || name === path.basename(own)) continue
      const dir = path.join(folder, name)
      try {
        const files = await oldFiles(io, dir, now)
        if (files !== undefined && (await removeFolder(io, dir, files))) removed++
      } catch {
        // Another pass was first, or a file is held: the next pass of any process tries again.
      }
    }
  } catch {
    // No files folder, or one that cannot be read.
  }
  return removed
}

/** Sets the time of the folder of this server, when it exists and the touch is due. Nothing is made. */
export const touchOwn = async (own: string, now: () => number, io: CleanFs): Promise<void> => {
  try {
    const info = await io.lstat(own)
    const at = now()
    if (info.isDirectory() && needsTouch(info.mtimeMs, at)) await io.utimes(own, new Date(at), new Date(at))
  } catch {
    // No folder yet, or one that cannot be touched.
  }
}

export type FilesClean = {
  readonly home: string
  readonly own: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly log: (line: string) => void
  readonly fs?: CleanFs
  readonly now?: () => number
  readonly mono?: () => number
  readonly timers?: Timers
}

/**
 * The two timers of a server process: the sign of life of its own folder, and one pass 20 minutes after the start.
 * No file is read before a timer fires, and no timer keeps the process alive. TOOLSCRIPT_FILES_KEEP=1 gives no pass.
 */
export const startFilesClean = ({
  home,
  own,
  env,
  log,
  fs: io = fs.promises,
  now = Date.now,
  mono = () => performance.now(),
  timers = NODE_TIMERS,
}: FilesClean): { stop(): void; idle(): Promise<void> } => {
  const start = { wall: now(), mono: mono() }
  let stopped = false
  let running: Promise<void> = Promise.resolve()
  let pass: Handle | undefined
  const check = timers.setInterval(() => void touchOwn(own, now, io), CHECK_MS)
  check.unref()
  const arm = () => {
    const armed = now()
    pass = timers.setTimeout(() => {
      if (firedLate(now() - armed)) return arm()
      if (!clockSteady(now() - start.wall, mono() - start.mono)) return
      const folder = filesFolder(home)
      running = cleanPass({ folder, own, now, mono, fs: io, stopped: () => stopped }).then(removed => {
        if (removed > 0) log(removedLine(removed))
      })
    }, FIRST_PASS_MS)
    pass.unref()
  }
  if (env.TOOLSCRIPT_FILES_KEEP !== '1') arm()
  return {
    stop: () => {
      stopped = true
      timers.clearInterval(check)
      if (pass !== undefined) timers.clearTimeout(pass)
    },
    idle: () => running,
  }
}
