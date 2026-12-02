// The proposals of usage hints on disk. `add_hint` (proposeHint) writes only `hints/pending/<name>--<id>.md`: a 0600 file made with an
// exclusive link, in a 0700 folder. It never creates, changes or removes anything directly in `hints/`. The CLI (`hints.ts`) reads
// the same folder through `readRegular`, as untrusted files: regular files only (no link), a size cap, valid UTF-8.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ServerState } from '../core/catalog.ts'
import { hintsFolder, pendingHintsFolder } from '../core/paths.ts'
import { newHintFlags } from '../core/hints.ts'
import {
  ALREADY_APPROVED,
  HINT_FILE_BYTES,
  PENDING_BYTES,
  PENDING_FULL,
  PENDING_MAX,
  PENDING_NAME,
  PROPOSE_ARGUMENTS,
  SAVE_FAILED,
  UNKNOWN_ARGUMENT,
  alreadyPending,
  checkProposal,
  HINT_FILES_MAX,
  holdsBullet,
  holdsHint,
  pendingText,
  proposed,
  reachingFiles,
} from '../core/proposal.ts'
import type { SkillHintFile } from '../core/skills.ts'
import { parseInput } from '../core/tools.ts'
import { writeConfig } from './configfile.ts'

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

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export type Listed =
  | { readonly kind: 'missing' }
  | { readonly kind: 'bad' }
  | { readonly kind: 'ok'; readonly names: string[] }

/** The `*.md` names directly in a folder, in name order. A folder that is missing, a link or not a folder, or that cannot be listed, has none. */
export const listMarkdown = (dir: string): Listed => {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return { kind: 'bad' }
    return {
      kind: 'ok',
      names: fs
        .readdirSync(dir)
        .filter(n => n.endsWith('.md'))
        .sort(compare),
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'bad' }
  }
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newId = (): string => Array.from(randomBytes(12), b => ID_CHARS[b % ID_CHARS.length]).join('')

export type ProposeContext = {
  readonly home: string
  /** The server keys of the config. */
  readonly keys: ReadonlySet<string>
  /** The states of the servers now: read as they are, no server is started, woken or waited for. */
  readonly states: readonly ServerState[]
}

type Answer = { readonly text: string; readonly isError: boolean }

// The count of the pending files and the create of a new one are one step: calls of this process run one after another, so
// concurrent calls cannot all pass the cap. add_hint takes no file lock (bar item 16), so two processes on one HOME can each
// pass the check once; the cap is then exceeded by at most one file for each other process.
let queue: Promise<unknown> = Promise.resolve()

/** The answer of `add_hint`: its text, and whether it is an error. Never a path, the home folder, a config value, `text` or `why`. */
export const proposeHint = (args: object, ctx: ProposeContext): Promise<Answer> => {
  const next = queue.then(() => proposeNow(args, ctx))
  queue = next.catch(() => undefined)
  return next
}

const proposeNow = async (
  args: object,
  ctx: ProposeContext,
): Promise<{ readonly text: string; readonly isError: boolean }> => {
  const unknown = Object.keys(args).some(k => !PROPOSE_ARGUMENTS.includes(k))
  if (unknown) return { text: UNKNOWN_ARGUMENT, isError: true }
  const checked = checkProposal(parseInput('add_hint', args), ctx.keys)
  if (!checked.ok) return { text: checked.reason, isError: true }
  const { fields, fileName } = checked
  const pending = pendingHintsFolder(ctx.home)
  const listed = listMarkdown(pending)
  if (listed.kind === 'bad') return { text: SAVE_FAILED, isError: true }
  // The same hint, already waiting or already approved, is answered before the cap: a full folder still says "already".
  if (listed.kind === 'ok') {
    for (const name of listed.names) {
      const read = readRegular(path.join(pending, name), PENDING_BYTES)
      if (read.ok && holdsHint(fields, read.text) && PENDING_NAME.test(name))
        return { text: alreadyPending(name), isError: true }
    }
  }
  // Already approved: the person's hint files that reach the whole server hold the bullet.
  const hints = listMarkdown(hintsFolder(ctx.home))
  const files: SkillHintFile[] = []
  if (hints.kind === 'ok') {
    for (const file of hints.names.slice(0, HINT_FILES_MAX)) {
      const read = readRegular(path.join(hintsFolder(ctx.home), file), HINT_FILE_BYTES)
      if (read.ok) files.push({ scope: 'user', file, text: read.text })
    }
  }
  for (const name of reachingFiles(fields.server, files))
    if (holdsBullet(fields, files.find(f => f.file === name)!.text)) return { text: ALREADY_APPROVED, isError: true }
  if (listed.kind === 'ok' && listed.names.length >= PENDING_MAX) return { text: PENDING_FULL, isError: true }
  // A server that is connecting or asleep is not "not connected": it connects on its first call. A failed one, or none, is.
  const status = ctx.states.find(s => s.key === fields.server)?.status
  const connected = status !== undefined && status !== 'failed'
  const mcpTools = ctx.states.flatMap(s =>
    s.status === 'connected' || s.status === 'asleep' ? s.tools.map(t => `mcp__${s.key}__${t.name}`) : [],
  )
  const text = pendingText(fields, newHintFlags(undefined, fields.text, [fields.server], connected, mcpTools))
  try {
    fs.mkdirSync(pending, { recursive: true, mode: 0o700 })
    // A file with that id is there: one new id, then a refusal.
    for (let attempt = 0; attempt < 2; attempt++) {
      const file = `${fileName.replace(/\.md$/, '')}--${newId()}.md`
      try {
        await writeConfig(path.join(pending, file), text, false)
        return { text: proposed(file), isError: false }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  } catch {
    // The reason holds no path: the text of an error of the file system names one.
  }
  return { text: SAVE_FAILED, isError: true }
}
