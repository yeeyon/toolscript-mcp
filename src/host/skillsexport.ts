// `toolscript-mcp skills export` and `skills remove` (playbook skills, slice 3): the saved functions as local skill folders for a client
// that does not show MCP skills. It reads the function folder and its own manifest only: no config, no client file, no server start.
// Without --apply it writes nothing. With --apply it writes, changes or deletes only `<target>/toolscript-<name>/SKILL.md`, the empty
// folder of a skill that it removed, and the manifest, and only a file whose SHA-256 the manifest holds. It prints to stderr, as `allow`
// does. The running server never calls this file.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { launchWords, skillsCommand } from '../core/commands.ts'
import { skillsExportFile } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import {
  ASIDE,
  FOLDER,
  MANIFEST_MAX_BYTES,
  checkManifest,
  SKILL_FILE,
  SKILL_FILE_MAX_BYTES,
  actionLines,
  asideLines,
  changes,
  exportSet,
  manifestText,
  notExportedLines,
  parseManifest,
  planExport,
  planOne,
  planRemove,
  removal,
  type Action,
  type Disk,
  type ExportSkill,
  type Made,
  type Manifest,
  type ManifestEntry,
} from '../core/skillsexport.ts'
import { writeConfig } from './configfile.ts'
import type { CheckIo } from './diagnose.ts'
import { readFunctionFiles } from './skills.ts'

export const SKILLS_USAGE =
  'usage: toolscript-mcp skills export|remove [--to user|project|<absolute folder>] [--apply] [--help]'

const sha = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex')

/** A target folder, and the word that named it when it was `user` or `project`. */
export type Target = { readonly path: string; readonly word: 'user' | 'project' | undefined }

/** The target of `--to`: `user` (default) is the skills folder of Claude Code, `project` the one of the current folder, else an absolute folder. */
export const resolveTarget = (
  to: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  cwd: string,
): Target | string => {
  if (to === undefined || to === 'user') {
    const base =
      env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR !== ''
        ? env.CLAUDE_CONFIG_DIR
        : path.join(home, '.claude')
    return { path: path.resolve(base, 'skills'), word: 'user' }
  }
  if (to === 'project') return { path: path.resolve(cwd, '.claude', 'skills'), word: 'project' }
  if (!path.isAbsolute(to))
    return `--to takes user, project or an absolute folder, not ${JSON.stringify(to.slice(0, 80))}`
  return { path: path.resolve(to), word: undefined }
}

const lstat = (file: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(file)
  } catch {
    return undefined
  }
}

/** What is on the disk for one folder of the target. Reads at most SKILL_FILE_MAX_BYTES of a file. */
export const readDisk =
  (target: string) =>
  (folder: string): Disk => {
    const dir = path.join(target, folder)
    const d = lstat(dir)
    if (d === undefined) return { dir: 'missing', file: 'missing' }
    if (d.isSymbolicLink()) return { dir: 'link', file: 'missing' }
    if (!d.isDirectory()) return { dir: 'other', file: 'missing' }
    const file = path.join(dir, SKILL_FILE)
    const f = lstat(file)
    if (f === undefined) return { dir: 'dir', file: 'missing' }
    if (f.isSymbolicLink()) return { dir: 'dir', file: 'link' }
    if (!f.isFile()) return { dir: 'dir', file: 'other' }
    if (f.size > SKILL_FILE_MAX_BYTES) return { dir: 'dir', file: 'file' }
    try {
      return { dir: 'dir', file: 'file', sha: sha(fs.readFileSync(file)) }
    } catch {
      return { dir: 'dir', file: 'other' }
    }
  }

type Loaded =
  | {
      readonly ok: true
      readonly manifest: Map<string, Map<string, ManifestEntry>>
      /** The folders that export made, by target. */
      readonly made: Map<string, string[]>
      readonly exists: boolean
    }
  | { readonly ok: false; readonly reason: string }

/**
 * Tests only. Called with a stage and a file: `before-aside` (between the hash check of the plan and the change of a file, so a test swaps the
 * file there), `read-aside` (a throw here is a read that failed) and `manifest-save` (a throw here is a failed save, such as EPERM).
 */
