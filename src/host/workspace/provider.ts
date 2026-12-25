// The in-process MCP server of the Workspace (issue #144). `connectAll` links to it with an SDK InMemoryTransport, so
// `search_tools`, the policy, cancellation, the call time limit and the run log treat it as any server. Each tool is
// one entry of WORKSPACE_TOOLS (src/core/workspace.ts) and one handler here. Every file and name that a tool shows
// comes through the confined file system (confined.ts), and no path in the arguments is trusted before it passed
// `pathParts` and the exclusions.

import { Server, onCallTool, onListTools } from '../sdk/server.ts'
import { InMemoryTransport } from '../sdk/transport.ts'
import type { Transport } from '../sdk/transport.ts'
import { createHash } from 'node:crypto'
import {
  LIMITS,
  WORKSPACE_TOOLS,
  WORKSPACE_TOOL_NAMES,
  WORKSPACE_KEY,
  WORKSPACE_VERSION,
  WorkspaceError,
  applyRanges,
  fold,
  includeReach,
  includeUnreachable,
  includeTest,
  lineEndWarnings,
  parseDiffInput,
  parseEditInput,
  parseListInput,
  parsePathInput,
  lowered,
  queueWaitMs,
  parseSearchInput,
  parseReadTaskInput,
  parseTaskInput,
  parseWriteInput,
  folderParts,
  pathParts,
  planEdits,
  showPath,
  unifiedDiff,
  type Change,
  type DiffInput,
  type EditInput,
  type Excluder,
  type ListInput,
  type PathInput,
  type Range,
  type SearchInput,
  type WorkspaceToolName,
  type WriteInput,
  viewText,
} from '../../core/workspace.ts'
import { imageTypeOf } from '../../core/protocol.ts'
import { decide, parseIgnore, type IgnoreRules } from '../../core/ignore.ts'
import { createRegexScanner, type RegexResult } from '../regexscan.ts'
import { readCapped, type Confined, type Dir, type Kind, type Opened } from './confined.ts'
import type { TaskRunner } from './task.ts'
import { createLocker, lockKey, type Hold, type LockerOptions } from './write.ts'

export type ProviderOptions = {
  readonly confined: Confined
  /** The tasks of the root entry of the session. `run_task` is listed only when one of them is valid. */
  readonly tasks?: TaskRunner
  /** The real path of the session root: the name of the lock of a file is the hash of its real path. */
  readonly root: string
  /** HOME: the lock files of the changes are under it. */
  readonly home: string
  /** The `write` grant of the root entry. Without it `edit` and `write` are not listed and their handlers refuse. */
  readonly write: boolean
  readonly excluded: Excluder
  /** The folder names that `list` and `search` do not enter. */
  readonly skip: readonly string[]
  /** `false`: `list` and `search` never read a `.gitignore` or `.git/info/exclude`. Absent: they do. */
  readonly gitignore?: boolean
  /** Tests only: `false` opens each folder, as the walk did before the prune. */
  readonly prune?: boolean
  /** Tests only: `false` makes `search` take no kind from the listing, so it looks at each entry with `lstat`. */
  readonly listedKinds?: boolean
  readonly windows: boolean
  /** The tools that the virtual server of the process has (issue #203): no text names another. Absent: all of them. */
  readonly shows?: (tool: WorkspaceToolName) => boolean
  /** The stderr log. Never holds a path, a name or file content. */
  readonly log: (line: string) => void
  /** Tests only: smaller limits, so a test needs fewer files. */
  readonly limits?: {
    readonly searchFiles?: number
    readonly listEntries?: number
    readonly searchMs?: number
    readonly walkSlots?: number
    readonly searchInFlight?: number
    /** Regex search: ms for the scan of one file, and ms with no regex search before the worker ends. */
    readonly regexFileMs?: number
    readonly regexIdleMs?: number
    /** The call limit in ms (`sandbox.callTimeoutSeconds`): a call waits for a walk slot for less than this. Default 60 s. */
    readonly callMs?: number
  }
  /** Tests only: shorter lock times. */
  readonly locks?: LockerOptions
}

export type Provider = {
  /** A new in-memory link: the client side of a new server over the shared confined file system. */
  readonly serve: () => Promise<Transport>
  /** The calls that run now. A test waits for 0 after a cancel. */
  readonly inFlight: () => number
  /** Ends the task that runs, with its tree, and refuses each later task. The shutdown of the host calls it first. */
  readonly stopTasks: () => Promise<void>
  /** Ends one background task by its run, with its process tree. No tool does this: the host calls it. */
  readonly endTask: (run: string) => void
  readonly close: () => Promise<void>
}

type Entry = { readonly parts: readonly string[]; readonly kind: Kind; readonly size: number }

/** True for a path that the `.gitignore` files or `.git/info/exclude` hide from the walk. */
type Hides = (parts: readonly string[], isFolder: boolean) => boolean

/** The `.gitignore` files of one call: how many may still be read, and how many levels of folders `hidesFor` read already. */
type Nest = { left: number; readonly covered: number }

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const cancelled = (signal: AbortSignal): void => {
  if (signal.aborted) throw new WorkspaceError('cancelled', 'the call was cancelled')
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf])

const sha = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

const excludedError = (): WorkspaceError => new WorkspaceError('excluded', 'the path is excluded from Workspace')

// Only the caller's validated spelling goes in the error, including a trailing slash if supplied.
const walkStartError = (err: unknown, start: readonly string[], requested: string): unknown =>
  start.length > 0 && err instanceof WorkspaceError && err.code === 'not-found'
    ? new WorkspaceError(
        'not-found',
        `nothing is at path ${JSON.stringify(requested)}. Call list with no path to see the folders at the workspace root.`,
      )
    : err

/** A file whose bytes were read: the bytes, their text without the byte order mark, and the hash of the bytes. */
type Loaded = { readonly bytes: Buffer; readonly text: string; readonly bom: boolean; readonly hash: string }

/** A result of a tool that holds an image: the value in a text block, then the image block. */
class WithImage {
  readonly value: unknown
  readonly mimeType: string
  readonly data: string
  constructor(value: unknown, mimeType: string, data: string) {
    this.value = value
    this.mimeType = mimeType
    this.data = data
  }
}

