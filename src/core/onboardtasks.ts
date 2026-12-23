// The pure parts of `toolscript-mcp onboard tasks` (issue #384): from the files that the host found, the tasks that a
// person can take into the built-in Workspace, the reason for each one that is not proposed, the printed lines and the
// text of the plan hash. It reads no file and starts nothing. Every path, name and file text here is untrusted.

import { taskProblem } from './config.ts'
import { TASK_LIMITS, type TaskConfig } from './task.ts'
import { compileGlob, fold, globMatches, isInside, realParts } from './workspace.ts'

export const ONBOARD_TASKS_USAGE = [
  'usage: toolscript-mcp onboard tasks [--config <path>] [--help]',
  '       toolscript-mcp onboard tasks --apply --take <name,name> --plan <hash> [--config <path>]',
].join('\n')

/** The first version that takes the key `background` in a config. An older one refuses the whole file. */
export const KEY_SINCE = '1.2.0'

/** The bounds of the scan and of one printed text. `depth`: folders below the start folder. */
export const DETECT_LIMITS = { depth: 3, files: 50, millis: 2000, fileBytes: 1024 * 1024, textChars: 200 } as const

/** The keys of a proposed task that are not its command. The one place of the two values. */
export const LONG_TASK = { background: true, timeoutSeconds: 600 } as const

const SCRIPTS = ['build', 'test', 'typecheck', 'lint', 'check'] as const
export const LOCK_FILES: readonly string[] = ['pnpm-lock.yaml', 'yarn.lock']

/** How an npm script starts on this machine, or why it cannot. `run` and the script name follow `args`. */
export type Npm = { readonly command: string; readonly args: readonly string[] } | { readonly reason: string }

/** One file of the scan. `folder`: its parts below the start folder. No `text`: `problem` says why it was not read. */
export type Input = {
  readonly folder: readonly string[]
  readonly name: string
  readonly text?: string
  readonly problem?: string
  /** For a package.json: the lockfile of pnpm or yarn that covers its folder. */
  readonly lock?: string
}

export type Candidate = {
  readonly name: string
  readonly cwd: string
  readonly command: string
  readonly args: readonly string[]
  /** For an npm script: the bodies that `npm run` runs, with its `pre` and `post` scripts. */
  readonly scripts?: readonly (readonly [string, string])[]
}

export type Skipped = { readonly path: string; readonly reason: string }

export type Detected = { readonly candidates: readonly Candidate[]; readonly skipped: readonly Skipped[] }

/** A solution file, of either format. */
const SOLUTION = /\.slnx?$/iu
export const isInputName = (name: string): boolean => name === 'package.json' || SOLUTION.test(name)

const showCwd = (folder: readonly string[]): string => (folder.length === 0 ? '.' : folder.join('/'))

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '-')
    .replace(/^-+|-+$/gu, '')

/** A candidate before its name. `vague`: `base` says nothing of the folder or file that it is for. */
type Draft = Omit<Candidate, 'name'> & { readonly base: string; readonly vague: boolean }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const packageDrafts = (input: Input, npm: Npm, drafts: Draft[], skipped: Skipped[]): void => {
  const at = [...input.folder, input.name].join('/')
  let parsed: unknown
  try {
    parsed = JSON.parse(input.text!.replace(/^\uFEFF/u, ''))
  } catch {
    return void skipped.push({ path: at, reason: 'it is not valid JSON' })
  }
  const scripts = isObject(parsed) && isObject(parsed.scripts) ? parsed.scripts : {}
  const found = SCRIPTS.filter(s => Object.hasOwn(scripts, s))
  if (found.length === 0) return
  if (input.lock !== undefined)
    return void skipped.push({ path: at, reason: input.lock + ' covers the folder, so its scripts are not for npm' })
  if ('reason' in npm) return void skipped.push({ path: at, reason: npm.reason })
  const prefix = slug(input.folder.join('-'))
  for (const script of found) {
    if (typeof scripts[script] !== 'string') {
      skipped.push({ path: at, reason: 'the script "' + script + '" is not a text' })
      continue
    }
    const bodies: [string, string][] = []
    for (const name of ['pre' + script, script, 'post' + script]) {
      const body = Object.hasOwn(scripts, name) ? scripts[name] : undefined
      if (typeof body === 'string') bodies.push([name, body])
    }
    drafts.push({
      base: prefix === '' ? script : prefix + '-' + script,
      vague: prefix === '' && input.folder.length > 0,
      cwd: showCwd(input.folder),
      command: npm.command,
      args: [...npm.args, 'run', script],
      scripts: bodies,
    })
  }
}

