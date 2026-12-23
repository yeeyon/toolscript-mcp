// The reader of the files that skills are made from (issue #92). It reads the bundled hints of the package, and the
// hint files and saved-function files directly in the person's two folders under HOME, and nothing else: not the project
// hint folder, not `pending/`, not a learned, OAuth, broker or lock folder, not a file of a downstream server. Limits:
// regular files only (`lstat`: a link, a junction or a folder is skipped), 64 files a folder in name order, 65,536 bytes
// a file, valid UTF-8 only. A skipped file gives one line on stderr with its name and the reason, never its text.
// `skillsServing` (S2) loads the list one time at the start and, when it holds a skill, gives the serving that a modern
// instance attaches (src/host/sdk/skills.ts).

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../core/config.ts'
import { BUNDLED_LIST, parseBundledList, parseHint } from '../core/hints.ts'
import { SKILL_REASON, type SkillCaps } from '../core/skilloptions.ts'
import { createSkillsServing, type SkillsServing } from './sdk/skills.ts'
import { functionsOf, type SavedFunction } from '../core/functions.ts'
import { functionsFolder, hintsFolder } from '../core/paths.ts'
import {
  SKILL_MAX_FILES,
  SKILL_MAX_FILE_BYTES,
  skillsOf,
  type Skill,
  type SkillFunctionFile,
  type SkillHintFile,
  type SkillTarget,
} from '../core/skills.ts'
import type { Dropped, Virtual } from '../core/virtual.ts'

export type SkillSources = {
  /** The home folder: its hint folder and function folder are read. */
  readonly home: string
  /** The `hints/` folder of the package, with its `sha256.json`. */
  readonly bundledDir: string
  /** One line for a skipped file. Default: stderr. */
  readonly log?: (line: string) => void
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Without O_NOFOLLOW (Windows) the open follows a link: `lstat` finds a link before the open, but a link swapped in after it
// is followed. Only the person and the host write these folders. `dev` and `ino` are no check there: lstat and fstat of one
// file differ on Node 22.13. The type and the size are checked on the open file, the same file that is read, so a file that
// grew after a check is still held to the cap.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

// At most SKILL_MAX_FILE_BYTES + 1 bytes from the open file, so a file that grew shows as too long and is never read whole.
const readCapped = (fd: number): Buffer => {
  // Not zero-filled: only the `length` bytes that were read are returned, and it runs for each file at the start of the process.
  const buffer = Buffer.allocUnsafe(SKILL_MAX_FILE_BYTES + 1)
  let length = 0
  while (length < buffer.length) {
    const n = fs.readSync(fd, buffer, length, buffer.length - length, length)
    if (n === 0) break
    length += n
  }
  return buffer.subarray(0, length)
}

// One file as text, or undefined with a line on the log. The text is what `readFileSync(file, 'utf8')` gives, so a hash of
// it is the hash of the bundled list.
const readText = (dir: string, name: string, log: (line: string) => void): string | undefined => {
  const skip = (reason: string): undefined => {
    log(`toolscript-mcp: skills: skipped ${JSON.stringify(name)}: ${reason}`)
    return undefined
  }
  const file = path.join(dir, name)
  let fd: number | undefined
  try {
    if (fs.constants.O_NOFOLLOW === undefined && !fs.lstatSync(file).isFile()) return skip('not a regular file')
    fd = fs.openSync(file, OPEN_FLAGS)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return skip('not a regular file')
    if (stat.size > SKILL_MAX_FILE_BYTES) return skip(`more than ${SKILL_MAX_FILE_BYTES} bytes`)
    const bytes = readCapped(fd)
    if (bytes.length > SKILL_MAX_FILE_BYTES) return skip(`more than ${SKILL_MAX_FILE_BYTES} bytes`)
    return utf8.decode(bytes)
  } catch (error) {
    // O_NOFOLLOW makes the open of a link fail with ELOOP.
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return skip('not a regular file')
    return skip(error instanceof TypeError ? 'not valid UTF-8' : 'cannot be read')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// The start check first reads only the head of a file; a head that applies, or a frontmatter cut by the head, is then confirmed
// by one full read (see `someSkillApplies`). A cut in the middle of a character in the head is no error (`stream`).
const HEAD_BYTES = 1024

// The first HEAD_BYTES of a file as text, and whether that is the whole file, or undefined when it cannot be read. The names come
// from `entriesOf` (a link, a junction or a folder is not read), so this has no lstat and no fstat: at most HEAD_BYTES are read,
// whatever the file is by then. Nothing is logged: the request that reads the file whole says why it is skipped. Async, so the
// start scan runs on the thread pool while the process starts its servers.
const readHead = async (dir: string, name: string): Promise<{ text: string; whole: boolean } | undefined> => {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(path.join(dir, name), OPEN_FLAGS)
    const buffer = Buffer.allocUnsafe(HEAD_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead), {
      stream: true,
    })
    return { text, whole: bytesRead < HEAD_BYTES }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** The `*.md` names directly in `dir`, at most SKILL_MAX_FILES in name order. A missing folder has none. */
const listFolder = (dir: string, log: (line: string) => void): string[] => {
  let names: string[]
  try {
    names = fs.readdirSync(dir).filter(n => n.endsWith('.md'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`toolscript-mcp: skills: skipped the folder ${JSON.stringify(path.basename(dir))}: cannot be read`)
    }
    return []
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const name of names.slice(SKILL_MAX_FILES)) {
    log(`toolscript-mcp: skills: skipped ${JSON.stringify(name)}: more than ${SKILL_MAX_FILES} files in the folder`)
  }
  return names.slice(0, SKILL_MAX_FILES)
}

// The first SKILL_MAX_FILES `*.md` entries of a folder in name order, the same ones that `listFolder` gives a request: a link or a
// folder counts toward the cap, and only a regular file is read (`regular`, from the entry type of one `readdir`). For the start
// check: no line on the log.
type Entry = { readonly name: string; readonly regular: boolean }
const entriesOf = async (dir: string): Promise<Entry[]> => {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true }))
      .filter(e => e.name.endsWith('.md'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, SKILL_MAX_FILES)
      .map(e => ({ name: e.name, regular: e.isFile() }))
  } catch {
    return []
  }
}

