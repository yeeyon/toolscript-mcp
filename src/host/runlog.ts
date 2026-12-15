// Appends one line to the run log in HOME. A failure never fails the run: it
// logs one line to stderr and goes on. When the log rotates, the runs of the file that the rename overwrites go into
// the saved gain history first (issue #359).

import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_FOLD_BYTES,
  emptyStore,
  firstRunId,
  type GainStore,
  gainDays,
  gainRows,
  lastRunId,
  mergeRows,
  pruneRows,
  resetMs,
} from '../core/gain.ts'
import { gainLockName, oldRunLogFile, runLogFile } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { MAX_LOG_BYTES, parseRunLine, rotates, type LogEntry } from '../core/runlog.ts'
import {
  GAIN_LOCK_STALE_MS,
  GAIN_LOCK_WAIT_MS,
  LOCK_LOST,
  localDay,
  loadStore,
  lockBlocked,
  lockGuard,
  writeStore,
} from './gainstore.ts'
import { dropLock, holdsLock, takeLock, type Held } from './oauthlock.ts'

const sizeOf = async (file: string): Promise<number> => (await fs.promises.stat(file).catch(() => undefined))?.size ?? 0

/** The text of a run log file, empty when it does not exist. */
export const readLog = async (file: string): Promise<string> => (await readLogBytes(file)).toString('utf8')

/** The bytes of a run log file, none when it does not exist. */
export const readLogBytes = async (file: string): Promise<Buffer> => {
  try {
    return await fs.promises.readFile(file)
  } catch (err) {
    // POSIX gives ENOTDIR when a file is where the folder of the log goes, Windows ENOENT. No folder holds no log.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return Buffer.alloc(0)
    throw err
  }
}

/**
 * The entries of an old log file that the history does not hold yet. The checkpoint of the store names the file by its
 * first run and says how many bytes were folded: of the same file only the bytes after them are new, so a fold whose
 * rename failed, and a line that came into the file after it, never fold the first part again. A store from before the
 * checkpoint knows the file by its last run only.
 */
export const unfolded = (store: GainStore, bytes: Buffer): { all: LogEntry[]; fresh: LogEntry[] } => {
  const all = entriesOf(bytes.toString('utf8'))
  if (
    store.foldedFirst !== null &&
    store.foldedBytes !== null &&
    firstRunId(all) === store.foldedFirst &&
    store.foldedBytes <= bytes.length
  )
    return { all, fresh: entriesOf(bytes.subarray(store.foldedBytes).toString('utf8')) }
  if (store.foldedFirst === null && store.folded !== null && lastRunId(all) === store.folded) return { all, fresh: [] }
  return { all, fresh: all }
}

/** The lines of a run log text as entries. */
export const entriesOf = (text: string): LogEntry[] =>
  text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(parseRunLine)

/** What a test may change: the size at which the log rotates, the rename, the write of the history, the clock and the environment. */
export type RunLogOptions = {
  readonly maxBytes?: number
  readonly rename?: (from: string, to: string) => Promise<void>
  readonly write?: typeof writeStore
  /** Runs between the open of the log and the write of a line: a test rotates the log there. */
  readonly afterOpen?: () => Promise<void>
  /** Runs between the write of a line and the check that the file still has a name. */
  readonly afterWrite?: () => Promise<void>
  readonly now?: () => Date
  readonly env?: NodeJS.ProcessEnv
}

/**
 * Adds the runs of `runs.1.jsonl`, the file that the next rename overwrites, to the gain history. The caller holds the
 * lock. A history that is newer or unreadable, a file over MAX_FOLD_BYTES or a failed write logs one line and folds
 * nothing: the run log keeps its older promise of a cap. A file whose last run is `folded` is in the history already.
 */
