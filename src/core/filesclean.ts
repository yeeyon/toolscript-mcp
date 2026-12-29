// The rules of the cleanup of the saveFile folders (~/.toolscript-mcp/files/): which names are session folders,
// when one is old, when a process touches its own, and the limits of one pass. This deletes files of the person, so
// each rule settles a doubt on the side of keeping the file. Pure: src/host/filesclean.ts reads the clock and the disk.

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** A folder is old when its newest change is more than this long ago. */
export const MAX_AGE_MS = 7 * 24 * HOUR_MS
/** A server touches its own folder when the last touch is this long ago. */
export const TOUCH_MS = 6 * HOUR_MS
/** How often a server looks whether a touch is due. */
export const CHECK_MS = 10 * MINUTE_MS
/** The pass runs this long after the start. Longer than CHECK_MS: after a sleep each live server touches first. */
export const FIRST_PASS_MS = 20 * MINUTE_MS

export const PASS_NAMES_MAX = 10_000
export const PASS_REMOVE_MAX = 100
export const PASS_MS = 5_000
/** A folder with more entries than this is left as it is. Above the names that one session can save (`SAVE_CAPS`). */
export const FOLDER_ENTRIES_MAX = 5_000

// The text that randomUUID writes. Upper case, a suffix or any other name is not ours.
const SESSION_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const isSessionFolder = (name: string): boolean => SESSION_FOLDER.test(name)

/** A time after `now` gives a negative age, so it is never old. */
export const isOld = (newest: number, now: number): boolean => now - newest > MAX_AGE_MS

export const needsTouch = (mtime: number, now: number): boolean => now - mtime >= TOUCH_MS || mtime > now

/** Both times are since the start of the process. A wall clock that was set, or a sleep that one of them counts, parts them. */
export const clockSteady = (wall: number, monotonic: number): boolean => Math.abs(wall - monotonic) <= HOUR_MS

/**
 * The timer of the pass fired this long, by the wall clock, after it was armed. Much longer than it was set for means
 * a sleep or a stall: the other servers have not had their time to touch their folders.
 */
export const firedLate = (waited: number): boolean => waited > FIRST_PASS_MS + MINUTE_MS

export const removedLine = (count: number): string =>
  `files: removed ${count} saveFile folders that were not used for 7 days`