/** The `*.md` files directly in `dir` as (name, text), at most SKILL_MAX_FILES in name order. A missing folder has none. */
const readFolder = (dir: string, log: (line: string) => void): { file: string; text: string }[] =>
  listFolder(dir, log).flatMap(file => {
    const text = readText(dir, file, log)
    return text === undefined ? [] : [{ file, text }]
  })

const usableHint = ({ scope, file, text }: SkillHintFile, log: (line: string) => void): boolean => {
  if (parseHint(text, file, scope).skill !== 'invalid') return true
  log(`toolscript-mcp: skills: skipped ${JSON.stringify(file)}: ${SKILL_REASON}`)
  return false
}

const userHints = (dir: string, log: (line: string) => void): SkillHintFile[] =>
  readFolder(dir, log).flatMap(({ file, text }) => {
    const hint = { scope: 'user' as const, file, text }
    return usableHint(hint, log) ? [hint] : []
  })

/** The `*.md` files directly in the function folder as (name, text), through the reader and limits of the skills. For `skills export`. */
export const readFunctionFiles = (home: string, log: (line: string) => void): { file: string; text: string }[] =>
  readFolder(functionsFolder(home), log)

/**
 * The function files as `readFunctionFiles` gives them, and the number of `*.md` files in the folder that it left out (over the cap, a
 * link, too big, not UTF-8). A folder named `x.md` is no file and is not counted, though the server's own reader (`listFolder`) lets it
 * take a place in the cap; that reader is unchanged. A folder that cannot be read has none.
 */
export const readFunctionFolder = (home: string): { files: { file: string; text: string }[]; skipped: number } => {
  const files = readFunctionFiles(home, () => {})
  let total = 0
  try {
    total = fs
      .readdirSync(functionsFolder(home), { withFileTypes: true })
      .filter(e => e.name.endsWith('.md') && !e.isDirectory()).length
  } catch {}
  return { files, skipped: Math.max(0, total - files.length) }
}

