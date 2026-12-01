// `toolscript-mcp skills export` and `skills remove` (playbook skills, slice 3), as pure data: the skills that the saved functions give
// as local skill folders, the manifest of what was written, and the plan of each run from the files on the disk. The host
// (`src/host/skillsexport.ts`) reads the disk, passes what it found in, and does the writes. This file reads and writes nothing and
// imports no Node module, so the hash comes in as a parameter.
//
// What is written is one file, `<target>/toolscript-<name>/SKILL.md`, for each saved function that has a description of its own
// (`ownDescription`), at most 8 and 1,000 characters of names and descriptions in name order. The body is a pointer to the function:
// the code stays in the function folder, where the policy checks each call of it. The manifest records the SHA-256 of each file that
// was written, and only a file with that hash is ever changed or removed.

import {
  FUNCTION_LINE,
  SKILLS_LIST_CHARS,
  SKILLS_MAX,
  SKILL_NAME_CHARS,
  exportFunctions,
  type ExportFunction,
  type SkillFunctionFile,
} from './skills.ts'

/** Our folders: this prefix keeps them apart from the skills of the person. */
export const EXPORT_PREFIX = 'toolscript-'

/** The folder name of a skill: the prefix and a skill name, at most 64 characters, lower case letters, digits and single hyphens. */
export const FOLDER = /^toolscript-[a-z0-9]+(?:-[a-z0-9]+)*$/

export const SKILL_FILE = 'SKILL.md'

/** The largest manifest that is read, and the largest `SKILL.md` that is hashed: more is not ours. */
export const MANIFEST_MAX_BYTES = 65_536
export const SKILL_FILE_MAX_BYTES = 65_536

const FUNCTION_NAME = /^[A-Za-z_$][\w$]{0,39}$/
const HEX = /^[0-9a-f]{64}$/

/** A hash of a text as 64 hex digits: SHA-256, given by the host. */
export type Sha = (text: string) => string

/** The folders that `export` writes for these function files, with what it left out. */
export type ExportSkill = {
  readonly folder: string
  /** The name of the function. */
  readonly name: string
  readonly description: string
  /** The whole `SKILL.md`. */
  readonly text: string
  readonly skillSha: string
  /** The SHA-256 of the function file that the skill came from. */
  readonly sourceSha: string
}
export type NotExported = { readonly name: string; readonly reason: string }

const LAST_LINE =
  'Run it with the `run_code` tool of toolscript-mcp. With no such tool in this session, tell the person that toolscript-mcp is not connected and do the job without this skill. Never rebuild the program from memory.'

/**
 * The text of one exported skill: a pointer with the description and the call block, which names parameters only. It holds no code,
 * so no default of a parameter, and no path. A repository can share the folder that it goes in.
 */
export const skillText = (folder: string, description: string, call: string): string =>
  [
    '---',
    `name: ${folder}`,
    // A JSON string is a double-quoted YAML scalar: it holds a colon.
    `description: ${JSON.stringify(description)}`,
    '---',
    FUNCTION_LINE,
    '',
    `Use it when: ${description}`,
    '',
    '```js',
    call,
    '```',
    '',
    LAST_LINE,
    '',
  ].join('\n')

/**
 * The skills that these function files give, and the functions left out with the reason: no description of their own, or over
 * a cap of the list (8 skills, 1,000 characters of names and descriptions), taken in name order.
 */
