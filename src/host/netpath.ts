// Windows only: does a path lead to another computer? A look at `\\host\share` connects to that host, and Windows can send
// the login of the person with it. A repository can hold such a path, as text in a client file or as a link.

import fs from 'node:fs'
import path from 'node:path'

/** The path without the prefix of a long local path: `\\?\C:\x` is `C:\x`, as in guard.ts. */
export const withoutLongPrefix = (file: string): string => file.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, '')

const MAX_LINKS = 40

/** `\\host\share`, or a name of the object manager such as `\??\Global\UNC\host\share`, as Node gives it for a link. */
const LEAVES = /^[\\/](?:[\\/]|\?\?[\\/])/

/** `\\?\UNC\host` and `\??\Global\UNC\host`: the long and the object manager forms of `\\host`. */
const UNC_PREFIX = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/](?:Global[\\/])?UNC[\\/]/i

const plain = (file: string): string => withoutLongPrefix(file).replace(UNC_PREFIX, '\\\\')

/** The computer that a network path names, in lower case, or undefined when it cannot be told. */
const hostOf = (file: string): string | undefined => /^[\\/]{2}([^\\/?.][^\\/]*)/.exec(file)?.[1]?.toLowerCase()

/**
 * The first network path that `file` leads to, else undefined: itself, or the end of a link on its way. It reads each link
 * and never opens its target. A path that it cannot judge counts as one, the empty text. The computer `allowed` is not
 * another one, so the walk goes on there.
 */
const networkPath = (file: string, allowed?: string): string | undefined => {
  const away = (at: string) => LEAVES.test(at) && (allowed === undefined || hostOf(at) !== allowed)
  let rest = plain(file)
  for (let links = 0; links < MAX_LINKS; links++) {
    if (away(rest)) return rest
    rest = path.resolve(rest)
    const { root } = path.parse(rest)
    const names = rest.slice(root.length).split(path.sep)
    let next: string | undefined
    for (let i = 0; i < names.length && next === undefined; i++) {
      const at = path.join(root, ...names.slice(0, i + 1))
      try {
        if (!fs.lstatSync(at).isSymbolicLink()) continue
        const target = plain(fs.readlinkSync(at))
        if (away(target)) return target
        next = path.resolve(path.dirname(at), target, ...names.slice(i + 1))
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : ''
      }
    }
    if (next === undefined) return undefined
    rest = next
  }
  return ''
}

export const reachesNetwork = (file: string): boolean => networkPath(file) !== undefined

/**
 * True when a file of a repository may be opened for a session in the folder `start`: it stays on this computer, or on the
 * one computer that the start folder is on, which the person chose by working there.
 */
export const mayOpen = (start: string, file: string): boolean => {
  const chosen = networkPath(start)
  return networkPath(file, chosen === undefined ? undefined : hostOf(chosen)) === undefined
}