/** The bundled hints whose hash the list has: the package's own files, a few. */
export const readBundledHints = (sources: SkillSources): SkillHintFile[] => {
  const log = sources.log ?? ((line: string) => console.error(line))
  const listed = readText(sources.bundledDir, BUNDLED_LIST, log)
  const hashes = listed === undefined ? {} : parseBundledList(listed)
  return readFolder(sources.bundledDir, log).flatMap(({ file, text }): SkillHintFile[] => {
    const hash = Object.hasOwn(hashes, file) ? hashes[file] : undefined
    if (hash === undefined) {
      log(`toolscript-mcp: skills: skipped ${JSON.stringify(file)}: not in the list of bundled hints`)
      return []
    }
    if (createHash('sha256').update(text).digest('hex') !== hash) {
      log(`toolscript-mcp: skills: skipped ${JSON.stringify(file)}: its hash is not the one in the list`)
      return []
    }
    const hint = { scope: 'bundled' as const, file, text }
    return usableHint(hint, log) ? [hint] : []
  })
}

// What a read of the function folder gave, by folder: the signature of its entries (name, inode, size, mtime and ctime in
// nanoseconds, type) and the functions. A read whose signature is the last one costs one readdir and one lstat for each file, and no
// open, no read, no parse. A changed, added or removed file changes the signature, so the next read sees it.
const functionCache = new Map<string, { readonly signature: string; readonly functions: SavedFunction[] }>()
// A read is not kept when a file changed within this long before it: a rewrite in the same tick of the file system clock has the
// same signature, so such a file is read again at the next read (the racy rule of git).
const RACY_MS = 2000
// A skipped file is named one time for each folder in the process, for the same file (name, size and mtime): a file that is
// fixed and then broken again is named again.
const functionLines = new Set<string>()

const droppedNames = new Set<string>()

/** One line on stderr for each function that the view leaves out, one time for the process. Never text for a model. */
export const noteDropped: Dropped = (name, key, holder, shownAs) => {
  if (droppedNames.has(name)) return
  droppedNames.add(name)
  const who = holder === name ? 'it' : `lib.${holder}, which it takes,`
  console.error(
    `toolscript-mcp: the saved function ${name} is left out of the virtual server: ${who} names the ${key.startsWith('mcp__') ? 'tool' : 'server'} ${key}, ${shownAs === undefined ? 'outside it' : `which the view calls ${shownAs}`}`,
  )
}

/**
 * The saved functions in the person's function folder, through the same reader and limits as the skills: regular files directly
 * in the folder, 64 files, 65,536 bytes, valid UTF-8. A skipped file gives one line on `log`, with its name and the reason. The run,
 * `search_tools` and the skills all take their functions from `functionsOf`.
 */
export const readFunctions = (home: string, log: (line: string) => void): SavedFunction[] => {
  const dir = functionsFolder(home)
  const stamps = new Map<string, string>()
  let names: string[] = []
  names = listFolder(dir, line => once(line))
  const now = Date.now()
  let racy = false
  for (const name of names) {
    try {
      const s = fs.lstatSync(path.join(dir, name), { bigint: true })
      stamps.set(name, `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.isFile()}`)
      if (now - Number(s.mtimeNs / 1_000_000n) < RACY_MS || now - Number(s.ctimeNs / 1_000_000n) < RACY_MS) racy = true
    } catch {
      stamps.set(name, 'gone')
    }
  }
  const signature = names.map(name => `${name}:${stamps.get(name)}`).join('\n')
  // The line names its file as JSON, so the stamp of that file goes in the key.
  function once(line: string): void {
    const named = names.find(name => line.includes(JSON.stringify(name)))
    const key = `${dir}\0${line}\0${named === undefined ? '' : stamps.get(named)}`
    if (functionLines.has(key) || functionLines.size >= 1000) return
    functionLines.add(key)
    log(line.replace('toolscript-mcp: skills:', 'toolscript-mcp: functions:'))
  }
  const cached = functionCache.get(dir)
  if (cached?.signature === signature) return cached.functions
  const files = names.flatMap(file => {
    const text = readText(dir, file, once)
    return text === undefined ? [] : [{ file, text }]
  })
  const functions = functionsOf(files, (file, reason) =>
    once(`toolscript-mcp: functions: skipped ${JSON.stringify(file)}: ${reason}`),
  )
  if (racy) functionCache.delete(dir)
  else {
    if (functionCache.size >= 64) functionCache.clear()
    functionCache.set(dir, { signature, functions })
  }
  return functions
}