const foldRunLog = async (
  home: string,
  held: Held,
  log: (line: string) => void,
  options: RunLogOptions,
  again?: GainStore,
): Promise<Folded | undefined> => {
  try {
    const old = oldRunLogFile(home)
    const info = await fs.promises.stat(old).catch(() => undefined)
    if (info === undefined) return
    if (info.size > MAX_FOLD_BYTES) {
      log('the run log is too large to fold into the gain history: its runs leave the gain count')
      return
    }
    // A second pass starts from the store before the first one: its rows are not added twice.
    let store = again
    if (store === undefined) {
      const loaded = await loadStore(home)
      if (loaded.kind === 'newer' || loaded.kind === 'unreadable') {
        log(
          loaded.kind === 'newer'
            ? 'the gain history is from a newer version: the runs of the old run log leave the gain count'
            : `the gain history cannot be read (${loaded.reason}): the runs of the old run log leave the gain count`,
        )
        return
      }
      store = loaded.kind === 'ok' ? loaded.store : emptyStore()
    }
    const bytes = await readLogBytes(old)
    const { all, fresh: entries } = unfolded(store, bytes)
    const last = lastRunId(all)
    const first = firstRunId(all)
    // A file with no run that `gain.json` can name by its id cannot be told from a folded one: it is not folded.
    if (last === undefined || first === undefined) {
      if (all.some(e => e !== 'unreadable'))
        log('the old run log has no run id that the gain history can hold: its runs leave the gain count')
      return
    }
    if (entries.length === 0) return
    const now = (options.now ?? (() => new Date()))()
    const { days } = gainDays((options.env ?? process.env).TOOLSCRIPT_GAIN_DAYS)
    const { rows } = gainRows(entries, { dayOf: localDay, now, after: resetMs(store) })
    if (rows.length === 0) return
    // A lock that another process took over (it looked stale) is no longer ours: that process folds this file.
    if (!(await holdsLock(held))) return
    await (options.write ?? writeStore)(
      home,
      {
        version: 1,
        folded: last,
        foldedFirst: first,
        foldedBytes: bytes.length,
        resetAt: store.resetAt,
        rows: pruneRows(mergeRows(store.rows, rows), localDay(now), days),
      },
      lockGuard(held),
    )
    return { size: bytes.length, base: store }
  } catch (err) {
    // A write that found the lock gone: the lock check of `rotate` says so, and the file stays for its new holder.
    if ((err as NodeJS.ErrnoException).code === LOCK_LOST) return undefined
    log(`cannot fold the run log into the gain history: ${errorText(err)}`)
    return undefined
  }
}

/** A fold that was written: the size that the old log had before it was read, and the store that it started from. */
type Folded = { readonly size: number; readonly base: GainStore }

/** How many times a fold starts again because a late write made the old log grow before the rename. */
const REFOLDS = 3

/**
 * Rotates the run log under the lock of the gain history: fold, then rename. 'busy' (another process holds the lock to
 * the deadline) means no rotation now: the line is appended and the next run tries again. Without a lock the log
 * rotates with no fold.
 */
const rotate = async (
  home: string,
  add: number,
  log: (line: string) => void,
  options: RunLogOptions,
): Promise<void> => {
  const file = runLogFile(home)
  const max = options.maxBytes ?? MAX_LOG_BYTES
  // The lock name is outside the guarded folders: a folder or a link that a nested call put there is no lock.
  const blocked = await lockBlocked(home)
  if (blocked) log('the gain history lock path is not a regular file: the run log rotates without a gain history fold')
  const held = blocked
    ? 'none'
    : await takeLock(
        gainLockName(home),
        Date.now() + GAIN_LOCK_WAIT_MS,
        GAIN_LOCK_STALE_MS,
        undefined,
        'The run log rotates without a gain history fold.',
      )
  if (held === 'busy') return
  try {
    // Another process may have rotated while this one waited for the lock.
    if (held !== 'none') {
      if (!rotates(await sizeOf(file), add, max)) return
      let folded = await foldRunLog(home, held, log, options)
      for (let refolds = 0; ; refolds++) {
        // The rename overwrites `runs.1.jsonl`: with a lock that another process took over, that file may be one that it
        // has not folded yet. The line is appended and the next run tries again.
        if (!(await holdsLock(held))) {
          log('the gain history lock was taken over: the run log is not rotated this time')
          return
        }
        // A process that took the lock over may have rotated already: a new small file is never renamed over runs.1.jsonl.
        if (!rotates(await sizeOf(file), add, max)) return
        // A host that opened the log before the last rotation can still write into `runs.1.jsonl`: a line that came after
        // the fold read the file is folded again, from the store before the first fold, before the rename takes it away.
        if (folded === undefined || refolds >= REFOLDS || (await sizeOf(oldRunLogFile(home))) === folded.size) break
        folded = await foldRunLog(home, held, log, options, folded.base)
      }
    }
    await (options.rename ?? fs.promises.rename)(file, oldRunLogFile(home)).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    })
  } finally {
    if (held !== 'none') await dropLock(held)
  }
}