/** The text of a file, or why it is no text. A byte order mark is dropped from the text. */
const decoded = (bytes: Uint8Array): { text: string; bom: boolean } | 'binary' | 'encoding' => {
  if (bytes.includes(0)) return 'binary'
  try {
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bom }
  } catch {
    return 'encoding'
  }
}

export const createProvider = (options: ProviderOptions): Provider => {
  const { excluded, windows, log } = options
  /**
   * A refusal of the kind of an entry (`not-file`, `not-folder`, `hard-link`) that names an excluded entry through an alias
   * answers `excluded`, as the plain spelling does: no code of the kind tells that the entry is there.
   */
  const unalias = <T>(opened: Promise<T>): Promise<T> =>
    opened.catch((err: unknown) => {
      if (err instanceof WorkspaceError && err.spelled?.some(p => excluded(p)) === true) throw excludedError()
      throw err
    })
  const confined: Confined = {
    ...options.confined,
    dir: parts => unalias(options.confined.dir(parts)),
    file: parts => unalias(options.confined.file(parts)),
    update: parts => unalias(options.confined.update(parts)),
    create: (parts, bytes, guard) => unalias(options.confined.create(parts, bytes, guard)),
  }
  const limits = {
    searchFiles: LIMITS.searchFiles,
    listEntries: LIMITS.listEntries,
    searchMs: LIMITS.searchMs,
    walkSlots: LIMITS.walkSlots,
    searchInFlight: LIMITS.searchInFlight,
    regexFileMs: LIMITS.regexFileMs,
    regexIdleMs: LIMITS.regexIdleMs,
    callMs: 60_000,
    ...options.limits,
  }
  const skip = new Set(options.skip.map(fold))
  // The one worker thread of the regex searches of this provider: it starts at the first one.
  const scanner = createRegexScanner({ fileMs: limits.regexFileMs, idleMs: limits.regexIdleMs, log })
  const servers = new Set<Server>()
  let running = 0

  /** The parts of a path text, after the checks that need no file system call. */
  const target = (text: string, folderPath = false): string[] => {
    const parts = (folderPath ? folderParts : pathParts)(text, windows)
    if (excluded(parts)) throw new WorkspaceError('excluded', 'the path is excluded from Workspace')
    return parts
  }

  /** The proven folder at `parts`. Its real spelling can name an excluded folder that the text did not, as a short name does. */
  const folder = async (parts: readonly string[]): Promise<Dir> => {
    const dir = await confined.dir(parts)
    if (excluded(dir.parts)) {
      await dir.close()
      throw new WorkspaceError('excluded', 'the path is excluded from Workspace')
    }
    return dir
  }

  /**
   * At most `limits.walkSlots` walks of `list` and `search` run at one time (`LIMITS.walkSlots`). Parallel walks share the file threads and
   * the CPU, and each would run to `searchMs` (issue #160). The others wait in order, and the budget of a walk starts
   * when it runs. A call that is cancelled while it waits fails at once and takes no slot. A slot passes on when a walk
   * ends for any reason. A call that still waits after `queueWaitMs` leaves the queue at that moment, by a timer, takes no
   * slot later and answers with `unstarted()` (the call limit of the caller would end it soon after).
   */
  const turns: (() => void)[] = []
  let walking = 0
  const slotted = async <T>(signal: AbortSignal, task: () => Promise<T>, unstarted: () => T): Promise<T> => {
    cancelled(signal)
    if (walking < limits.walkSlots) walking++
    else {
      const waitMs = queueWaitMs(limits.callMs, limits.searchMs)
      const got =
        waitMs <= 0
          ? false
          : await new Promise<boolean>((go, stop) => {
              const turn = () => (clearTimeout(timer), signal.removeEventListener('abort', quit), go(true))
              const quit = () => {
                clearTimeout(timer)
                turns.splice(turns.indexOf(turn), 1)
                stop(new WorkspaceError('cancelled', 'the call was cancelled'))
              }
              const timer = setTimeout(() => {
                signal.removeEventListener('abort', quit)
                turns.splice(turns.indexOf(turn), 1)
                go(false)
              }, waitMs)
              turns.push(turn)
              signal.addEventListener('abort', quit, { once: true })
            })
      if (!got) return unstarted()
    }
    try {
      return await task()
    } finally {
      const next = turns.shift()
      if (next === undefined) walking--
      else next()
    }
  }

  /**
   * The bound of one walk: `left` names (`searchFiles`, less each name read so far) and `searchMs`. A name counts when
   * it is read, whatever it is (a file, a folder, a link, a name that `include` drops), except an excluded name, which
   * only the time bounds. So a tree with no match for the `include`, or one of folders only, ends too.
   */
  const budget = () => {
    const began = performance.now()
    return { left: limits.searchFiles, cut: false, timely: () => performance.now() - began <= limits.searchMs }
  }

  /**
   * What a `search` walk adds to `walk`. `take` takes the answers of the visits that ran, in the order of the walk, and
   * throws the first error; it returns false when the answers stopped the search (the matches are all taken). `settle` waits for every running visit and never throws: it runs before a folder closes, so
   * no visit is left that opens a name through that folder. `ahead`: the entries of one folder whose `lstat` run at the
   * same time. `kinds`: take the kind of an entry from the listing.
   */
  type Pool = {
    readonly take: () => Promise<boolean>
    readonly settle: () => Promise<void>
    readonly ahead: number
    readonly kinds: boolean
  }

  /**
   * What `list` adds to `walk`: the kind of a name comes from the listing, and only a name that `shown` accepts (it is
   * returned, so its kind and size need an `lstat` between two proofs of its folder) gets one. `kinds`: take the kind from
   * the listing.
   */
  type Look = {
    readonly kinds: boolean
    readonly shown: (parts: readonly string[], folder: boolean, here: Hides | undefined) => boolean
  }

  /**
   * Visits each entry below `dir` in sorted order, down to `levels` levels. The names of a folder are read to its end
   * or to the budget before any folder below it is entered. A name from the listing is a candidate: `lstat` and each
   * open prove it. An excluded name is never read into the walk, a link is visited and never entered, and a folder
   * that vanished or became a link while the walk ran is left out. Returns false when a visit or the time stopped the
   * walk. A read that the budget or the time cut sets `within.cut`, and the walk goes on with the names it holds.
   */
  const walk = async (
    dir: Dir,
    levels: number,
    visit: (entry: Entry, dir: Dir, name: string) => Promise<boolean>,
    signal: AbortSignal,
    within: ReturnType<typeof budget>,
    hides?: Hides,
    reach?: (folder: readonly string[]) => boolean,
    pool?: Pool,
    look?: Look,
    nest?: Nest,
  ): Promise<boolean> => {
    const read = await dir.names({
      keep: name => !excluded([...dir.parts, name]),
      room: within.left,
      alive: () => (cancelled(signal), within.timely()),
      ...((pool?.kinds === true || look?.kinds === true) && { kinds: true }),
    })
    within.left -= read.names.length
    if (read.more) within.cut = true
    const names = read.names.sort(byText)
    // `search` and `list` (`pool.kinds`, `look.kinds`), and only the kind of an entry: the listing of the folder names it, with no `lstat` and no
    // proof of the folder around one. The kind decides what the walk does next and nothing else: a file is opened and a
    // folder is entered (`openDir`), and each open proves its own name, so a kind that is wrong (the entry changed, or the
    // listing was made in a folder that a swap had changed) ends in a refusal of that open (`not-file`, `not-folder`, a
    // link) and the name is skipped. No size, no metadata and no name that did not come through a proven handle can come
    // back: a match shows the path and the text of an opened and proven file. `list` and `stat` show the kind and the size
    // of an entry, so each entry that they return keeps the proof of the folder right before and right after its `lstat`
    // (`look.shown`: `list` steers by the listed kind for a name that it drops, and returns none of those). A name whose
    // kind the listing does not give has its `lstat` with both proofs, shown or not. `search` runs up to `ahead` of them
    // at the same time, each with its own bracket, and the answers are taken in the order of the listing. `list` runs one at a
    // time: the sweep of the swap tests of `list` (tests/workspace-fs.test.ts) numbers the lookups of a call in order.
    const listed = read.kinds
    // A `.gitignore` in this folder, seen in its listing, hides names below it. The rules of a folder that has none cost no call.
    const here = await nested(dir, read.names, listed, hides, nest)
    const wants = (name: string, kind: Kind | undefined) =>
      kind === undefined || look?.shown([...dir.parts, name], kind === 'folder', here) === true
    const ahead = pool?.ahead ?? 1
    const looked = new Map<string, Promise<{ entry: Awaited<ReturnType<Dir['lstat']>> } | { error: unknown }>>()
    let started = 0
    try {
      for (const name of names) {
        cancelled(signal)
        if (!within.timely()) return false
        let entry: { kind: Kind; size: number } | undefined
        const kind = listed?.get(name)
        if (kind !== undefined && !wants(name, kind)) entry = { kind, size: 0 }
        else {
          for (; started < names.length && looked.size < ahead; started++) {
            const next = names[started]!
            if (wants(next, listed?.get(next)) && !looked.has(next))
              looked.set(
                next,
                dir.lstat(next).then(
                  seen => ({ entry: seen }),
                  (error: unknown) => ({ error }),
                ),
              )
          }
          const got = await looked.get(name)!
          looked.delete(name)
          if ('error' in got) throw got.error
          entry = got.entry
        }
        const parts = [...dir.parts, name]
        if (entry === undefined) continue
        // An ignored name still counted as a visited one above. An ignored folder is never entered.
        if (here?.(parts, entry.kind === 'folder') === true) continue
        if (!(await visit({ parts, kind: entry.kind, size: entry.size }, dir, name))) return false
        if (entry.kind !== 'folder' || levels <= 1 || read.more || skip.has(fold(name))) continue
        // The visits of the files before this folder are taken first: if they stopped the search, the folder is not opened.
        if (pool !== undefined && !(await pool.take())) return false
        // No glob of `include` reaches below this folder: its entry was visited, its names are not read.
        if (reach?.(parts) === false) continue
        const child = await dir.openDir(name).catch((err: unknown) => {
          if (
            err instanceof WorkspaceError &&
            (err.code === 'link' || err.code === 'not-found' || err.code === 'not-folder')
          )
            return undefined
          throw err
        })
        if (child === undefined) continue
        try {
          const complete = await walk(child, levels - 1, visit, signal, within, here, reach, pool, look, nest)
          // The visits that ran in this folder count, also when the walk ended here.
          if (!complete || (pool !== undefined && !(await pool.take()))) return false
        } finally {
          // A visit that is still running must end before its folder closes: its open goes through that folder.
          try {
            await pool?.settle()
          } finally {
            await child.close()
          }
        }
      }
      return true
    } finally {
      // The `lstat` that a stop left running ends before the caller closes this folder: it goes through that folder.
      await Promise.all(looked.values())
    }
  }

  // Names compare with no regard to case on Windows and macOS, as the exclusions do.
  const folds = windows || confined.method === 'nofollow-any'

  /**
   * The rules of one `.gitignore`, read through a proven open. A file that cannot be used gives no rules. Undefined: no
   * file was opened (it is not there, or it is no file), so it does not count against `LIMITS.ignoreFiles`.
   */
  const ignoreRules = async (
    open: () => Promise<Opened>,
    nest: Nest,
    refused: Excluder = excluded,
  ): Promise<IgnoreRules | undefined> => {
    const opened = await open().catch((err: unknown) => {
      if (err instanceof WorkspaceError && err.code !== 'cancelled' && err.code !== 'root-changed') return undefined
      throw err
    })
    if (opened === undefined) return undefined
    nest.left--
    try {
      if (refused(opened.parts) || opened.size > LIMITS.ignoreBytes) return []
      const bytes = await readCapped(opened.handle, LIMITS.ignoreBytes)
      const text = bytes === undefined ? 'binary' : decoded(bytes)
      return typeof text === 'string' ? [] : parseIgnore(text.text, folds)
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }

  /**
   * The names that the file at `base` levels deep hides, over those of the files above it: git's precedence, a deeper file
   * over a higher one, and inside a file a later line over an earlier one. Its patterns compare with the path below its folder.
   */
  const layered =
    (above: Hides | undefined, base: number, rules: IgnoreRules): Hides =>
    (parts, isFolder) =>
      decide(rules, parts.slice(base), isFolder, folds) ?? above?.(parts, isFolder) ?? false

  /**
   * The hides of `dir` over those of its parent. Only a `.gitignore` that the listing of `dir` names is opened, so a folder
   * with none makes no call. An excluded name is not in the listing, so an excluded file is never read. A file counts
   * against `LIMITS.ignoreFiles` for the call; the rest give no rules.
   */
  const nested = async (
    dir: Dir,
    names: readonly string[],
    kinds: ReadonlyMap<string, Kind> | undefined,
    above: Hides | undefined,
    nest: Nest | undefined,
  ): Promise<Hides | undefined> => {
    if (nest === undefined || nest.left <= 0 || dir.parts.length <= nest.covered) return above
    const name = names.find(n => (folds ? fold(n) : n) === '.gitignore')
    if (name === undefined || (kinds?.get(name) ?? 'file') !== 'file') return above
    const rules = await ignoreRules(() => dir.openFile(name), nest)
    return rules === undefined || rules.length === 0 ? above : layered(above, dir.parts.length, rules)
  }

  /**
   * The rules of `.git/info/exclude` of the root (issue #383). This one internal read passes the exclusion of `.git`: the
   * text only hides names. It takes no place among the `.gitignore` files of the call. A `.git` that is a file (a linked
   * worktree) has no such path, so no `gitdir:` is followed.
   */
  const excludeRules = (): Promise<IgnoreRules | undefined> =>
    ignoreRules(
      () => options.confined.file(['.git', 'info', 'exclude']),
      { left: 1, covered: 0 },
      () => false,
    )

  /**
   * What the `.gitignore` files and `.git/info/exclude` hide from one `list` or `search` that starts at `start`: discovery
   * only. The files of the folders from the root down to `start` are read here (the root's file as one open, as ever);
   * those below `start` are read by the walk. A start that a `.gitignore` ignores, or that is inside an ignored folder,
   * hides nothing and no file below it is read, as `path` can name a folder of `skip`. A start that only
   * `.git/info/exclude` ignores drops that file and keeps the `.gitignore` files. Undefined: the rules are off.
   */
  const hidesFor = async (start: readonly string[]): Promise<{ hides: Hides | undefined; nest: Nest } | undefined> => {
    if (options.gitignore === false) return undefined
    const nest: Nest = { left: LIMITS.ignoreFiles, covered: Math.max(start.length - 1, 0) }
    const exclude = await excludeRules()
    // `files`: the `.gitignore` files alone. `all`: the same files over `.git/info/exclude`, the lowest layer.
    let files: Hides | undefined
    let all: Hides | undefined =
      exclude !== undefined && exclude.length > 0 ? layered(undefined, 0, exclude) : undefined
    for (let k = 0; k <= nest.covered; k++) {
      const at = start.slice(0, k)
      if (!excluded([...at, '.gitignore']) && nest.left > 0) {
        const rules = await ignoreRules(() => confined.file([...at, '.gitignore']), nest)
        if (rules !== undefined && rules.length > 0) {
          files = layered(files, k, rules)
          all = layered(all, k, rules)
        }
      }
      if (k < start.length) {
        const below = start.slice(0, k + 1)
        if (files?.(below, true) === true) return undefined
        if (all?.(below, true) === true) all = files
      }
    }
    return { hides: all, nest }
  }

  const reachOf = (globs: readonly string[]) => (options.prune === false ? undefined : includeReach(globs))

  const list = async (input: ListInput, signal: AbortSignal) => {
    const start = target(input.path, true)
    const inList = includeTest(input.include)
    const entries: { path: string; type: Kind; size?: number }[] = []
    const within = budget()
    let truncated = false
    const dir = await folder(start).catch((err: unknown) => {
      throw walkStartError(err, start, input.path)
    })
    try {
      // No glob can match below the folder: the call answers with no walk, also with the prune off.
      cancelled(signal)
      if (includeUnreachable(input.include, dir.parts))
        return { entries: [], truncated: false, includeUnreachable: true }
      const scope = await hidesFor(dir.parts)
      const complete = await walk(
        dir,
        input.depth,
        async ({ parts, kind, size }) => {
          if (!inList(parts)) return true
          if (entries.length >= limits.listEntries) {
            truncated = true
            return false
          }
          entries.push({ path: showPath(parts), type: kind, ...(kind === 'file' && { size }) })
          return true
        },
        signal,
        within,
        scope?.hides,
        reachOf(input.include),
        undefined,
        {
          kinds: options.listedKinds !== false,
          shown: (parts, folder, here) => inList(parts) && here?.(parts, folder) !== true,
        },
        scope?.nest,
      )
      if (!complete || within.cut) truncated = true
    } finally {
      await dir.close()
    }
    return { entries: entries.sort((a, b) => byText(a.path, b.path)), truncated }
  }

  /** The empty key of the mode of a `search`. */
  const emptyOf = (input: SearchInput) =>
    input.mode === 'files' ? { files: [] } : input.mode === 'count' ? { counts: [] } : { matches: [] }

  const search = async (input: SearchInput, signal: AbortSignal) => {
    const start = target(input.path, true)
    const inList = includeTest(input.include)
    const written = typeof input.query === 'string' ? [input.query] : input.query
    const needles = written.map(q => (input.ignoreCase ? lowered(q) : q))
    // Per term: the matches taken, and whether a match past `maxMatches` was seen. The walk ends when every term has.
    const taken = written.map(() => 0)
    const over = written.map(() => false)
    const began = performance.now()
    const session =
      input.regex === true ? scanner.session(() => limits.searchMs - (performance.now() - began), signal) : undefined
    const matches: { path: string; line: number; column: number; text: string; query?: string; term: number }[] = []
    const within = budget()
    let truncated = false
    let scanned = 0
    let skipped = 0
    type Seen =
      | 'skip'
      | 'none'
      | { readonly parts: readonly string[]; readonly text: string; readonly scan?: RegexResult }
    /** With `regex`, the scan of the text of a file by the worker, in the order of the files in flight. */
    const scannedBy = async (seen: Seen): Promise<Seen> =>
      session === undefined || typeof seen === 'string'
        ? seen
        : {
            ...seen,
            scan: await session.scan({
              patterns: written,
              ignoreCase: input.ignoreCase,
              text: seen.text,
              kind: input.mode ?? 'matches',
              cap: input.maxMatches + 1,
            }),
          }
    /** The text of an opened file for the search, or why it is skipped. The handle is closed here. */
    const seenOf = async (opened: Opened): Promise<Seen> => {
      try {
        if (excluded(opened.parts)) return 'none'
        const bytes =
          opened.size > LIMITS.searchFileBytes
            ? undefined
            : await readCapped(opened.handle, LIMITS.searchFileBytes, { size: opened.size, nul: true })
        const text = bytes === undefined ? 'binary' : decoded(bytes)
        return typeof text === 'string' ? 'skip' : { parts: opened.parts, text: text.text }
      } finally {
        await opened.handle.close().catch(() => {})
      }
    }
    // `files` and `count`: one row for each file, or for each file and query. A needle holds no line end, so a search of the
    // whole text finds what a search of each line finds, and each match is a place of `matches`.
    const files: string[] = []
    const counts: { path: string; count: number; query?: string }[] = []
    const rowsOf = (path: string, text: string, scan?: RegexResult): boolean => {
      const found: { count: number; term: number }[] = []
      if (scan !== undefined) {
        if (input.mode === 'files') {
          if (scan.found) found.push({ count: 1, term: 0 })
        } else scan.counts.forEach((count, term) => count > 0 && found.push({ count, term }))
      }
      const hay = scan !== undefined ? '' : input.ignoreCase ? text.split('\n').map(lowered).join('\n') : text
      for (let t = 0; scan === undefined && t < needles.length; t++) {
        const needle = needles[t]!
        let at = hay.indexOf(needle)
        if (at < 0) continue
        let count = 0
        if (input.mode === 'files') count = 1
        else for (; at >= 0; at = hay.indexOf(needle, at + needle.length)) count++
        found.push({ count, term: t })
        if (input.mode === 'files') break
      }
      if (input.mode === 'files') {
        if (found.length === 0) return true
        if (files.length >= input.maxMatches) return ((truncated = true), false)
        files.push(path)
        return true
      }
      for (const { count, term } of found) {
        if (counts.length >= input.maxMatches) return ((truncated = true), false)
        counts.push(typeof input.query === 'string' ? { path, count } : { path, count, query: written[term]! })
      }
      return true
    }
    const consume = (seen: Seen): boolean => {
      if (seen === 'none') return true
      if (seen === 'skip') {
        skipped++
        return true
      }
      scanned++
      const path = showPath(seen.parts)
      if (input.mode !== undefined) return rowsOf(path, seen.text, seen.scan)
      if (seen.scan !== undefined) {
        const { hits } = seen.scan
        const lines = hits.length > 0 ? seen.text.split('\n') : []
        for (let k = 0; k < hits.length; k += 3) {
          const t = hits[k]!
          if (over[t]) continue
          if (taken[t]! >= input.maxMatches) {
            over[t] = true
            truncated = true
            continue
          }
          taken[t]!++
          const raw = lines[hits[k + 1]! - 1]!
          const shown = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).slice(0, LIMITS.lineChars)
          const at = hits[k + 2]!
          matches.push(
            typeof input.query === 'string'
              ? { path, line: hits[k + 1]!, column: at, text: shown, term: t }
              : { path, line: hits[k + 1]!, column: at, text: shown, query: written[t]!, term: t },
          )
        }
        return !over.every(Boolean)
      }
      const lines = seen.text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i]!.endsWith('\r') ? lines[i]!.slice(0, -1) : lines[i]!
        const line = input.ignoreCase ? lowered(raw) : raw
        for (let t = 0; t < needles.length; t++) {
          const needle = needles[t]!
          if (over[t]) continue
          for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + needle.length)) {
            if (taken[t]! >= input.maxMatches) {
              over[t] = true
              truncated = true
              break
            }
            taken[t]!++
            const shown = raw.slice(0, LIMITS.lineChars)
            matches.push(
              typeof input.query === 'string'
                ? { path, line: i + 1, column: at + 1, text: shown, term: t }
                : { path, line: i + 1, column: at + 1, text: shown, query: written[t]!, term: t },
            )
          }
        }
        if (over.every(Boolean)) return false
      }
      return true
    }
    const result = () => {
      if (input.mode === 'files') return { files: files.sort(byText), truncated, filesScanned: scanned, skipped }
      if (input.mode === 'count') {
        // Stable: the rows of one file keep the order of `query`.
        counts.sort((a, b) => byText(a.path, b.path))
        return { counts, truncated, filesScanned: scanned, skipped }
      }
      matches.sort((a, b) => byText(a.path, b.path) || a.line - b.line || a.column - b.column || a.term - b.term)
      return { matches: matches.map(({ term: _, ...match }) => match), truncated, filesScanned: scanned, skipped }
    }
    let dir: Dir
    try {
      dir = await folder(start)
    } catch (err) {
      if (start.length === 0 || !(err instanceof WorkspaceError) || err.code !== 'not-folder')
        throw walkStartError(err, start, input.path)
      // A path that names a file: the one file is searched, opened as `read` opens it.
      const opened = await confined.file(start).catch((second: unknown) => {
        if (second instanceof WorkspaceError && second.code === 'not-folder') throw err
        throw walkStartError(second, start, input.path)
      })
      const refused = excluded(opened.parts)
      if (refused || !inList(opened.parts)) {
        await opened.handle.close().catch(() => {})
        if (refused) throw excludedError()
        return result()
      }
      consume(await scannedBy(await seenOf(opened)))
      return result()
    }
    try {
      cancelled(signal)
      if (includeUnreachable(input.include, dir.parts))
        return { ...emptyOf(input), truncated: false, filesScanned: 0, skipped: 0, includeUnreachable: true }
      const scope = await hidesFor(dir.parts)
      // The open, the proof and the read of a file run with up to `searchInFlight` others (no match is taken there). The
      // answers are taken in the order of the walk, so the matches, the counts and the cut do not depend on the timing.
      const load = async (parent: Dir, name: string): Promise<Seen> => {
        const opened = await parent.openFile(name).catch((err: unknown) => {
          if (err instanceof WorkspaceError && err.code !== 'cancelled' && err.code !== 'root-changed') return undefined
          throw err
        })
        return opened === undefined ? 'skip' : seenOf(opened).then(scannedBy)
      }
      const pending: Promise<{ seen: Seen } | { error: unknown }>[] = []
      let stopped = false
      const drain = async (keep: number): Promise<void> => {
        while (pending.length > keep) {
          const done = await pending.shift()!
          if (stopped) continue
          if ('error' in done) {
            // The first error ends the call, and the visits behind it end first: none is left to open a name later.
            stopped = true
            await Promise.all(pending.splice(0))
            throw done.error
          }
          if (!consume(done.seen)) stopped = true
        }
      }
      try {
        const complete = await walk(
          dir,
          Infinity,
          async ({ parts, kind }, parent, name) => {
            if (stopped) return false
            if (kind !== 'file' || !inList(parts)) return true
            // A load never rejects here: its error is taken in the order of the walk, as the sequential walk met it.
            pending.push(
              load(parent, name).then(
                seen => ({ seen }),
                (error: unknown) => ({ error }),
              ),
            )
            await drain(limits.searchInFlight - 1)
            return !stopped
          },
          signal,
          within,
          scope?.hides,
          reachOf(input.include),
          {
            take: async () => (await drain(0), !stopped),
            settle: async () => void (await Promise.all(pending)),
            ahead: limits.searchInFlight,
            kinds: options.listedKinds !== false,
          },
          undefined,
          scope?.nest,
        )
        await drain(0)
        if (!complete || within.cut) truncated = true
      } finally {
        // Visits that a cancel or an error left running end before the folder closes: each closes its own file.
        await Promise.all(pending.splice(0))
      }
    } finally {
      await dir.close()
    }
    return result()
  }

  /**
   * The bytes of a file through `read`, up to `LIMITS.readBytes`. The size can be old, so `read` returns at most
   * `max + 1` bytes of the file, or undefined when the file holds more than `max`.
   */
  const loadBytes = async (size: number, read: (max: number) => Promise<Buffer | undefined>): Promise<Buffer> => {
    const tooLarge = () => new WorkspaceError('too-large', `the file is larger than ${LIMITS.readBytes} bytes`)
    if (size > LIMITS.readBytes) throw tooLarge()
    const bytes = await read(LIMITS.readBytes)
    if (bytes === undefined) throw tooLarge()
    return bytes
  }

  /** The bytes of a file as text: the limits and the refusals of `read`. */
  const loadText = async (size: number, read: (max: number) => Promise<Buffer | undefined>): Promise<Loaded> => {
    const bytes = await loadBytes(size, read)
    const text = decoded(bytes)
    if (text === 'binary') {
      const hint =
        options.shows?.('read_image') === false || imageTypeOf(bytes) === undefined
          ? ''
          : `. For an image, call mcp__${WORKSPACE_KEY}__read_image`
      throw new WorkspaceError('binary', `the file has a NUL byte, so it is not text${hint}`)
    }
    if (text === 'encoding') throw new WorkspaceError('encoding', 'the file is not valid UTF-8')
    return { bytes, text: text.text, bom: text.bom, hash: sha(bytes) }
  }

  /** Runs `use` with the file that `path` names, opened and proven. */
  const proven = async <T>(path: string, use: (opened: Opened) => Promise<T>): Promise<T> => {
    const parts = target(path)
    if (parts.length === 0) throw new WorkspaceError('not-file', 'the path is the root, which is a folder')
    const opened = await confined.file(parts)
    try {
      if (excluded(opened.parts)) throw excludedError()
      return await use(opened)
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }

  const read = (input: PathInput) =>
    proven(input.path, async opened => {
      const loaded = await loadText(opened.size, max => readCapped(opened.handle, max))
      return {
        path: showPath(opened.parts),
        content: loaded.text,
        hash: loaded.hash,
        encoding: loaded.bom ? ('utf-8-bom' as const) : ('utf-8' as const),
        size: loaded.bytes.length,
      }
    })

  const readImage = (input: PathInput) =>
    proven(input.path, async opened => {
      const bytes = await loadBytes(opened.size, max => readCapped(opened.handle, max))
      const mimeType = imageTypeOf(bytes)
      if (mimeType === undefined)
        throw new WorkspaceError('not-image', 'the first bytes are not those of a PNG, JPEG, GIF or WebP image')
      const value = { path: showPath(opened.parts), mimeType, bytes: bytes.length, hash: sha(bytes) }
      return new WithImage(value, mimeType, bytes.toString('base64'))
    })

  // -------------------------------------------------------------------------------------------------------------
  // Pull request B: diff, edit and write

  const locker = createLocker(options.home, options.locks)
  /** The name of the lock of a file: the path is folded on every system, so two spellings share a lock. */
  const keyOf = (parts: readonly string[]): string => lockKey(options.root, parts)

  const stale = (): WorkspaceError =>
    new WorkspaceError('stale', 'the file has changed since expectedHash. Read it again, then redo the change')

  /** The path of a file: the root is a folder. */
  const fileTarget = (text: string): string[] => {
    const parts = target(text)
    if (parts.length === 0) throw new WorkspaceError('not-file', 'the path is the root, which is a folder')
    return parts
  }

  const writable = (): void => {
    if (!options.write)
      throw new WorkspaceError(
        'read-only',
        'the root of this session has no "write": true, so Workspace changes nothing',
      )
  }

  /**
   * The change of `ranges` in `old` (undefined for a new file): the new bytes, the diff and the hashes. It keeps the
   * byte order mark of the old file and changes no byte outside the ranges. `applied` is the caller's word.
   */
  const changeOf = (
    parts: readonly string[],
    old: Loaded | undefined,
    ranges: readonly Range[],
    applied: boolean,
  ): { change: Change; bytes: Buffer } => {
    const next = applyRanges(old?.text ?? '', ranges)
    const bytes = Buffer.concat([old?.bom === true ? BOM : Buffer.alloc(0), Buffer.from(next, 'utf8')])
    if (bytes.length > LIMITS.readBytes)
      throw new WorkspaceError('too-large', `the new file would be larger than ${LIMITS.readBytes} bytes`)
    const { diff, diffTruncated, added, removed } = unifiedDiff(showPath(parts), old?.text, ranges)
    return {
      bytes,
      change: {
        path: showPath(parts),
        applied,
        created: old === undefined,
        changed: old === undefined || !bytes.equals(old.bytes),
        oldHash: old?.hash ?? null,
        newHash: sha(bytes),
        diff,
        diffTruncated,
        added,
        removed,
        warnings: old === undefined ? [] : lineEndWarnings(old.text, next),
      },
    }
  }

  const whole = (text: string, content: string): Range[] => [{ start: 0, end: text.length, text: content, edit: 0 }]

  /**
   * Runs `fn` with the lock of the file. The lock is taken before the file is opened, under the spelling of the text
   * of the path. `fn` takes the lock of the real spelling too, when the proof found another one. The lock goes after
   * a failed or cancelled call as after a good one.
   */
  const locked = async <T>(
    parts: readonly string[],
    signal: AbortSignal,
    fn: (hold: Hold) => Promise<T>,
  ): Promise<T> => {
    const hold = await locker.hold(keyOf(parts), signal)
    try {
      cancelled(signal)
      return await fn(hold)
    } finally {
      await hold.release()
    }
  }

  /** A change to a file that exists: lock, open and prove, hash check, write. Stops at the first step that fails. */
  const replace = (
    parts: readonly string[],
    expectedHash: string,
    signal: AbortSignal,
    plan: (text: string) => Range[],
  ): Promise<Change> =>
    locked(parts, signal, async hold => {
      const file = await confined.update(parts)
      try {
        if (excluded(file.parts)) throw excludedError()
        await hold.also(keyOf(file.parts))
        const old = await loadText(file.size, max => file.read(max))
        if (old.hash !== expectedHash) throw stale()
        const { change, bytes } = changeOf(file.parts, old, plan(old.text), true)
        if (!change.changed) return { ...change, applied: false }
        // The last point where a cancel changes nothing: after it the write starts.
        cancelled(signal)
        await file.replace(bytes)
        return change
      } finally {
        await file.close()
      }
    })

  const edit = (input: EditInput, signal: AbortSignal): Promise<Change> => {
    writable()
    return replace(fileTarget(input.path), input.expectedHash, signal, text => planEdits(text, input.edits))
  }

  const write = async (input: WriteInput, signal: AbortSignal): Promise<Change> => {
    writable()
    const parts = fileTarget(input.path)
    if (input.expectedHash !== undefined)
      return replace(parts, input.expectedHash, signal, text => whole(text, input.content))
    return locked(parts, signal, async () => {
      const { change, bytes } = changeOf(parts, undefined, whole('', input.content), true)
      cancelled(signal)
      const made = await confined
        .create(parts, bytes, real => {
          if (excluded(real)) throw excludedError()
        })
        .catch(async (err: unknown) => {
          // A file is there: when its real spelling (a short name) is excluded, that is the answer, as in `vacant`.
          if (err instanceof WorkspaceError && err.code === 'exists') {
            const there = await confined.file(parts).catch((e: unknown) => {
              if (e instanceof WorkspaceError && e.code === 'excluded') throw e
              return undefined
            })
            if (there !== undefined) {
              await there.handle.close().catch(() => {})
              if (excluded(there.parts)) throw excludedError()
            }
          }
          throw err
        })
      return { ...change, path: showPath(made) }
    })
  }

  /** Nothing is at `parts`, and no folder on the way is a link: a new file can go there. Changes nothing. */
  const vacant = async (parts: readonly string[]): Promise<void> => {
    for (let k = 0; k < parts.length; k++) {
      const dir = await folder(parts.slice(0, k)).catch((err: unknown) => {
        if (err instanceof WorkspaceError && err.code === 'not-found') return undefined
        throw err
      })
      // A folder is missing, so the file is.
      if (dir === undefined) return
      await dir.close()
    }
    const present = await confined.file(parts).then(
      async opened => {
        await opened.handle.close().catch(() => {})
        // The real spelling can name an excluded file that the text did not, as a short name does.
        if (excluded(opened.parts)) throw excludedError()
        return true
      },
      (err: unknown) => {
        if (!(err instanceof WorkspaceError)) throw err
        if (err.code === 'not-found') return false
        // A link, a folder or a file with other names is something: a new file cannot take its place.
        if (err.code === 'link' || err.code === 'not-file' || err.code === 'hard-link') return true
        throw err
      },
    )
    if (present)
      throw new WorkspaceError(
        'exists',
        'something is already at this path. To replace a file, read it and pass its hash as expectedHash',
      )
  }

  const diff = async (input: DiffInput): Promise<Change> => {
    const parts = fileTarget(input.path)
    if (input.edits === undefined && input.expectedHash === undefined) {
      await vacant(parts)
      return changeOf(parts, undefined, whole('', input.content ?? ''), false).change
    }
    const opened = await confined.file(parts)
    try {
      if (excluded(opened.parts)) throw excludedError()
      const old = await loadText(opened.size, max => readCapped(opened.handle, max))
      if (input.expectedHash !== undefined && input.expectedHash !== old.hash) throw stale()
      const ranges = input.edits !== undefined ? planEdits(old.text, input.edits) : whole(old.text, input.content ?? '')
      return changeOf(opened.parts, old, ranges, false).change
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }

  const stat = async (input: PathInput) => {
    const parts = target(input.path)
    const last = parts.at(-1)
    if (last === undefined) return { path: '.', type: 'folder' as const }
    const missing = { path: showPath(parts), type: 'missing' as const }
    // A path below a file has nothing at it, as a path below a folder that is not there.
    const parent = await folder(parts.slice(0, -1)).catch((err: unknown) => {
      if (err instanceof WorkspaceError && (err.code === 'not-found' || err.code === 'not-folder')) return undefined
      throw err
    })
    if (parent === undefined) return missing
    try {
      // Where the volume can spell a name in another case or by a short name, ask for the real spelling, so an alias cannot pass.
      const entry = await parent.lstat(last, true)
      if (entry === undefined) return missing
      const real = [...parent.parts, entry.real]
      // A file with a second name in the folder: the alias is excluded when any of its names is.
      if (excluded(real) || (entry.alike ?? []).some(n => excluded([...parent.parts, n])))
        throw new WorkspaceError('excluded', 'the path is excluded from Workspace')
      if (entry.kind === 'link')
        throw new WorkspaceError('link', 'the path is a link: Workspace never follows a symlink or a junction')
      return { path: showPath(real), type: entry.kind, ...(entry.kind === 'file' && { size: entry.size }) }
    } finally {
      await parent.close()
    }
  }

  const runner = options.tasks !== undefined && options.tasks.names.length > 0 ? options.tasks : undefined
  const foreground = runner?.foreground.length ? runner : undefined
  const background = runner?.background.length ? runner : undefined

  const run: Partial<Record<WorkspaceToolName, (args: unknown, signal: AbortSignal) => Promise<unknown>>> = {
    // Bad input and a bad path answer at once and take no slot.
    list: async (args, signal) => {
      const input = parseListInput(args)
      target(input.path, true)
      return slotted(
        signal,
        () => list(input, signal),
        () => ({ entries: [], truncated: true, notStarted: true }),
      )
    },
    search: async (args, signal) => {
      const input = parseSearchInput(args)
      target(input.path, true)
      return slotted(
        signal,
        () => search(input, signal),
        () => ({ ...emptyOf(input), truncated: true, filesScanned: 0, skipped: 0, notStarted: true }),
      )
    },
    read: args => read(parsePathInput(args)),
    read_image: args => readImage(parsePathInput(args)),
    stat: args => stat(parsePathInput(args)),
    diff: args => diff(parseDiffInput(args)),
    edit: (args, signal) => edit(parseEditInput(args), signal),
    write: (args, signal) => write(parseWriteInput(args), signal),
    // Only a root entry with a valid task has the tool: a session whose entry has none runs no task.
    ...(foreground !== undefined && {
      run_task: (args, signal) => foreground.run(parseTaskInput(args).task, signal),
    }),
    ...(background !== undefined && {
      start_task: (args, signal) => background.start(parseTaskInput(args).task, signal),
      read_task: async args => background.read(parseReadTaskInput(args).run),
    }),
  }

  /** The tool as `tools/list` shows it. `run_task` and `start_task` name their tasks, and say what a task is. */
  const described = (name: WorkspaceToolName) => JSON.parse(viewText(JSON.stringify(table(name)), options.shows))
  const table = (name: WorkspaceToolName) => {
    const tool = WORKSPACE_TOOLS[name]
    const { description, inputSchema, class: toolClass } = tool
    // read_image has no output schema (see workspace.ts).
    const output = 'outputSchema' in tool ? { outputSchema: tool.outputSchema } : {}
    const tasks = (name === 'start_task' ? runner?.background : runner?.foreground) ?? []
    if (toolClass === 'exec')
      return {
        name,
        description: `${description} Tasks: ${tasks.join(', ')}.`,
        inputSchema: {
          ...inputSchema,
          properties: { task: { type: 'string', enum: tasks, description: 'The name of the task.' } },
        },
        ...output,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      }
    return {
      name,
      description,
      inputSchema,
      ...output,
      annotations:
        toolClass === 'read'
          ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
          : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }
  }

  const makeServer = (): Server => {
    const server = new Server(
      { name: 'toolscript-workspace', version: WORKSPACE_VERSION },
      { capabilities: { tools: {} } },
    )
    // The tool list is the capability list: a change tool is listed only with the `write` grant.
    onListTools(server, () => ({
      tools: WORKSPACE_TOOL_NAMES.filter(
        name => run[name] !== undefined && (options.write || WORKSPACE_TOOLS[name].class !== 'write'),
      ).map(described),
    }))
    onCallTool(server, async ({ params }, extra) => {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true })
      const handler = Object.hasOwn(run, params.name) ? run[params.name as WorkspaceToolName] : undefined
      if (handler === undefined) return fail('bad-input: unknown tool')
      running++
      try {
        const result = await handler(params.arguments ?? {}, extra.signal)
        if (result instanceof WithImage)
          return {
            content: [
              { type: 'text' as const, text: JSON.stringify(result.value) },
              { type: 'image' as const, data: result.data, mimeType: result.mimeType },
            ],
          }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: result as Record<string, unknown>,
        }
      } catch (err) {
        if (err instanceof WorkspaceError) return fail(viewText(err.message, options.shows))
        // The text of an unexpected error can hold a path, so it never reaches the model or the log.
        log(
          `workspace: ${params.name} failed with an unexpected error (${(err as NodeJS.ErrnoException)?.code ?? 'no code'})`,
        )
        return fail('io: the call failed')
      } finally {
        running--
      }
    })
    return server
  }

  return {
    serve: async () => {
      const [client, side] = InMemoryTransport.createLinkedPair()
      const server = makeServer()
      servers.add(server)
      server.onclose = () => void servers.delete(server)
      await server.connect(side)
      return client
    },
    inFlight: () => running,
    stopTasks: async () => void (await options.tasks?.stop()),
    endTask: run => options.tasks?.end(run),
    close: async () => {
      await options.tasks?.stop()
      scanner.close()
      await Promise.allSettled([...servers].map(s => s.close()))
      await confined.close()
    },
  }
}
