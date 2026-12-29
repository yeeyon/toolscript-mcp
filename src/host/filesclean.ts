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

/**
 * The entries of `dir`, at most `max` of them, one read at a time. `link` is what the listing says: on Windows lstat
 * calls a junction to a volume path (`\\?\Volume{...}`) a folder, and only the entry shows it is a link.
 */
const entriesIn = async (io: CleanFs, dir: string, max: number): Promise<{ name: string; link: boolean }[]> => {
  const handle = await io.opendir(dir)
  const entries: { name: string; link: boolean }[] = []
  try {
    while (entries.length < max) {
      const entry = await handle.read()
      if (entry === null) break
      entries.push({ name: entry.name, link: entry.isSymbolicLink() })
    }
  } finally {
    await handle.close()
  }
  return entries
}

/**
 * The files of a session folder that a pass may remove, or undefined for a folder that stays. The time is read before
 * the first look: a sleep inside the look then makes no folder old.
 */
const oldFiles = async (io: CleanFs, dir: string, now: () => number): Promise<string[] | undefined> => {
  const at = now()
  const first = await io.lstat(dir)
  if (!first.isDirectory() || !isOld(first.mtimeMs, at)) return undefined
  const entries = await entriesIn(io, dir, FOLDER_ENTRIES_MAX + 1)
  if (entries.length > FOLDER_ENTRIES_MAX) return undefined
  const files: string[] = []
  let newest = 0
  for (const { name, link } of entries) {
    const file = path.join(dir, name)
    const info = await io.lstat(file)
    if (link || !info.isFile()) return undefined
    newest = Math.max(newest, info.mtimeMs)
    files.push(file)
  }
  // The folder again, and last: its time is the freshest one that the pass can have.
  const info = await io.lstat(dir)
  if (!info.isDirectory()) return undefined
  return isOld(Math.max(newest, info.mtimeMs), at) ? files : undefined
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
  // Before the first look: a sleep in any call ends the pass before it removes more.
  const began = { wall: now(), mono: mono() }
  // Either clock: one stops in a sleep on some systems.
  const over = () => Math.max(now() - began.wall, mono() - began.mono) > PASS_MS || stopped?.() === true
  try {
    // A `files` that is a link leads somewhere that is not ours to clean.
    if (!(await io.lstat(folder)).isDirectory()) return 0
    const parent = await entriesIn(io, path.dirname(folder), PASS_NAMES_MAX)
    if (parent.find(e => e.name === path.basename(folder))?.link !== false) return 0
    for (const { name, link } of await entriesIn(io, folder, PASS_NAMES_MAX)) {
      if (removed >= PASS_REMOVE_MAX || over()) break
      if (link || !isSessionFolder(name) || name === path.basename(own)) continue
      const dir = path.join(folder, name)
      try {
        const files = await oldFiles(io, dir, now)
        // The budget again: the look can have slept.
        if (files !== undefined && !over() && (await removeFolder(io, dir, files))) removed++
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

export type Heartbeat = {
  /** The folder of this process. */
  readonly own: string
  readonly now?: () => number
  readonly fs?: CleanFs
  readonly timers?: Timers
}

/**
 * The sign of life of a process that can save files: it touches its own folder while it runs, so no pass of another
 * process removes it. One touch at a time. The timer keeps no process alive. The result stops it.
 */
export const startHeartbeat = ({
  own,
  now = Date.now,
  fs: io = fs.promises,
  timers = NODE_TIMERS,
}: Heartbeat): (() => void) => {
  let busy = false
  const check = timers.setInterval(() => {
    if (busy) return
    busy = true
    void touchOwn(own, now, io).finally(() => (busy = false))
  }, CHECK_MS)
  check.unref()
  return () => timers.clearInterval(check)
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
  const stopBeat = startHeartbeat({ own, now, fs: io, timers })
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
      stopBeat()
      if (pass !== undefined) timers.clearTimeout(pass)
    },
    idle: () => running,
  }
}
