// Windows only: does a path lead to another computer? A look at `\\host\share` connects to that host, and Windows can send
// the login of the person with it. A repository can hold such a path, as text in a client file or as a link.

import fs from 'node:fs'
import path from 'node:path'

/** The path without the prefix of a long local path: `\\?\C:\x` is `C:\x`, as in guard.ts. */
export const withoutLongPrefix = (file: string): string => file.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, '')

const MAX_LINKS = 40

/**
 * True when `file` is a network path, or when a link on its way ends in one. It reads each link and never opens its
 * target. A path that it cannot judge counts as one.
 */
export const reachesNetwork = (file: string): boolean => {
  let rest = withoutLongPrefix(file)
  for (let links = 0; links < MAX_LINKS; links++) {
    if (/^[\\/]{2}/.test(rest)) return true
    rest = path.resolve(rest)
    const { root } = path.parse(rest)
    const names = rest.slice(root.length).split(path.sep)
    let next: string | undefined
    for (let i = 0; i < names.length && next === undefined; i++) {
      const at = path.join(root, ...names.slice(0, i + 1))
      try {
        if (!fs.lstatSync(at).isSymbolicLink()) continue
        next = path.resolve(path.dirname(at), withoutLongPrefix(fs.readlinkSync(at)), ...names.slice(i + 1))
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ENOENT'
      }
    }
    if (next === undefined) return false
    rest = next
  }
  return true
}
