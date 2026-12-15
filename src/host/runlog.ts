// Appends one line to the run log in HOME. A failure never fails the run: it
// logs one line to stderr and goes on. When the log rotates, the runs of the file that the rename overwrites go into
// the saved gain history first (issue #359).

import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_FOLD_BYTES,
  emptyStore,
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
import { GAIN_LOCK_STALE_MS, GAIN_LOCK_WAIT_MS, localDay, loadStore, lockBlocked, writeStore } from './gainstore.ts'
import { dropLock, holdsLock, takeLock, type Held } from './oauthlock.ts'

const sizeOf = async (file: string): Promise<number> => (await fs.promises.stat(file).catch(() => undefined))?.size ?? 0

/** The text of a run log file, empty when it does not exist. */
export const readLog = async (file: string): Promise<string> => {
  try {
    return await fs.promises.readFile(file, 'utf8')
  } catch (err) {
    // POSIX gives ENOTDIR when a file is where the folder of the log goes, Windows ENOENT. No folder holds no log.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return ''
    throw err
  }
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
): Promise<void> => {
  try {
    const old = oldRunLogFile(home)
    const info = await fs.promises.stat(old).catch(() => undefined)
    if (info === undefined) return
    if (info.size > MAX_FOLD_BYTES) {
      log('the run log is too large to fold into the gain history: its runs leave the gain count')
      return
    }
    const loaded = await loadStore(home)
    if (loaded.kind === 'newer' || loaded.kind === 'unreadable') {
      log(
        loaded.kind === 'newer'
          ? 'the gain history is from a newer version: the runs of the old run log leave the gain count'
          : `the gain history cannot be read (${loaded.reason}): the runs of the old run log leave the gain count`,
      )
      return
    }
    const store = loaded.kind === 'ok' ? loaded.store : emptyStore()
    const entries = entriesOf(await readLog(old))
    const last = lastRunId(entries)
    // A file with no run that `gain.json` can name by its id cannot be told from a folded one: it is not folded.
    if (last === undefined) {
      if (entries.some(e => e !== 'unreadable'))
        log('the old run log has no run id that the gain history can hold: its runs leave the gain count')
      return
    }
    if (last === store.folded) return
    const now = (options.now ?? (() => new Date()))()
    const { days } = gainDays((options.env ?? process.env).TOOLSCRIPT_GAIN_DAYS)
    const { rows } = gainRows(entries, { dayOf: localDay, now, after: resetMs(store) })
    if (rows.length === 0) return
    // A lock that another process took over (it looked stale) is no longer ours: that process folds this file.
    if (!(await holdsLock(held))) return
    await (options.write ?? writeStore)(home, {
      version: 1,
      folded: last,
      resetAt: store.resetAt,
      rows: pruneRows(mergeRows(store.rows, rows), localDay(now), days),
    })
  } catch (err) {
    log(`cannot fold the run log into the gain history: ${errorText(err)}`)
  }
}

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
      await foldRunLog(home, held, log, options)
      // The rename overwrites `runs.1.jsonl`: with a lock that another process took over, that file may be one that it
      // has not folded yet. The line is appended and the next run tries again.
      if (!(await holdsLock(held))) {
        log('the gain history lock was taken over: the run log is not rotated this time')
        return
      }
      // A process that took the lock over may have rotated already: a new small file is never renamed over runs.1.jsonl.
      if (!rotates(await sizeOf(file), add, max)) return
    }
    await (options.rename ?? fs.promises.rename)(file, oldRunLogFile(home)).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    })
  } finally {
    if (held !== 'none') await dropLock(held)
  }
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
      await fs.promises.appendFile(file, line, { mode: 0o600 })
    } catch (err) {
      log(`cannot write the run log: ${errorText(err)}`)
    }
  }
  const turn = (queues.get(file) ?? Promise.resolve()).then(write)
  queues.set(file, turn)
  await turn
  if (queues.get(file) === turn) queues.delete(file)
}
