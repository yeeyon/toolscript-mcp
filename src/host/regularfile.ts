// One regular file as untrusted text, shared by the hint proposals and the OAuth handover files.

import fs from 'node:fs'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

export type Read = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }

/**
 * One file as text, or a fixed reason that holds nothing of the file. A regular file only: a link is refused (`O_NOFOLLOW`, and on
 * Windows an `lstat` first), and the type and the size are checked on the open file. At most `max + 1` bytes are read.
 */
export const readRegular = (file: string, max: number): Read => {
  let fd: number | undefined
  try {
    if (fs.constants.O_NOFOLLOW === undefined && !fs.lstatSync(file).isFile())
      return { ok: false, reason: 'it is not a regular file' }
    fd = fs.openSync(file, OPEN_FLAGS)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return { ok: false, reason: 'it is not a regular file' }
    if (stat.size > max) return { ok: false, reason: `it is over ${max} bytes` }
    const buffer = Buffer.allocUnsafe(max + 1)
    let length = 0
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (n === 0) break
      length += n
    }
    if (length > max) return { ok: false, reason: `it is over ${max} bytes` }
    return { ok: true, text: utf8.decode(buffer.subarray(0, length)) }
  } catch (error) {
    // O_NOFOLLOW makes the open of a link fail with ELOOP.
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return { ok: false, reason: 'it is not a regular file' }
    return { ok: false, reason: error instanceof TypeError ? 'it is not valid UTF-8' : 'it cannot be read' }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