const solutionDrafts = (input: Input, drafts: Draft[], skipped: Skipped[]): void => {
  // `dotnet` reads a word that starts with - as an option, and one that starts with @ as a file of options.
  if (/^[-@]/u.test(input.name))
    return void skipped.push({
      path: [...input.folder, input.name].join('/'),
      reason: 'dotnet would not read a name that starts with - or @ as a file name',
    })
  const stem = slug(input.name.replace(SOLUTION, ''))
  for (const verb of ['build', 'test'])
    drafts.push({
      base: stem === '' ? verb : stem + '-' + verb,
      vague: stem === '',
      cwd: showCwd(input.folder),
      command: 'dotnet',
      args: [verb, input.name],
    })
}

/**
 * A name for each draft that the config accepts and no other draft has: the folder or solution and the verb. A name
 * that two drafts would share, that is too long or that is vague ends in a part of the hash of the task.
 */
const named = (drafts: readonly Draft[], digest: (text: string) => string): Candidate[] => {
  const count = new Map<string, number>()
  for (const d of drafts) count.set(d.base, (count.get(d.base) ?? 0) + 1)
  const taken = new Set<string>()
  return drafts.map(({ base, vague, ...task }) => {
    const identity = JSON.stringify([task.cwd, task.command, task.args])
    let name = base
    for (let salt = 0; ; salt++) {
      if (salt > 0 || vague || count.get(base) !== 1 || base.length > TASK_LIMITS.nameChars)
        name = base.slice(0, TASK_LIMITS.nameChars - 7) + '-' + digest(identity + salt).slice(0, 6)
      if (!taken.has(name)) break
    }
    taken.add(name)
    return { name, ...task }
  })
}

/** The candidates of the files, and why each file or script is left out. Each candidate passes the task checks of the config. */
export const chooseTasks = (
  inputs: readonly Input[],
  npm: Npm,
  platform: string,
  digest: (text: string) => string,
): Detected => {
  const drafts: Draft[] = []
  const skipped: Skipped[] = []
  for (const input of inputs) {
    if (input.text === undefined)
      skipped.push({ path: [...input.folder, input.name].join('/'), reason: input.problem ?? 'it was not read' })
    else if (SOLUTION.test(input.name)) solutionDrafts(input, drafts, skipped)
    else packageDrafts(input, npm, drafts, skipped)
  }
  const candidates = named(drafts, digest).filter(c => {
    const problem = taskProblem(c.name, taskOf(c), platform)
    if (problem !== undefined) skipped.push({ path: c.cwd, reason: problem })
    return problem === undefined
  })
  return { candidates, skipped }
}

/**
 * The text that the plan hash is made of: the start folder, the content of every input file, every candidate and every
 * reason. A change of any of them changes the hash.
 */
export const planText = (
  root: string,
  inputs: readonly Input[],
  { candidates, skipped }: Detected,
  digest: (text: string) => string,
): string =>
  JSON.stringify({
    version: 1,
    root,
    inputs: inputs.map(i => [
      [...i.folder, i.name].join('/'),
      i.text === undefined ? null : digest(i.text),
      i.lock ?? null,
    ]),
    candidates: candidates.map(c => [c.name, c.cwd, c.command, c.args, LONG_TASK]),
    skipped: skipped.map(s => [s.path, s.reason]),
  })

/** A text as a JSON string with no control, format or line character left in it. */
const quoted = (text: string): string =>
  JSON.stringify(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    Array.from({ length: c.length }, (_, i) => '\\u' + c.charCodeAt(i).toString(16).padStart(4, '0')).join(''),
  )

/** `quoted`, cut to `textChars` characters. */
const short = (text: string): string => {
  const out = quoted(text)
  return out.length <= DETECT_LIMITS.textChars ? out : out.slice(0, DETECT_LIMITS.textChars - 1) + '…'
}

/** A candidate as the config holds it, with the keys of a long task. */
export const taskOf = ({ command, args, cwd }: Pick<Candidate, 'command' | 'args' | 'cwd'>) => ({
  command,
  args,
  ...(cwd !== '.' && { cwd }),
  ...LONG_TASK,
})

/**
 * The version that `toolscript-mcp@<spec>` in a client entry pins, when that version cannot read `background`. A tag such
 * as `latest` and a range that reaches 1.2.0 pin nothing.
 */