export const testSeam: { current?: (stage: string, file: string) => void } = {}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOENT'])

/** How long a read or a save of the manifest waits for another process that holds it open: 10 tries of 200 ms, 2 s in all. */
const MANIFEST_TRIES = 10
const MANIFEST_WAIT_MS = 200

/**
 * The manifest of HOME, read as untrusted, as a mutable copy. A missing file is an empty manifest. Another process can hold it open or
 * rename a new one over it at that moment (doctor, a scanner, another command): a read that fails for that is tried again for up to 2 s.
 * `skills export` and `skills remove` read it only under their lock.
 */
export const readManifest = (home: string): Loaded => {
  const file = skillsExportFile(home)
  for (let tries = 0; ; tries++) {
    const st = lstat(file)
    if (st === undefined) return { ok: true, manifest: new Map(), made: new Map(), exists: false }
    if (!st.isFile() || st.size > MANIFEST_MAX_BYTES)
      return { ok: false, reason: `is not a file of at most ${MANIFEST_MAX_BYTES} bytes` }
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (TRANSIENT.has((error as NodeJS.ErrnoException).code ?? '') && tries < MANIFEST_TRIES) {
        sleepSync(MANIFEST_WAIT_MS)
        continue
      }
      return { ok: false, reason: 'cannot be read now, so try again' }
    }
    const parsed = parseManifest(text)
    if (!parsed.ok) return { ok: false, reason: `is not valid: ${parsed.reason}` }
    return {
      ok: true,
      manifest: new Map([...parsed.manifest].map(([t, e]) => [t, new Map(e)])),
      made: new Map([...parsed.made].map(([t, d]) => [t, [...d]])),
      exists: true,
    }
  }
}

/**
 * Writes the manifest, or removes its file when no skill is left, so the HOME is as before the first export. A save that another process
 * blocks (EPERM, EACCES or EBUSY on Windows, while it holds the file open) is tried again for up to 2 s, then it throws.
 */
const saveManifest = async (home: string, manifest: Manifest, made: Made): Promise<void> => {
  const file = skillsExportFile(home)
  for (let tries = 0; ; tries++) {
    try {
      testSeam.current?.('manifest-save', file)
      if ([...manifest.values()].every(e => e.size === 0) && [...made.values()].every(d => d.length === 0)) {
        fs.rmSync(file, { force: true })
        return
      }
      // A manifest that the reader would refuse is never written: this throws, and the caller undoes its change.
      const problem = checkManifest(manifest, made)
      if (problem !== undefined) throw new Error(problem)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      await writeConfig(file, manifestText(manifest, made), true)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && tries < MANIFEST_TRIES) {
        await new Promise(resolve => setTimeout(resolve, MANIFEST_WAIT_MS))
        continue
      }
      throw error
    }
  }
}

const PROJECT_NOTE = 'A repository shares .claude/skills: everyone who clones it gets these skill folders.'
const DOUBLE_NOTE =
  'On a login that shows MCP skills, an exported skill shows twice (toolscript:<name> and toolscript-<name>). Export only where MCP skills are hidden, or set TOOLSCRIPT_SKILLS=0.'

/** Puts a file that was moved aside back, unless something new is in its place: then it stays aside, named. Never throws. */
const putBack = (file: string, aside: string): string => {
  if (lstat(file) === undefined) {
    try {
      fs.renameSync(aside, file)
      return 'it changed while the command ran, so it is kept'
    } catch {
      /* it stays aside */
    }
  }
  return `it changed while the command ran, and its file is kept as ${path.basename(aside)}`
}

/**
 * Moves `file` aside to a name of its own in the same folder and checks its SHA-256 there. A file with the hash `want` stays aside for the
 * caller to delete or to put back. Any other file (swapped in after the plan, or a link), and a file that cannot be read, is put back
 * and left alone. So a file that is not ours is never unlinked or overwritten, also when it was swapped in after the check of the plan.
 */
