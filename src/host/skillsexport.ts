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
  FOLDER,
  MANIFEST_MAX_BYTES,
  SKILL_FILE,
  SKILL_FILE_MAX_BYTES,
  actionLines,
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

/** Tests only: called in the window between the hash check of a file and the change of it, so a test swaps the file there. */
export const testSeam: { current?: (stage: string, file: string) => void } = {}

/** The manifest of HOME, read as untrusted, as a mutable copy. A missing file is an empty manifest. */
export const readManifest = (home: string): Loaded => {
  const file = skillsExportFile(home)
  const st = lstat(file)
  if (st === undefined) return { ok: true, manifest: new Map(), made: new Map(), exists: false }
  if (!st.isFile() || st.size > MANIFEST_MAX_BYTES)
    return { ok: false, reason: `not a file of at most ${MANIFEST_MAX_BYTES} bytes` }
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: false, reason: 'cannot be read' }
  }
  const parsed = parseManifest(text)
  if (!parsed.ok) return parsed
  return {
    ok: true,
    manifest: new Map([...parsed.manifest].map(([t, e]) => [t, new Map(e)])),
    made: new Map([...parsed.made].map(([t, d]) => [t, [...d]])),
    exists: true,
  }
}

/** Writes the manifest, or removes its file when no skill is left, so the HOME is as before the first export. */
const saveManifest = async (home: string, manifest: Manifest, made: Made): Promise<void> => {
  const file = skillsExportFile(home)
  if ([...manifest.values()].every(e => e.size === 0) && [...made.values()].every(d => d.length === 0)) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  await writeConfig(file, manifestText(manifest, made), true)
}

const PROJECT_NOTE = 'A repository shares .claude/skills: everyone who clones it gets these skill folders.'
const DOUBLE_NOTE =
  'On a login that shows MCP skills, an exported skill shows twice (toolscript:<name> and toolscript-<name>). Export only where MCP skills are hidden, or set TOOLSCRIPT_SKILLS=0.'

/**
 * Moves `file` aside to a name of its own in the same folder and checks its SHA-256 there. A file with the hash `want` stays aside for the
 * caller to delete. Any other file (swapped in after the plan, or a link) is put back and left alone. So a file that is not ours is never
 * unlinked or overwritten, also when it was swapped in after the check of the plan.
 */
const takeAside = (file: string, want: string): { ok: true; aside: string } | { ok: false; why: string } => {
  const aside = `${file}.${process.pid}.${randomUUID()}.aside`
  testSeam.current?.('before-aside', file)
  fs.renameSync(file, aside)
  const st = lstat(aside)
  if (st?.isFile() === true && st.size <= SKILL_FILE_MAX_BYTES && sha(fs.readFileSync(aside)) === want)
    return { ok: true, aside }
  // Put it back, unless something new is there: then it stays aside, named.
  if (lstat(file) === undefined) fs.renameSync(aside, file)
  else return { ok: false, why: `it changed while the command ran, and its file is kept as ${path.basename(aside)}` }
  return { ok: false, why: 'it changed while the command ran, so it is kept' }
}