/** The files that skills are made from: the bundled hints whose hash the list has, the person's hints, the person's functions. */
export const readSkillFiles = (
  sources: SkillSources,
  bundled: SkillHintFile[] = readBundledHints(sources),
): { hints: SkillHintFile[]; functions: SkillFunctionFile[] } => {
  const log = sources.log ?? ((line: string) => console.error(line))
  const dir = hintsFolder(sources.home)
  const user = userHints(dir, onceFor(dir, log))
  return { hints: [...bundled, ...user], functions: readFolder(functionsFolder(sources.home), log) }
}

// A skipped hint file of a search is named one time for each folder in the process, for the same file (name, size and mtime): a
// search reads the folders again, and must not write one line for each search. A file that is fixed and broken again is named again.
const hintLines = new Set<string>()
// The bundled hints are the package's own files: read and checked by hash one time for each folder in the process, when none was skipped.
const bundledRead = new Map<string, SkillHintFile[]>()

const onceFor =
  (dir: string, log: (line: string) => void) =>
  (line: string): void => {
    let stamp = ''
    const named = /: skipped ("(?:[^"\\]|\\.)*")/.exec(line)?.[1]
    if (named !== undefined) {
      try {
        const s = fs.lstatSync(path.join(dir, JSON.parse(named) as string), { bigint: true })
        stamp = `${s.size}:${s.mtimeNs}`
      } catch {}
    }
    const key = `${dir}\0${line}\0${stamp}`
    if (hintLines.has(key) || hintLines.size >= 1000) return
    hintLines.add(key)
    log(line)
  }

/**
 * The hint files that a `search_tools` result is made from, through the same reader and limits as the skills: the bundled hints whose
 * hash the list has, and the `*.md` files directly in the person's hint folder (64 files, 65,536 bytes, UTF-8, no link). It reads the
 * person's folder each time it is called, so a hint that the person approved shows at the next search. A skipped file gives one line
 * on `log` for the process, not one for each search. Never `pending/`, a sub-folder or the project folder.
 */
export const readHintFiles = (sources: SkillSources): SkillHintFile[] => {
  const log = sources.log ?? ((line: string) => console.error(line))
  const bundledDir = sources.bundledDir
  let bundled = bundledRead.get(bundledDir)
  if (bundled === undefined) {
    // Kept only when no file was skipped: a short lock on a file (a scanner) must not stick for the whole process.
    let skipped = false
    const once = onceFor(bundledDir, log)
    bundled = readBundledHints({
      ...sources,
      log: line => {
        skipped = true
        once(line)
      },
    })
    if (!skipped) {
      if (bundledRead.size >= 64) bundledRead.clear()
      bundledRead.set(bundledDir, bundled)
    }
  }
  const dir = hintsFolder(sources.home)
  const user = userHints(dir, onceFor(dir, log))
  return [...bundled, ...user]
}

/** The skills for the servers of a config: the files read, then the pure mapping. */
export const loadSkills = (
  sources: SkillSources,
  targets: readonly SkillTarget[],
  bundled?: SkillHintFile[],
  caps?: SkillCaps,
  view?: Virtual,
): Skill[] => skillsOf({ ...readSkillFiles(sources, bundled), targets, caps, view, dropped: noteDropped })