const takeAside = (file: string, want: string): { ok: true; aside: string } | { ok: false; why: string } => {
  const aside = `${file}.${process.pid}.${randomUUID()}.aside`
  testSeam.current?.('before-aside', file)
  fs.renameSync(file, aside)
  let good = false
  try {
    testSeam.current?.('read-aside', aside)
    const st = lstat(aside)
    good = st?.isFile() === true && st.size <= SKILL_FILE_MAX_BYTES && sha(fs.readFileSync(aside)) === want
  } catch (error) {
    putBack(file, aside)
    throw error
  }
  return good ? { ok: true, aside } : { ok: false, why: putBack(file, aside) }
}

/**
 * The result of one action. `changed`: the disk changed and the manifest must say so. The manifest is saved next. Then `commit` finishes
 * (it deletes the old file that was kept aside, and returns text for the line), or, when the save failed, `undo` puts the disk back as it was.
 */
type Result = {
  line: string
  error?: true
  changed?: true
  commit?: () => string
  undo?: () => void
}

/** Runs one planned action on the disk, after checking again that the disk still says what the plan saw. */
const perform = (
  target: string,
  action: Action,
  entries: Map<string, ManifestEntry>,
  disk: (folder: string) => Disk,
): Result => {
  const { folder } = action
  if (!FOLDER.test(folder)) return { line: `skip      ${folder}: not a folder name of ours`, error: true }
  const dir = path.join(target, folder)
  const file = path.join(dir, SKILL_FILE)
  const fresh =
    action.kind === 'remove'
      ? removal(folder, action.entry, disk(folder))
      : 'skill' in action && action.skill !== undefined
        ? planOne(action.skill, entries.get(folder), disk(folder))
        : action
  if (fresh.kind !== action.kind) return { line: `skip      ${folder}: it changed while the command ran` }
  try {
    switch (action.kind) {
      case 'unchanged':
      case 'skip':
        return { line: action.kind === 'skip' ? `skip      ${folder}: ${action.reason}` : `unchanged ${folder}` }
      case 'create': {
        let made = false
        try {
          fs.mkdirSync(dir)
          made = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const now = lstat(dir)
        if (now === undefined || now.isSymbolicLink() || !now.isDirectory())
          return { line: `skip      ${folder}: it is a link or not a folder` }
        if (!made && disk(folder).file !== 'missing')
          return { line: `skip      ${folder}: it changed while the command ran` }
        let fd: number | undefined
        try {
          fd = fs.openSync(file, 'wx', 0o644)
          fs.writeSync(fd, action.skill.text)
        } catch (error) {
          if (fd !== undefined) fs.closeSync(fd)
          fd = undefined
          if (made) fs.rmdirSync(dir)
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            return { line: `skip      ${folder}: it changed while the command ran` }
          throw error
        }
        fs.closeSync(fd)
        const skill = action.skill
        entries.set(folder, { function: skill.name, skill: skill.skillSha, source: skill.sourceSha })
        return {
          line: `created   ${folder}`,
          changed: true,
          // We hold the hash of what we wrote: only that file goes, and the folder only when we made it and it is empty.
          undo: () => {
            if (disk(folder).sha === skill.skillSha) fs.rmSync(file, { force: true })
            if (made) {
              try {
                fs.rmdirSync(dir)
              } catch {
                /* it holds something else, so it stays */
              }
            }
          },
        }
      }
      case 'update': {
        const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
        const held = entries.get(folder)?.skill
        try {
          fs.writeFileSync(temp, action.skill.text, { flag: 'wx', mode: 0o644 })
          // The old file moves aside and is hashed there: only a file that is ours leaves its place, and the new one never
          // replaces anything that was not checked.
          const taken = takeAside(file, held ?? '')
          if (!taken.ok) return { line: `skip      ${folder}: ${taken.why}` }
          try {
            testSeam.current?.('link-new', file)
            fs.linkSync(temp, file)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              fs.rmSync(taken.aside, { force: true })
              return { line: `skip      ${folder}: it changed while the command ran` }
            }
            try {
              testSeam.current?.('copy-new', file)
              fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL)
            } catch (copyError) {
              // The new file could not be placed. A part of it that this copy made goes (never a file that someone else put there), and
              // the old file, which moved aside, comes back. Then the command reports the failure.
              if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') fs.rmSync(file, { force: true })
              putBack(file, taken.aside)
              throw copyError
            }
          }
          const skill = action.skill
          entries.set(folder, { function: skill.name, skill: skill.skillSha, source: skill.sourceSha })
          const aside = taken.aside
          return {
            line: `updated   ${folder}`,
            changed: true,
            commit: () => {
              fs.rmSync(aside, { force: true })
              return ''
            },
            undo: () => {
              if (disk(folder).sha === skill.skillSha) fs.rmSync(file, { force: true })
              putBack(file, aside)
            },
          }
        } finally {
          fs.rmSync(temp, { force: true })
        }
      }
      case 'remove': {
        let aside: string | undefined
        if (!action.fileGone) {
          const taken = takeAside(file, action.entry.skill)
          if (!taken.ok) return { line: `skip      ${folder}: ${taken.why}` }
          aside = taken.aside
        }
        const kept = aside
        entries.delete(folder)
        return {
          line: `removed   ${folder}`,
          changed: true,
          commit: () => {
            if (kept !== undefined) fs.unlinkSync(kept)
            // Never a recursive delete: the folder goes only when it is empty now, and only a real folder.
            const now = lstat(dir)
            if (now?.isDirectory() === true && !now.isSymbolicLink()) {
              try {
                fs.rmdirSync(dir)
              } catch {
                return ' (the folder holds other files, so it stays)'
              }
            }
            return ''
          },
          undo: () => {
            if (kept !== undefined) putBack(file, kept)
          },
        }
      }
    }
  } catch (error) {
    return { line: `failed    ${folder}: ${errorText(error)}`, error: true }
  }
}