export const exportSet = (
  files: readonly SkillFunctionFile[],
  sha: Sha,
): {
  readonly skills: ExportSkill[]
  readonly notExported: NotExported[]
  readonly chars: number
  /** The names of all the functions that parse, with or without a skill. */
  readonly functions: string[]
} => {
  const skills: ExportSkill[] = []
  const notExported: NotExported[] = []
  let chars = 0
  let full: string | undefined
  const texts = new Map(files.map(f => [f.file, f.text]))
  const order = (f: ExportFunction): string => (f.off === true ? '' : f.skill)
  const all = exportFunctions(files, SKILL_NAME_CHARS - EXPORT_PREFIX.length).sort((a, b) =>
    order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0,
  )
  for (const f of all) {
    if (f.off === true) {
      notExported.push({ name: f.name, reason: f.reason })
      continue
    }
    if (f.description === undefined) {
      notExported.push({ name: f.name, reason: f.reason ?? 'no description of its own' })
      continue
    }
    // The folder may be shared by a repository: a description that names a tool of a server is not written there.
    if (f.description.includes('mcp__')) {
      notExported.push({ name: f.name, reason: 'its description names a server tool, and a shared folder must not' })
      continue
    }
    const folder = `${EXPORT_PREFIX}${f.skill}`
    const size = folder.length + f.description.length
    full ??=
      skills.length >= SKILLS_MAX
        ? `over the cap of ${SKILLS_MAX} skills`
        : chars + size > SKILLS_LIST_CHARS
          ? `over the cap of ${SKILLS_LIST_CHARS.toLocaleString('en-US')} characters of names and descriptions`
          : undefined
    if (full !== undefined) {
      notExported.push({ name: f.name, reason: full })
      continue
    }
    chars += size
    const text = skillText(folder, f.description, f.call)
    skills.push({
      folder,
      name: f.name,
      description: f.description,
      text,
      skillSha: sha(text),
      sourceSha: sha(texts.get(f.source) ?? ''),
    })
  }
  return { skills, notExported, chars, functions: all.map(f => f.name) }
}

// What a stopped command can leave: a file that was moved aside before it was deleted or replaced. It is never deleted by us.

/** The name of such a file in the folder of a skill: `SKILL.md.<pid>.<uuid>.aside`. */
export const ASIDE = /^SKILL\.md\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.aside$/

/** The line that names the files that a stopped command left, or none. Names only: the person checks them and deletes them by hand. */
export const asideLines = (found: readonly { readonly folder: string; readonly name: string }[]): string[] =>
  found.length === 0
    ? []
    : [
        `found: ${found.map(f => `${f.folder}/${f.name}`).join(', ')}. A command that was stopped left ${found.length === 1 ? 'this file' : 'these files'}: ${found.length === 1 ? 'it was' : 'they were'} moved aside before a delete or an update, and ${found.length === 1 ? 'it is' : 'they are'} not deleted here. Check ${found.length === 1 ? 'it' : 'them'}, then delete or restore ${found.length === 1 ? 'it' : 'them'} by hand.`,
      ]

// The manifest

export type ManifestEntry = {
  /** The function that the skill came from. */
  readonly function: string
  /** The SHA-256 of the `SKILL.md` that was written. */
  readonly skill: string
  /** The SHA-256 of the function file that it came from. */
  readonly source: string
}
/** For each target folder (an absolute path), the entries by folder name. */
export type Manifest = ReadonlyMap<string, ReadonlyMap<string, ManifestEntry>>
/**
 * For each target, the folders that `export` made for it (the target and the parents that did not exist), from the top down. `remove`
 * removes them when they are empty, and only a folder that is the target or one of its parents.
 */
export type Made = ReadonlyMap<string, readonly string[]>

/** The limits of the reader. The writer holds to the same ones (`checkManifest`), so it never writes a manifest that a command refuses. */
const MAX_TARGETS = 64
const MAX_ENTRIES = 64
const MAX_MADE = 16
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The manifest of a text, read as untrusted: at most MANIFEST_MAX_BYTES, strict JSON, version 1, every folder name of the form of
 * `FOLDER`, every hash 64 hex digits. Anything else is unreadable as a whole, so a cut or edited file never names a path to write.
 * A target key is only compared with the target of a run, and never used as a path on its own.
 */