export const oldPin = (command: string, args: readonly string[]): string | undefined => {
  for (const word of [command, ...args]) {
    const spec = /(?:^|[\s/\\"'])toolscript-mcp@([0-9A-Za-z.^~*=<>-]{1,32})/u.exec(word)?.[1]
    if (spec === undefined) continue
    const found = /^([~^=v]*)(\d+)(?:\.(\d+))?/u.exec(spec)
    if (found === null) continue
    const [, op, major, minor] = found
    const [wantMajor, wantMinor] = KEY_SINCE.split('.').map(Number) as [number, number]
    const old =
      Number(major) < wantMajor ||
      (Number(major) === wantMajor && !op!.includes('^') && minor !== undefined && Number(minor) < wantMinor)
    if (old) return spec
  }
  return undefined
}

/** The value of `--config` in the arguments of a client entry. */
export const configFlag = (args: readonly string[]): string | undefined => {
  const at = args.findIndex(a => a === '--config' || a.startsWith('--config='))
  if (at < 0) return undefined
  return args[at] === '--config' ? args[at + 1] : args[at]!.slice('--config='.length)
}

/**
 * Where the tasks of the folder `root` go. `index`: the root entry that is this folder. `cover`: with no such entry, the
 * deepest entry that holds it. `write`: the grant of the entry, or for a new one that of the entry that holds it.
 */
export type Spot = { readonly write: boolean; readonly index?: number; readonly cover?: number }

export const spotFor = (
  entries: readonly { readonly path: string | undefined; readonly write: boolean }[],
  root: string,
  platform: string,
): Spot => {
  let cover: number | undefined
  let depth = -1
  for (const [index, { path, write }] of entries.entries()) {
    if (path === undefined || !isInside(root, path, platform)) continue
    if (isInside(path, root, platform)) return { index, write }
    const parts = realParts(path, platform).length
    if (parts > depth) [cover, depth] = [index, parts]
  }
  return cover === undefined ? { write: false } : { cover, write: entries[cover]!.write }
}

/**
 * True when an exclude glob with a `/` can hide less below a new entry than it does now. Such a glob is read from the
 * folder of the entry. `offset`: the parts of the new entry below the entry that holds it. A glob is safe when its first
 * name, after a leading `**`, cannot be the first part of `offset`, or after `**` any part of it.
 */
export const globsMayMove = (exclude: readonly string[], offset: readonly string[]): boolean =>
  exclude.some(glob => {
    if (!glob.includes('/')) return false
    const [first, second] = compileGlob(glob, true)
    const name = first ?? second
    const reach = first === undefined ? offset : offset.slice(0, 1)
    return name === undefined || reach.some(part => globMatches([name], [fold(part)]))
  })

/** How a candidate stands against the task of the same name in the entry: none, the same task, or another one. */
export const stateOf = (existing: readonly TaskConfig[], c: Candidate): 'new' | 'same' | 'clash' => {
  const t = existing.find(e => e.name === c.name)
  if (t === undefined) return 'new'
  const same =
    t.command === c.command &&
    JSON.stringify(t.args) === JSON.stringify(c.args) &&
    (t.cwd.join('/') || '.') === c.cwd &&
    t.background === true &&
    t.timeoutSeconds === LONG_TASK.timeoutSeconds &&
    Object.keys(t.env).length === 0
  return same ? 'same' : 'clash'
}

/** The config text with the root entry of `spot`, and `tasks` added to it. Every other key stays as the file has it. */
export const withTasks = (
  text: string,
  spot: Spot,
  rootPath: string,
  tasks: readonly (readonly [string, object])[],
): string => {
  type Entry = { path: string; write?: true; tasks?: object }
  const json = JSON.parse(text) as { workspace?: { roots: Entry[] } }
  const section = (json.workspace ??= { roots: [] })
  let entry = spot.index === undefined ? undefined : section.roots[spot.index]
  if (entry === undefined) section.roots.push((entry = { path: rootPath, ...(spot.write && { write: true as const }) }))
  if (tasks.length > 0) entry.tasks = { ...entry.tasks, ...Object.fromEntries(tasks) }
  return JSON.stringify(json, null, 2) + '\n'
}

/** What the config adds to the dry run: `perTask` holds why apply would not add a task, `tail` the lines before the plan. */
export type Report = { readonly perTask: ReadonlyMap<string, string>; readonly tail: readonly string[] }

/** A path or a name for a printed line. */
export const shown = (text: string): string => short(text)

/** The lines of the dry run. A command array is never cut: it is what would run. */
export const taskLines = (
  root: string,
  { candidates, skipped }: Detected,
  stopped: readonly string[],
  plan: string,
  report: Report = { perTask: new Map(), tail: [] },
): string[] => [
  'toolscript-mcp onboard tasks: a dry run. It ran no command and wrote nothing.',
  'folder: ' + short(root),
  'tasks found: ' + candidates.length,
  ...candidates.flatMap(c => [
    '- ' + c.name,
    '    cwd: ' + short(c.cwd),
    '    command: [' + [c.command, ...c.args].map(quoted).join(', ') + ']',
    ...(c.scripts ?? []).map(([name, body]) => '    script ' + name + ': ' + short(body)),
    '    "background": ' + LONG_TASK.background + ', "timeoutSeconds": ' + LONG_TASK.timeoutSeconds,
    ...(report.perTask.has(c.name) ? ['    ' + report.perTask.get(c.name)!] : []),
  ]),
  ...(skipped.length === 0 ? [] : ['not proposed:']),
  ...skipped.map(s => '- ' + short(s.path) + ': ' + s.reason),
  ...stopped,
  ...report.tail,
  'plan: ' + plan,
]