/** Where a line went that was written into a file that has no name any more: that file's first run and the end of the line. */
type Lost = { readonly first: string | undefined; readonly end: number }

/** Reads the nameless file through the open handle (a POSIX file stays readable) and finds the line in it. */
const locate = async (handle: fs.promises.FileHandle, size: number, line: string): Promise<Lost> => {
  if (size > MAX_FOLD_BYTES) return { first: undefined, end: -1 }
  const buffer = Buffer.alloc(size)
  let read = 0
  while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  const bytes = buffer.subarray(0, read)
  const at = bytes.lastIndexOf(Buffer.from(line))
  return { first: firstRunId(entriesOf(bytes.toString('utf8'))), end: at < 0 ? -1 : at + Buffer.byteLength(line) }
}

/**
 * Writes the line of a lost file again, unless the history holds it. The history holds it when its checkpoint names that
 * file by its first run and its bytes reach the end of the line: a rotation folded the file after the line came into it.
 * Under the lock no rotation can take the log away. Without the lock nothing is written: a rare lost run is better than
 * one that counts twice.
 */
const replay = async (home: string, line: string, lost: Lost, log: (line: string) => void): Promise<void> => {
  const held = (await lockBlocked(home))
    ? 'none'
    : await takeLock(
        gainLockName(home),
        Date.now() + GAIN_LOCK_WAIT_MS,
        GAIN_LOCK_STALE_MS,
        undefined,
        'A run line of a replaced log file is not written again.',
      )
  if (held === 'busy' || held === 'none') {
    log(
      'a run line went into a log file that was replaced, and the gain history lock was not available: it is not written again',
    )
    return
  }
  try {
    const loaded = await loadStore(home)
    const store = loaded.kind === 'ok' ? loaded.store : undefined
    const folded =
      store !== undefined &&
      lost.first !== undefined &&
      lost.end >= 0 &&
      store.foldedFirst === lost.first &&
      store.foldedBytes !== null &&
      store.foldedBytes >= lost.end
    if (!folded) await fs.promises.appendFile(runLogFile(home), line, { mode: 0o600 })
  } finally {
    await dropLock(held)
  }
}

/**
 * Appends one line. A rotation by another process that replaced the file between the open and the write leaves the line
 * in a file that has no name any more (`nlink` 0). Then `replay` writes it again, or not when it was folded already.
 */
const appendLine = async (
  home: string,
  line: string,
  log: (line: string) => void,
  options: RunLogOptions,
): Promise<void> => {
  const handle = await fs.promises.open(runLogFile(home), 'a+', 0o600)
  let lost: Lost | undefined
  try {
    await options.afterOpen?.()
    await handle.appendFile(line)
    await options.afterWrite?.()
    const info = await handle.stat()
    if (info.nlink === 0) lost = await locate(handle, info.size, line)
  } finally {
    await handle.close()
  }
  if (lost !== undefined) await replay(home, line, lost, log)
}

// One write at a time per file in this process, so the size check, the rename
// and the append of two runs never interleave.
const queues = new Map<string, Promise<void>>()

export const appendRunLog = async (
  home: string,
  line: string,
  log: (line: string) => void,
  options: RunLogOptions = {},
): Promise<void> => {
  const file = runLogFile(home)
  const write = async (): Promise<void> => {
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const add = Buffer.byteLength(line)
      // Another process may rotate between the size check and the rename: a missing file means it did.
      if (rotates(await sizeOf(file), add, options.maxBytes)) await rotate(home, add, log, options)
      // Only the person reads it: tool names show what the programs did.
      await appendLine(home, line, log, options)
    } catch (err) {
      log(`cannot write the run log: ${errorText(err)}`)
    }
  }
  const turn = (queues.get(file) ?? Promise.resolve()).then(write)
  queues.set(file, turn)
  await turn
  if (queues.get(file) === turn) queues.delete(file)
}
