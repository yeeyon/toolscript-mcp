// `toolscript-mcp skills export` and `skills remove` (playbook skills, slice 3): the saved functions as local skill folders for a client
// that does not show MCP skills. It reads the function folder and its own manifest only: no config, no client file, no server start.
// Without --apply it writes nothing. With --apply it writes, changes or deletes only `<target>/toolscript-<name>/SKILL.md`, the empty
// folder of a skill that it removed, and the manifest, and only a file whose SHA-256 the manifest holds. It prints to stderr, as `allow`
// does. The running server never calls this file.

import { createHash } from 'node:crypto'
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
  | { readonly ok: true; readonly manifest: Map<string, Map<string, ManifestEntry>>; readonly exists: boolean }
  | { readonly ok: false; readonly reason: string }

/** The manifest of HOME, read as untrusted, as a mutable copy. A missing file is an empty manifest. */
export const readManifest = (home: string): Loaded => {
  const file = skillsExportFile(home)
  const st = lstat(file)
  if (st === undefined) return { ok: true, manifest: new Map(), exists: false }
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
  return { ok: true, manifest: new Map([...parsed.manifest].map(([t, e]) => [t, new Map(e)])), exists: true }
}

/** Writes the manifest, or removes its file when no skill is left, so the HOME is as before the first export. */
const saveManifest = async (home: string, manifest: Manifest): Promise<void> => {
  const file = skillsExportFile(home)
  if ([...manifest.values()].every(e => e.size === 0)) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  await writeConfig(file, manifestText(manifest), true)
}

const PROJECT_NOTE = 'A repository shares .claude/skills: everyone who clones it gets these skill folders.'
const DOUBLE_NOTE =
  'On a login that shows MCP skills, an exported skill shows twice (toolscript:<name> and toolscript-<name>). Export only where MCP skills are hidden, or set TOOLSCRIPT_SKILLS=0.'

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
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`
        try {
          fs.writeFileSync(temp, action.skill.text, { flag: 'wx', mode: 0o644 })
          // The hash is checked again just before the rename: a file that changed since the plan stays.
          if (disk(folder).sha !== entries.get(folder)?.skill)
            return { line: `skip      ${folder}: it changed while the command ran` }
          fs.renameSync(temp, file)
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
        if (!action.fileGone) fs.unlinkSync(file)
        // Never a recursive delete: the folder goes only when it is empty now.
        let kept = ''
        if (lstat(dir)?.isDirectory() === true) {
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

/** One lock for the manifest: two commands at once never both write it. The path is the manifest's with `.lock`. */
const withLock = async <T>(home: string, run: () => Promise<T>): Promise<T | string> => {
  const lock = `${skillsExportFile(home)}.lock`
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  let fd: number
  try {
    fd = fs.openSync(lock, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      return `another skills export or remove is running (the lock file ${lock} exists). If none is, delete that file and run again.`
    throw error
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
  if (!apply) {
    io.print(lines.join('\n'))
    if (changes(actions)) {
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
  if (!changes(actions)) {
    io.print([...lines, 'nothing to change'].join('\n'))
    return 0
  }
  if (targetStat === undefined) {
    if (target.word === undefined) {
      io.print([...lines, `skills ${sub} did not run: the target folder does not exist. Create it first.`].join('\n'))
      return 1
    }
    if (sub === 'export') fs.mkdirSync(target.path, { recursive: true })
  }
  const done = await withLock(io.home, async () => {
    // The manifest is read again under the lock: another command may have written it since the plan.
    const again = readManifest(io.home)
    if (!again.ok) return { results: [`the manifest ${again.reason}`], failed: true }
    const current = again.manifest.get(key) ?? new Map<string, ManifestEntry>()
    again.manifest.set(key, current)
    const results: string[] = []
    let failed = false
    for (const action of sub === 'export' ? planExport(exported.skills, current, disk) : planRemove(current, disk)) {
      if (action.kind === 'unchanged') continue
      const { line, error } = perform(target.path, action, current, disk)
      results.push(line)
      if (error === true) failed = true
      // The manifest follows each change, so a stop in the middle leaves it true for what was done.
      if (/^(created|updated|removed)/.test(line)) await saveManifest(io.home, again.manifest)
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