/**
 * Removes a folder that export made, when it is empty. Only the target or one of its parents, only a real folder (never a link), and
 * rmdir only: a folder with anything in it stays, and a folder that was not made by us is never named here.
 */
const removeMade = (dir: string, target: string): string => {
  const rel = path.relative(dir, target)
  if (path.resolve(dir) !== dir || rel.startsWith('..') || path.isAbsolute(rel))
    return `kept      ${dir}: not the target or a parent of it`
  const st = lstat(dir)
  if (st === undefined) return `removed   ${dir} (made by export, already gone)`
  if (!st.isDirectory() || st.isSymbolicLink()) return `kept      ${dir}: it is a link or not a folder`
  try {
    fs.rmdirSync(dir)
    return `removed   ${dir} (made by export)`
  } catch {
    return `kept      ${dir}: it is not empty`
  }
}

/** The files that a stopped command left in the folders of these skills: names only. */
export const asidesIn = (target: string, folders: readonly string[]): { folder: string; name: string }[] =>
  folders.flatMap(folder => {
    try {
      return fs
        .readdirSync(path.join(target, folder))
        .filter(name => ASIDE.test(name))
        .map(name => ({ folder, name }))
    } catch {
      return []
    }
  })

/**
 * One lock for the manifest: two commands at once never both change it. The path is the manifest's with `.lock`. A command that cannot
 * take it stops and changes nothing, and says so. The manifest is read only under it.
 */
const withLock = async <T>(home: string, run: () => Promise<T>): Promise<T | string> => {
  const lock = `${skillsExportFile(home)}.lock`
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  let fd: number
  try {
    fd = fs.openSync(lock, 'wx', 0o600)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
    return `another skills export or remove is running (the lock file ${lock} exists), so this command changed nothing. Run it again when the other one is done. If none is running, delete that file.`
  }
  try {
    return await run()
  } finally {
    fs.closeSync(fd)
    fs.rmSync(lock, { force: true })
  }
}

/** The stat of a path, following a link, or undefined. */
const lstatFollow = (file: string): fs.Stats | undefined => {
  try {
    return fs.statSync(file)
  } catch {
    return undefined
  }
}