export const parseManifest = (
  text: string,
): { ok: true; manifest: Manifest; made: Made } | { ok: false; reason: string } => {
  if (text.length > MANIFEST_MAX_BYTES) return { ok: false, reason: `more than ${MANIFEST_MAX_BYTES} bytes` }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'not valid JSON' }
  }
  if (!isObject(v) || v.version !== 1 || !isObject(v.targets))
    return { ok: false, reason: 'not the form of a manifest' }
  const targets = Object.entries(v.targets)
  if (targets.length > MAX_TARGETS) return { ok: false, reason: 'too many targets' }
  const manifest = new Map<string, Map<string, ManifestEntry>>()
  for (const [target, folders] of targets) {
    if (target === '' || target.length > 4096 || target.includes('\0') || !isObject(folders))
      return { ok: false, reason: 'a target is not in the form of a manifest' }
    const entries = Object.entries(folders)
    if (entries.length > MAX_ENTRIES) return { ok: false, reason: 'too many skills in a target' }
    const map = new Map<string, ManifestEntry>()
    for (const [folder, entry] of entries) {
      if (folder.length > SKILL_NAME_CHARS || !FOLDER.test(folder) || !isObject(entry))
        return { ok: false, reason: 'a skill is not in the form of a manifest' }
      const { function: fn, skill, source } = entry
      if (typeof fn !== 'string' || !FUNCTION_NAME.test(fn) || typeof skill !== 'string' || !HEX.test(skill))
        return { ok: false, reason: 'a skill is not in the form of a manifest' }
      if (typeof source !== 'string' || !HEX.test(source))
        return { ok: false, reason: 'a skill is not in the form of a manifest' }
      map.set(folder, { function: fn, skill, source })
    }
    manifest.set(target, map)
  }
  const made = new Map<string, readonly string[]>()
  if (v.made !== undefined) {
    if (!isObject(v.made) || Object.keys(v.made).length > MAX_TARGETS)
      return { ok: false, reason: 'not the form of a manifest' }
    for (const [target, dirs] of Object.entries(v.made)) {
      const valid = (d: unknown): d is string =>
        typeof d === 'string' && d.length <= 4096 && !d.includes('\0') && /^(?:[A-Za-z]:)?[\\/]/.test(d)
      if (!Array.isArray(dirs) || dirs.length > MAX_MADE || !dirs.every(valid) || target.length > 4096)
        return { ok: false, reason: 'a folder that export made is not in the form of a manifest' }
      made.set(target, dirs)
    }
  }
  return { ok: true, manifest, made }
}

/**
 * Why a manifest cannot be written, or undefined: it holds more than the reader takes (64 targets, 64 skills for a target, 16 made
 * folders for a target, 64 targets with made folders, or more than MANIFEST_MAX_BYTES bytes). `parseManifest` has the same limits.
 */
export const checkManifest = (manifest: Manifest, made: Made = new Map()): string | undefined => {
  const live = [...manifest].filter(([, entries]) => entries.size > 0)
  if (live.length > MAX_TARGETS)
    return `it would hold ${live.length} targets, more than the ${MAX_TARGETS} that a command reads`
  for (const [, entries] of live)
    if (entries.size > MAX_ENTRIES)
      return `it would hold ${entries.size} skills for one target, more than the ${MAX_ENTRIES} that a command reads`
  const folders = [...made].filter(([, dirs]) => dirs.length > 0)
  if (folders.length > MAX_TARGETS)
    return `it would hold ${folders.length} targets with made folders, more than the ${MAX_TARGETS} that a command reads`
  for (const [, dirs] of folders)
    if (dirs.length > MAX_MADE)
      return `it would hold ${dirs.length} made folders for one target, more than the ${MAX_MADE} that a command reads`
  const bytes = encodeURIComponent(manifestText(manifest, made)).replace(/%[0-9A-F]{2}/g, 'x').length
  return bytes > MANIFEST_MAX_BYTES
    ? `it would be ${bytes} bytes, more than the ${MANIFEST_MAX_BYTES} that a command reads`
    : undefined
}