/** Runs one planned action on the disk, after checking again that the disk still says what the plan saw. Returns the result line. */
const perform = (
  target: string,
  action: Action,
  entries: Map<string, ManifestEntry>,
  disk: (folder: string) => Disk,
): { line: string; error?: true } => {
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
        entries.set(folder, {
          function: action.skill.name,
          skill: action.skill.skillSha,
          source: action.skill.sourceSha,
        })
        return { line: `created   ${folder}` }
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
            fs.linkSync(temp, file)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              fs.rmSync(taken.aside, { force: true })
              return { line: `skip      ${folder}: it changed while the command ran` }
            }
            fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL)
          }
          fs.rmSync(taken.aside, { force: true })
        } finally {
          fs.rmSync(temp, { force: true })
        }
        entries.set(folder, {
          function: action.skill.name,
          skill: action.skill.skillSha,
          source: action.skill.sourceSha,
        })
        return { line: `updated   ${folder}` }
      }
      case 'remove': {
        if (!action.fileGone) {
          const taken = takeAside(file, action.entry.skill)
          if (!taken.ok) return { line: `skip      ${folder}: ${taken.why}` }
          fs.unlinkSync(taken.aside)
        }
        // Never a recursive delete: the folder goes only when it is empty now, and only a real folder.
        let kept = ''
        const now = lstat(dir)
        if (now?.isDirectory() === true && !now.isSymbolicLink()) {
          try {
            fs.rmdirSync(dir)
          } catch {
            kept = ' (the folder holds other files, so it stays)'
          }
        }
        entries.delete(folder)
        return { line: `removed   ${folder}${kept}` }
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

const LOCK_TRIES = 20
const LOCK_WAIT_MS = 100

/** One lock for the manifest: two commands at once never both write it. The path is the manifest's with `.lock`. */
const withLock = async <T>(home: string, run: () => Promise<T>): Promise<T | string> => {
  const lock = `${skillsExportFile(home)}.lock`
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  // A lock that another command holds is waited for a moment (two commands at once then run one after the other). On Windows a lock
  // that is being deleted can also refuse with EPERM, EBUSY or EACCES.
  let fd: number | undefined
  for (let tries = 0; fd === undefined; tries++) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
      if (tries >= LOCK_TRIES)
        return `another skills export or remove is running (the lock file ${lock} exists). If none is, delete that file and run again.`
      await new Promise(resolve => setTimeout(resolve, LOCK_WAIT_MS))
    }
  }
  try {
    return await run()
  } finally {
    fs.closeSync(fd)
    fs.rmSync(lock, { force: true })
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
  const loaded = readManifest(io.home)
  if (!loaded.ok) {
    io.print(
      `skills ${sub} did not run: the manifest ${skillsExportFile(io.home)} ${loaded.reason}. Nothing was changed. Fix or delete that file, then run again.`,
    )
    return 1
  }
  const key = target.path
  const entries = loaded.manifest.get(key) ?? new Map<string, ManifestEntry>()
  loaded.manifest.set(key, entries)
  const disk = readDisk(target.path)
  const targetStat = (() => {
    try {
      return fs.statSync(target.path)
    } catch {
      return undefined
    }
  })()
  const targetIsFolder = targetStat?.isDirectory() === true
  if (targetStat !== undefined && !targetIsFolder) {
    io.print(`skills ${sub} did not run: ${target.path} is not a folder.`)
    return 1
  }
  const exported: { skills: ExportSkill[]; notExported: ReturnType<typeof exportSet>['notExported']; chars: number } =
    sub === 'export'
      ? exportSet(
          readFunctionFiles(io.home, () => {}),
          sha,
        )
      : { skills: [], notExported: [], chars: 0 }
  const actions = sub === 'export' ? planExport(exported.skills, entries, disk) : planRemove(entries, disk)
  const word = target.word ?? target.path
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
  ]
  const madeNow = loaded.made.get(key) ?? []
  // `remove` also takes the folders that `export` made, when they are empty, once no skill of ours is left in the target.
  const hasMade = sub === 'remove' && madeNow.length > 0
  const wouldChange = changes(actions) || hasMade
  if (!apply) {
    io.print(
      [
        ...lines,
        ...(hasMade
          ? [`folders that export made, removed when they are empty: ${[...madeNow].reverse().join(', ')}`]
          : []),
      ].join('\n'),
    )
    if (wouldChange) {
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
  if (!wouldChange) {
    io.print([...lines, 'nothing to change'].join('\n'))
    return 0
  }
  if (targetStat === undefined && target.word === undefined && sub === 'export') {
    io.print([...lines, `skills ${sub} did not run: the target folder does not exist. Create it first.`].join('\n'))
    return 1
  }
  const done = await withLock(io.home, async () => {
    // The manifest is read again under the lock: another command may have written it since the plan.
    const again = readManifest(io.home)
    if (!again.ok) return { results: [`the manifest ${again.reason}`], failed: true }
    const current = again.manifest.get(key) ?? new Map<string, ManifestEntry>()
    again.manifest.set(key, current)
    const results: string[] = []
    let failed = false
    if (sub === 'export' && lstat(target.path) === undefined) {
      // The folders that the target needs and that are not there, from the top down: the manifest names them before they are made,
      // so `remove` can take them away again.
      const missing: string[] = []
      for (let p = target.path; lstat(p) === undefined && !missing.includes(p); p = path.dirname(p)) missing.unshift(p)
      again.made.set(key, [...new Set([...(again.made.get(key) ?? []), ...missing])])
      await saveManifest(io.home, again.manifest, again.made)
      fs.mkdirSync(target.path, { recursive: true })
    }
    for (const action of sub === 'export' ? planExport(exported.skills, current, disk) : planRemove(current, disk)) {
      if (action.kind === 'unchanged') continue
      const { line, error } = perform(target.path, action, current, disk)
      results.push(line)
      if (error === true) failed = true
      // The manifest follows each change, so a stop in the middle leaves it true for what was done.
      if (/^(created|updated|removed)/.test(line)) await saveManifest(io.home, again.manifest, again.made)
    }
    if (sub === 'remove' && current.size === 0 && (again.made.get(key)?.length ?? 0) > 0) {
      for (const dir of [...again.made.get(key)!].reverse()) results.push(removeMade(dir, target.path))
      again.made.delete(key)
      await saveManifest(io.home, again.manifest, again.made)
    }
    return { results, failed }
  })
  if (typeof done === 'string') {
    io.print(done)
    return 1
  }
  io.print([...lines, '', ...done.results].join('\n'))
  return done.failed ? 1 : 0
}
