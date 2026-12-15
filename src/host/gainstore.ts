// The saved `gain` history (issue #359): `~/.toolscript-mcp/learned/gain.json`, which holds the days of the runs that
// left the run log. It is written only when the run log rotates (`foldRunLog` in runlog.ts) and by `gain --reset`,
// always under the lock of `takeLock`. It is read as untrusted text (`parseGain`).

import fs from 'node:fs'
import path from 'node:path'
import { dayOfParts, emptyStore, parseGain, resetMs, storeText, type GainStore } from '../core/gain.ts'
import { gainFile, gainLockFile, gainLockName } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { blockedRetry, writeConfig } from './configfile.ts'
import { dropLock, holdsLock, takeLock, type Held, type LockFs } from './oauthlock.ts'
import { readText } from './shapes.ts'

/** The one local day function: the local year, month and date of a time, as `YYYY-MM-DD`. No locale, no zone table. */
export const localDay = (time: Date): string => dayOfParts(time.getFullYear(), time.getMonth() + 1, time.getDate())

/** How long a rotation or a reset waits for the lock, and when a lock counts as stale. */
export const GAIN_LOCK_WAIT_MS = 2000
export const GAIN_LOCK_STALE_MS = 10_000

export type Loaded =
  | { readonly kind: 'ok'; readonly store: GainStore }
  /** The file is not a store: it counts as empty and the next write replaces it. */
  | { readonly kind: 'broken' }
  /** The file is from a newer version: it is read and replaced by no one. */
  | { readonly kind: 'newer' }
  /** The file exists and cannot be read: its content is unknown, so nothing replaces it. */
  | { readonly kind: 'unreadable'; readonly reason: string }

/** Reads `gain.json`. A missing file is an empty store. */
export const loadStore = async (home: string): Promise<Loaded> => {
  try {
    const text = await readText(gainFile(home), 2 * 1024 * 1024)
    return text === undefined ? { kind: 'ok', store: emptyStore() } : parseGain(text)
  } catch (err) {
    return { kind: 'unreadable', reason: errorText(err) }
  }
}

/**
 * A write that another process blocks (on Windows, a scanner that holds `gain.json` open) is tried again 4 times, 250 ms
 * apart: one second at most, so the fold never holds the lock near its stale age (GAIN_LOCK_STALE_MS).
 */
export const STORE_WRITE_RETRIES = 4
export const STORE_WRITE_WAIT_MS = 250

/** The code of the error that a guarded write throws when the lock is no longer this process's. */
export const LOCK_LOST = 'ELOCKLOST'

/**
 * A writer for `writeStore` that checks the lock before each try, also the tries of a blocked write: a process that
 * stalled past the stale age and lost its lock to another one must not write what it read before.
 */
export const lockGuard =
  (held: Held): typeof writeConfig =>
  async (...args) => {
    if (!(await holdsLock(held))) throw Object.assign(new Error('the lock was taken over'), { code: LOCK_LOST })
    return writeConfig(...args)
  }

/** Writes the store: a 0600 temp file and a rename, in a 0700 folder. The caller holds the lock. */
export const writeStore = async (
  home: string,
  store: GainStore,
  put: typeof writeConfig = writeConfig,
): Promise<void> => {
  await fs.promises.mkdir(path.dirname(gainFile(home)), { recursive: true, mode: 0o700 })
  await blockedRetry(() => put(gainFile(home), storeText(store), true), STORE_WRITE_RETRIES, STORE_WRITE_WAIT_MS)
}

/** True when `gain.lock` exists and is not a regular file: a folder or a link that a nested call put there is no lock. */
export const lockBlocked = async (home: string): Promise<boolean> => {
  const found = await fs.promises.lstat(gainLockFile(home)).catch(() => undefined)
  return found !== undefined && !found.isFile()
}

/**
 * Sets the store back to zero: no rows, `resetAt` now, `folded` kept. The run log is not touched. `now` is read once
 * the lock is held, after any question to the person, so runs that ended during the question are not counted, and
 * `resetAt` never moves back past an earlier reset. With no lock the history is not changed: two resets at once could
 * overwrite each other. `lockIo` is for a test.
 */
export const resetStore = async (
  home: string,
  now: () => Date,
  lockIo?: LockFs,
  afterRead?: () => Promise<void>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly text: string }> => {
  if (await lockBlocked(home))
    return { ok: false, text: `${gainLockFile(home)} is not a regular file. Remove it, then run gain --reset again.` }
  const held = await takeLock(
    gainLockName(home),
    Date.now() + GAIN_LOCK_WAIT_MS,
    GAIN_LOCK_STALE_MS,
    lockIo,
    'gain --reset needs it, so it changes nothing.',
  )
  if (held === 'busy')
    return { ok: false, text: 'another toolscript-mcp process holds the gain history. Try again in a moment.' }
  if (held === 'none')
    return { ok: false, text: `cannot make the lock file ${gainLockFile(home)}, so the gain history was not changed.` }
  try {
    const loaded = await loadStore(home)
    if (loaded.kind === 'newer')
      return {
        ok: false,
        text: 'the saved gain history is from a newer version of toolscript-mcp, so it was not changed.',
      }
    if (loaded.kind === 'unreadable')
      return { ok: false, text: `the saved gain history cannot be read (${loaded.reason}), so it was not changed.` }
    const folded = loaded.kind === 'ok' ? loaded.store.folded : null
    const before = loaded.kind === 'ok' ? resetMs(loaded.store) : undefined
    await afterRead?.()
    // A lock that another process took over (it looked stale) is no longer ours: what was read may be out of date. The
    // check also runs before each try of a blocked write.
    const at = new Date(Math.max(now().getTime(), before ?? 0))
    await writeStore(
      home,
      {
        version: 1,
        folded,
        foldedFirst: loaded.kind === 'ok' ? loaded.store.foldedFirst : null,
        foldedBytes: loaded.kind === 'ok' ? loaded.store.foldedBytes : null,
        resetAt: at.toISOString(),
        rows: [],
      },
      lockGuard(held),
    )
    return { ok: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === LOCK_LOST)
      return {
        ok: false,
        text: 'the gain history lock was taken over by another process, so the history was not changed. Run gain --reset again.',
      }
    return { ok: false, text: `cannot write the gain history: ${errorText(err)}` }
  } finally {
    await dropLock(held)
  }
}