/** The text of a manifest: sorted, so the same entries give the same bytes. */
export const manifestText = (manifest: Manifest, made: Made = new Map()): string => {
  const sorted = <T>(m: ReadonlyMap<string, T>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const targets = Object.fromEntries(
    sorted(manifest)
      .filter(([, entries]) => entries.size > 0)
      .map(([target, entries]) => [target, Object.fromEntries(sorted(entries))]),
  )
  const folders = Object.fromEntries(sorted(made).filter(([, dirs]) => dirs.length > 0))
  return `${JSON.stringify({ version: 1, targets, ...(Object.keys(folders).length > 0 ? { made: folders } : {}) }, null, 2)}\n`
}

// The plan of a run

/**
 * What the host found for one folder of the target. `dir`: the folder itself. `file`: its `SKILL.md`. `sha`: the SHA-256 of the
 * file, only for a regular file of at most SKILL_FILE_MAX_BYTES (a larger file has none, so it is never ours). `link`: a link or a
 * junction. `other`: anything else.
 */
export type Disk = {
  readonly dir: 'missing' | 'dir' | 'link' | 'other'
  readonly file: 'missing' | 'file' | 'link' | 'other'
  readonly sha?: string
}

export type Action =
  | { readonly kind: 'create' | 'update' | 'unchanged'; readonly folder: string; readonly skill: ExportSkill }
  | { readonly kind: 'remove'; readonly folder: string; readonly entry: ManifestEntry; readonly fileGone: boolean }
  | {
      readonly kind: 'skip'
      readonly folder: string
      readonly reason: string
      readonly skill?: ExportSkill
      readonly entry?: ManifestEntry
    }

const NOT_FOLDER = 'it is a link or not a folder'
const NOT_FILE = 'its SKILL.md is a link or not a file'
const BY_HAND = 'its SKILL.md was changed by hand, so it is kept'

/** The removal of a skill that we wrote, or why it stays. Only a file with the hash of the manifest is ever removed. */
export const removal = (folder: string, entry: ManifestEntry, d: Disk): Action => {
  if (d.dir === 'missing') return { kind: 'remove', folder, entry, fileGone: true }
  if (d.dir !== 'dir') return { kind: 'skip', folder, reason: NOT_FOLDER, entry }
  if (d.file === 'missing') return { kind: 'remove', folder, entry, fileGone: true }
  if (d.file !== 'file') return { kind: 'skip', folder, reason: NOT_FILE, entry }
  return d.sha === entry.skill
    ? { kind: 'remove', folder, entry, fileGone: false }
    : { kind: 'skip', folder, reason: BY_HAND, entry }
}

/** The action for one wanted skill, from its manifest entry and its folder on the disk. */
export const planOne = (skill: ExportSkill, entry: ManifestEntry | undefined, d: Disk): Action => {
  const { folder } = skill
  if (d.dir === 'missing') return { kind: 'create', folder, skill }
  if (d.dir !== 'dir') return { kind: 'skip', folder, reason: NOT_FOLDER, skill }
  if (entry === undefined) return { kind: 'skip', folder, reason: 'the folder exists and is not ours', skill }
  if (d.file === 'missing') return { kind: 'create', folder, skill }
  if (d.file !== 'file') return { kind: 'skip', folder, reason: NOT_FILE, skill, entry }
  if (d.sha !== entry.skill) return { kind: 'skip', folder, reason: BY_HAND, skill, entry }
  return { kind: skill.skillSha === entry.skill ? 'unchanged' : 'update', folder, skill }
}

/**
 * The plan of `export`: a skill for each wanted folder (`create`, `update`, `unchanged` or `skip`), then a removal for each
 * manifest entry that no wanted folder has. A folder that exists and is not in the manifest is the person's: `skip`. A file whose hash is
 * not the manifest's was changed by hand: `skip`, kept.
 */
export const planExport = (
  skills: readonly ExportSkill[],
  entries: ReadonlyMap<string, ManifestEntry>,
  disk: (folder: string) => Disk,
): Action[] => {
  const actions: Action[] = skills.map(skill => planOne(skill, entries.get(skill.folder), disk(skill.folder)))
  const wanted = new Set(skills.map(s => s.folder))
  for (const [folder, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    if (!wanted.has(folder)) actions.push(removal(folder, entry, disk(folder)))
  return actions
}

/** The plan of `remove`: a removal for each entry of the target. */
export const planRemove = (entries: ReadonlyMap<string, ManifestEntry>, disk: (folder: string) => Disk): Action[] =>
  [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([folder, entry]) => removal(folder, entry, disk(folder)))

/** True when the plan would write or delete something. */
export const changes = (actions: readonly Action[]): boolean =>
  actions.some(a => a.kind === 'create' || a.kind === 'update' || a.kind === 'remove')

/** The lines of a plan: the action of each skill, with the whole description that loads in every session. */
export const actionLines = (actions: readonly Action[]): string[] =>
  actions.flatMap((a): string[] => {
    switch (a.kind) {
      case 'create':
      case 'update':
      case 'unchanged':
        return [`  ${a.kind.padEnd(9)} ${a.folder}`, `            description: ${a.skill.description}`]
      case 'remove':
        return [`  remove    ${a.folder}${a.fileGone ? ' (its file is gone: only the manifest entry goes)' : ''}`]
      case 'skip':
        return [
          `  skip      ${a.folder}: ${a.reason}`,
          ...(a.skill === undefined ? [] : [`            description: ${a.skill.description}`]),
        ]
    }
  })

/** The lines for the functions that have no skill of their own. */
export const notExportedLines = (notExported: readonly NotExported[]): string[] =>
  notExported.length === 0 ? [] : [`not exported: ${notExported.map(n => `${n.name} (${n.reason})`).join(', ')}`]

// Drift, for `doctor`

export type Drift = {
  /** The skill has changed since it was written: the function or the text of the export is not the one of the file. */
  readonly stale: string[]
  readonly changedByHand: string[]
  readonly missing: string[]
  /** No function gives this skill any more. */
  readonly orphan: string[]
  /** The function is still there, but it has no skill of its own now (its description fails, or the list is over a cap). */
  readonly lost: string[]
}

/** What differs between the manifest entries of one target and the files now. Names of folders only. */
export const driftOf = (
  entries: ReadonlyMap<string, ManifestEntry>,
  current: ReadonlyMap<string, ExportSkill>,
  disk: (folder: string) => Disk,
  functions: ReadonlySet<string> = new Set(),
): Drift => {
  const drift = {
    stale: [] as string[],
    changedByHand: [] as string[],
    missing: [] as string[],
    orphan: [] as string[],
    lost: [] as string[],
  }
  for (const [folder, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const now = current.get(folder)
    const d = disk(folder)
    if (now === undefined) (functions.has(entry.function) ? drift.lost : drift.orphan).push(folder)
    else if (d.dir !== 'dir' || d.file === 'missing') drift.missing.push(folder)
    else if (d.file !== 'file' || d.sha !== entry.skill) drift.changedByHand.push(folder)
    else if (now.skillSha !== entry.skill) drift.stale.push(folder)
  }
  return drift
}

/** The detail of the `doctor` line for a target: `ok` text when there is no drift, else the names by kind. */
export const driftText = (drift: Drift): string | undefined => {
  const kinds: [string, string[]][] = [
    ['stale', drift.stale],
    ['changed by hand', drift.changedByHand],
    ['missing', drift.missing],
    ['orphan', drift.orphan],
    ['no longer its own skill', drift.lost],
  ]
  const shown = kinds.filter(([, names]) => names.length > 0)
  return shown.length === 0 ? undefined : shown.map(([kind, names]) => `${kind}: ${names.join(', ')}`).join('; ')
}