/** Runs `skills export` or `skills remove` with these arguments and returns the exit code. */
export const runSkills = async (args: readonly string[], io: CheckIo, cwd: string = process.cwd()): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: { to: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    })
  } catch (err) {
    io.print(`${errorText(err)}\n${SKILLS_USAGE}`)
    return 2
  }
  const [sub, ...rest] = parsed.positionals
  if (parsed.values.help) {
    io.print(SKILLS_USAGE)
    return 0
  }
  if ((sub !== 'export' && sub !== 'remove') || rest.length > 0) {
    io.print(SKILLS_USAGE)
    return 2
  }
  const target = resolveTarget(parsed.values.to, io.env, io.home, cwd)
  if (typeof target === 'string') {
    io.print(`${target}\n${SKILLS_USAGE}`)
    return 2
  }
  const apply = parsed.values.apply === true
  const key = target.path
  const word = target.word ?? target.path
  const refusal = (reason: string): string =>
    `skills ${sub} did not run: the manifest ${skillsExportFile(io.home)} ${reason}. Nothing was changed. Fix or delete that file, then run again.`

  /** The plan of this run from a manifest that was just read, and the lines that show it. */
  const planned = (loaded: Extract<Loaded, { ok: true }>) => {
    const entries = loaded.manifest.get(key) ?? new Map<string, ManifestEntry>()
    loaded.manifest.set(key, entries)
    const disk = readDisk(target.path)
    const exported =
      sub === 'export'
        ? exportSet(
            readFunctionFiles(io.home, () => {}),
            sha,
          )
        : { skills: [] as ExportSkill[], notExported: [], chars: 0, functions: [] as string[] }
    const actions = sub === 'export' ? planExport(exported.skills, entries, disk) : planRemove(entries, disk)
    const targetStat = lstatFollow(target.path)
    const madeNow = loaded.made.get(key) ?? []
    // `remove` also takes the folders that `export` made, when they are empty, once no skill of ours is left in the target.
    const hasMade = sub === 'remove' && madeNow.length > 0
    const folders = [...new Set([...entries.keys(), ...exported.skills.map(s => s.folder)])]
    const lines = [
      `skills ${sub}${apply ? '' : ', a dry run: nothing is written'}`,
      `target: ${target.path}${target.word === undefined ? '' : ` (${target.word})`}`,
      ...(actions.length === 0
        ? [
            sub === 'export'
              ? 'no saved function has a description of its own, and no skill of ours is there: nothing to do'
              : 'no skill of ours is listed for this target: nothing to remove',
          ]
        : actionLines(actions)),
      ...notExportedLines(exported.notExported),
      ...(sub === 'export'
        ? [
            `total: ${exported.chars} characters of names and descriptions that every session of the client loads (the cap is 1,000)`,
          ]
        : []),
      ...(sub === 'export' && target.word === 'project' ? [PROJECT_NOTE] : []),
      ...(sub === 'export' ? [DOUBLE_NOTE] : []),
      ...(targetStat === undefined && changes(actions)
        ? [`the target folder does not exist${target.word === undefined ? '' : ', and --apply makes it'}`]
        : []),
      ...asideLines(asidesIn(target.path, folders)),
      ...(hasMade
        ? [`folders that export made, removed when they are empty: ${[...madeNow].reverse().join(', ')}`]
        : []),
    ]
    return { entries, disk, exported, actions, targetStat, hasMade, wouldChange: changes(actions) || hasMade, lines }
  }

  if (!apply) {
    // A dry run writes nothing, so it takes no lock: it reads the manifest as it is.
    const loaded = readManifest(io.home)
    if (!loaded.ok) {
      io.print(refusal(loaded.reason))
      return 1
    }
    const p = planned(loaded)
    if (p.targetStat !== undefined && !p.targetStat.isDirectory()) {
      io.print(`skills ${sub} did not run: ${target.path} is not a folder.`)
      return 1
    }
    io.print(p.lines.join('\n'))
    if (p.wouldChange) {
      const start = launchWords(io.platform, io.launch)
      const command = start.ok ? skillsCommand(start.run, sub, word, true, io.platform) : undefined
      io.print(
        command !== undefined
          ? `To do this, run:\n${command}`
          : start.ok
            ? `no command: a shell can change the path of the target. Use --to user or --to project, or a path with only letters, digits and . _ - ( ) ~ / ' @ +.`
            : start.lines.join('\n'),
      )
    }
    return 0
  }

  // With --apply, the whole run is under the lock, the manifest is read under it, and no other command of ours changes it meanwhile.
  const code = await withLock(io.home, async (): Promise<number> => {
    const loaded = readManifest(io.home)
    if (!loaded.ok) {
      io.print(refusal(loaded.reason))
      return 1
    }
    const p = planned(loaded)
    if (p.targetStat !== undefined && !p.targetStat.isDirectory()) {
      io.print(`skills ${sub} did not run: ${target.path} is not a folder.`)
      return 1
    }
    if (!p.wouldChange) {
      io.print([...p.lines, 'nothing to change'].join('\n'))
      return 0
    }
    if (p.targetStat === undefined && target.word === undefined && sub === 'export') {
      io.print([...p.lines, `skills ${sub} did not run: the target folder does not exist. Create it first.`].join('\n'))
      return 1
    }
    const current = p.entries
    const results: string[] = []
    let failed = false
    const manifestFailed = (error: unknown, what: string): string =>
      `failed    the manifest ${skillsExportFile(io.home)} could not be written (${errorText(error)}), so ${what} Run the command again when nothing holds that file.`
    if (sub === 'export' && lstat(target.path) === undefined) {
      // The folders that the target needs and that are not there, from the top down: the manifest names them before they are made,
      // so `remove` can take them away again.
      const missing: string[] = []
      for (let q = target.path; lstat(q) === undefined && !missing.includes(q); q = path.dirname(q)) missing.unshift(q)
      const before = loaded.made.get(key)
      loaded.made.set(key, [...new Set([...(before ?? []), ...missing])])
      try {
        await saveManifest(io.home, loaded.manifest, loaded.made)
      } catch (error) {
        io.print([...p.lines, '', manifestFailed(error, 'nothing was changed.')].join('\n'))
        return 1
      }
      fs.mkdirSync(target.path, { recursive: true })
    }
    for (const action of sub === 'export'
      ? planExport(p.exported.skills, current, p.disk)
      : planRemove(current, p.disk)) {
      if (action.kind === 'unchanged') continue
      const previous = current.get(action.folder)
      const result = perform(target.path, action, current, p.disk)
      if (result.error === true) failed = true
      if (result.changed !== true) {
        results.push(result.line)
        continue
      }
      // The manifest follows each change, so a stop in the middle leaves it true for what was done. When it cannot be saved, the change
      // is undone: the file that this command wrote or moved aside goes back, and nothing is changed for that skill.
      try {
        await saveManifest(io.home, loaded.manifest, loaded.made)
      } catch (error) {
        result.undo?.()
        if (previous === undefined) current.delete(action.folder)
        else current.set(action.folder, previous)
        results.push(
          manifestFailed(error, `nothing was changed for ${action.folder}, and the later skills were not tried.`),
        )
        failed = true
        break
      }
      results.push(result.line + (result.commit?.() ?? ''))
    }
    if (!failed && sub === 'remove' && current.size === 0 && (loaded.made.get(key)?.length ?? 0) > 0) {
      for (const dir of [...loaded.made.get(key)!].reverse()) results.push(removeMade(dir, target.path))
      loaded.made.delete(key)
      try {
        await saveManifest(io.home, loaded.manifest, loaded.made)
      } catch (error) {
        results.push(manifestFailed(error, 'its list of made folders was not updated.'))
        failed = true
      }
    }
    io.print([...p.lines, '', ...results].join('\n'))
    return failed ? 1 : 0
  })
  if (typeof code === 'string') {
    io.print(code)
    return 1
  }
  return code
}