// Does one skill apply to the servers by key? The head of each bundled hint (HEAD_BYTES, no hash) says whether it could apply;
// only when one could, the bundled hints are read whole and checked by hash, and that list is returned so the requests do not
// read it again. Then the person's hint files in name order: a file whose head applies, or whose frontmatter is longer than the
// head, is confirmed by one full read through the reader that a request uses, and only a file that passes counts, so the start
// never attaches Skills to a list that a request would give empty. Then the saved-function files, whole, since a function needs its
// code block. The heads of both folders are read together, off the main thread. The same `skillsOf` judges each file. A folder
// with no file costs one failed `readdir`. False: no skill applies.
export const someSkillApplies = async (
  sources: SkillSources,
  targets: readonly SkillTarget[],
  caps?: SkillCaps,
  view?: Virtual,
): Promise<false | { bundled: SkillHintFile[] | undefined }> => {
  const any = (hints: SkillHintFile[], functions: SkillFunctionFile[]): boolean =>
    skillsOf({ hints, functions, targets, caps, view, dropped: noteDropped }).length > 0
  type Head = SkillHintFile & { readonly whole: boolean }
  const headsOf = async (dir: string, scope: SkillHintFile['scope']): Promise<Head[]> => {
    const names = (await entriesOf(dir)).filter(e => e.regular).map(e => e.name)
    const heads = await Promise.all(names.map(name => readHead(dir, name)))
    return names.flatMap((file, i) => {
      const head = heads[i]
      return head === undefined ? [] : [{ scope, file, text: head.text, whole: head.whole }]
    })
  }
  // A head that applies, or one that is cut inside its frontmatter (no closing line yet): only the whole file can tell.
  const unsure = (h: Head): boolean =>
    any([h], []) ||
    // One leading byte order mark is no part of the text (a file saved by Notepad).
    (!h.whole && /^\uFEFF?---/.test(h.text) && !/^\uFEFF?---\r?\n[\s\S]*?\r?\n---/.test(h.text))
  const [bundledHeads, userHeads] = await Promise.all([
    headsOf(sources.bundledDir, 'bundled'),
    headsOf(hintsFolder(sources.home), 'user'),
  ])
  let bundled: SkillHintFile[] | undefined
  if (bundledHeads.some(unsure)) {
    bundled = readBundledHints(sources)
    if (any(bundled, [])) return { bundled }
  }
  const quiet = (): void => {}
  const hintDir = hintsFolder(sources.home)
  const logHint = onceFor(hintDir, sources.log ?? ((line: string) => console.error(line)))
  for (const head of userHeads) {
    if (!usableHint(head, logHint)) continue
    if (!unsure(head)) continue
    const text = readText(hintDir, head.file, quiet)
    if (text === undefined) continue
    const hint = { scope: 'user' as const, file: head.file, text }
    if (usableHint(hint, logHint) && any([hint], [])) return { bundled }
  }
  const functionDir = functionsFolder(sources.home)
  // All together: a view judges a function with those that it takes from lib.
  const functions = (await entriesOf(functionDir)).flatMap(({ name: file, regular }) => {
    const text = regular ? readText(functionDir, file, quiet) : undefined
    return text === undefined ? [] : [{ file, text }]
  })
  return any([], functions) ? { bundled } : false
}

/**
 * The serving of skills for a process, as a promise that never rejects, or undefined. It is undefined (and no file is read, nothing
 * is started) when Skills are off
 * (`TOOLSCRIPT_SKILLS=0`) or the protocol is not `auto`: a legacy connection never has them. Otherwise the scan starts here, off the main
 * thread, from the server keys of the config alone, and the promise gives a serving only when a skill applies; a scan that fails
 * gives none, with one fixed line. A later request
 * loads the list again, with the tools that the servers have by then, so a hint that the person approved shows with no restart.
 */
export const skillsServing = ({
  config,
  sources,
  tools,
}: {
  readonly config: Pick<Config, 'servers' | 'protocol' | 'skills' | 'skillCaps' | 'virtual'>
  readonly sources: SkillSources
  /** The names of the tools of each connected server now, by server key. */
  readonly tools: () => ReadonlyMap<string, readonly string[]>
}): Promise<SkillsServing | undefined> | undefined => {
  if (config.protocol?.value !== 'auto' || config.skills === false) return undefined
  const keys = [...config.servers.keys()]
  const log = sources.log ?? ((line: string) => console.error(line))
  // A file that a request skips again and again is named one time for the process, not at each skills/list or resources/read.
  const seen = new Set<string>()
  const once = (line: string): void => {
    if (seen.has(line) || seen.size >= 1000) return
    seen.add(line)
    log(line)
  }
  const reading: SkillSources = { ...sources, log: once }
  // The bundled files are the package's own, checked by hash. When the start had to read them whole, the requests take that
  // list as it is; otherwise the first request that needs them reads them.
  return (async () => {
    try {
      const start = await someSkillApplies(
        reading,
        keys.map(serverKey => ({ serverKey })),
        config.skillCaps,
        config.virtual,
      )
      if (start === false) return undefined
      const { bundled } = start
      return createSkillsServing({
        log,
        load: () => {
          const known = tools()
          return loadSkills(
            reading,
            keys.map(serverKey => {
              const serverTools = known.get(serverKey)
              return serverTools === undefined ? { serverKey } : { serverKey, serverTools }
            }),
            bundled,
            config.skillCaps,
            config.virtual,
          )
        },
      })
    } catch {
      log('toolscript-mcp: skills: the start scan failed: no skills')
      return undefined
    }
  })()
}
