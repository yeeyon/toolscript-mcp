// Writes the toolscript-mcp config for init and allow.

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'

/** How long a change that another process blocks is tried again: one try and up to 10 retries, 200 ms apart. */
export const BLOCKED_TRIES = 10
export const BLOCKED_WAIT_MS = 200

/**
 * Runs `run`, and runs it again when it fails with EPERM, EACCES or EBUSY (on Windows, another process holds the file open): one try
 * and up to `tries` retries, `waitMs` apart. Any other error, and the error of the last try, is thrown.
 */
export const blockedRetry = async <T>(
  run: () => Promise<T>,
  tries: number = BLOCKED_TRIES,
  waitMs: number = BLOCKED_WAIT_MS,
): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < tries) {
        await new Promise(resolve => setTimeout(resolve, waitMs))
        continue
      }
      throw error
    }
  }
}

/**
 * Writes a config, which holds the env and header values of the servers, so that only the user reads it: a new
 * 0600 file in the same folder, then a rename onto `file`. The secrets never go into an old file that others can
 * read, and `file` never holds a part of a config. Without `replace`, the link fails with EEXIST when `file` exists.
 * A file system without hard links (vfat, exFAT, some SMB and FUSE mounts) gets an exclusive copy, which also fails
 * with EEXIST. With `retryBlocked`, the rename onto an existing file is tried again for 2 s when another process blocks it; the
 * write of the temp file and the removal of it are never repeated. `mode`: the mode of the file that `file` replaces,
 * for a command that must keep it.
 */
export const writeConfig = async (
  file: string,
  text: string | Uint8Array,
  replace: boolean,
  retryBlocked = false,
  mode?: number,
): Promise<void> => {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.promises.writeFile(temp, text, { mode: 0o600, flag: 'wx' })
    if (mode !== undefined) await fs.promises.chmod(temp, mode)
    if (replace) {
      const rename = () => fs.promises.rename(temp, file)
      await (retryBlocked ? blockedRetry(rename) : rename())
    } else await fs.promises.link(temp, file).catch(() => fs.promises.copyFile(temp, file, fs.constants.COPYFILE_EXCL))
  } finally {
    await fs.promises.rm(temp, { force: true })
  }
}
