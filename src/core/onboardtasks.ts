// The pure parts of `toolscript-mcp onboard tasks` (issue #384): from the files that the host found, the tasks that a
// person can take into the built-in Workspace, the reason for each one that is not proposed, the printed lines and the
// text of the plan hash. It reads no file and starts nothing. Every path, name and file text here is untrusted.

import { taskProblem } from './config.ts'
import { printableText } from './policy.ts'
import { TASK_LIMITS, type TaskConfig } from './task.ts'
import { compileGlob, fold, globMatches, isInside, realParts } from './workspace.ts'

export const ONBOARD_TASKS_USAGE = [
  'usage: toolscript-mcp onboard tasks [--config <path>] [--help]',
  '       toolscript-mcp onboard tasks --apply --take <name,name> --plan <hash> [--config <path>]',
].join('\n')

/** The first version that takes the key `background` in a config. An older one refuses the whole file. */
export const KEY_SINCE = '1.1.6'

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

/** Latin letters that have no accent to drop. */
const LETTERS: Readonly<Record<string, string>> = { ß: 'ss', æ: 'ae', ø: 'o', đ: 'd', ł: 'l', œ: 'oe' }

/** A part of a task name. Two texts can give one slug: the hash of a name then comes from the text as it is. */
const slug = (text: string): string =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæøđłœ]/gu, letter => LETTERS[letter]!)
    .replace(/[^a-z0-9_]+/gu, '-')
    .replace(/^-+|-+$/gu, '')

/**
 * A candidate before its name. `prefix`: the folder or solution. `vague`: the prefix says nothing of what the task is
 * for. `file`: the input file, and `identity`: what the hash in a name is made of, with no path of a program.
 */
type Draft = Omit<Candidate, 'name'> & {
  readonly prefix: string
  readonly verb: string
  readonly vague: boolean
  readonly file: string
  readonly identity: string
}

/** The script that `npm init` writes where there is no test. */
const PLACEHOLDER = 'echo "Error: no test specified" && exit 1'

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
    if (scripts[script] === PLACEHOLDER) {
      skipped.push({ path: at, reason: 'the script "' + script + '" is the placeholder of npm init' })
      continue
    }
    const bodies: [string, string][] = []
    for (const name of ['pre' + script, script, 'post' + script]) {
      const body = Object.hasOwn(scripts, name) ? scripts[name] : undefined
      if (typeof body === 'string') bodies.push([name, body])
    }
    drafts.push({
      prefix,
      verb: script,
      vague: prefix === '' && input.folder.length > 0,
      file: at,
      identity: JSON.stringify([showCwd(input.folder), input.name, script]),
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
      prefix: stem,
      verb,
      vague: stem === '',
      file: [...input.folder, input.name].join('/'),
      identity: JSON.stringify([showCwd(input.folder), input.name, verb]),
      cwd: showCwd(input.folder),
      command: 'dotnet',
      args: [verb, input.name],
    })
}

/**
 * A name with a part of the hash. The verb stays whole at the end, so a person who reads the name knows what it runs.
 * A prefix that is too long loses words at its start, which say the least.
 */
const hashed = (prefix: string, verb: string, hash: string): string => {
  if (prefix === '') return verb + '-' + hash
  const room = TASK_LIMITS.nameChars - hash.length - verb.length - 2
  const words = prefix.split('-')
  while (words.length > 1 && words.join('-').length > room) words.shift()
  return words.join('-').slice(0, room).replace(/-+$/u, '') + '-' + hash + '-' + verb
}

/**
 * A name for each draft that the config accepts and no other draft has: the folder or solution and the verb. A name
 * that two drafts would share, that is too long or that is vague holds a part of the hash of the task.
 */
const named = (
  drafts: readonly Draft[],
  digest: (text: string) => string,
): (Candidate & { readonly file: string })[] => {
  const plain = ({ prefix, verb }: Draft) => (prefix === '' ? verb : prefix + '-' + verb)
  const count = new Map<string, number>()
  for (const d of drafts) count.set(plain(d), (count.get(plain(d)) ?? 0) + 1)
  const taken = new Set<string>()
  return drafts.map(draft => {
    const { prefix, verb, vague, identity, ...task } = draft
    const base = plain(draft)
    let name = base
    for (let salt = 0; ; salt++) {
      if (salt > 0 || vague || count.get(base) !== 1 || base.length > TASK_LIMITS.nameChars)
        name = hashed(prefix, verb, digest(identity + salt).slice(0, 6))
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
  const refused = new Set<string>()
  const candidates = named(drafts, digest).flatMap(({ file, ...c }) => {
    // The text of the config check holds names from disk, so it is not printed.
    if (taskProblem(c.name, taskOf(c), platform) === undefined) return [c]
    refused.add(file)
    return []
  })
  for (const file of refused)
    skipped.push({
      path: file,
      reason: 'the config would refuse a task made from it, such as a ${...} that it reads as a variable',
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
 * What `toolscript-mcp@<spec>` in a client entry says about `since`: `old` when no version that the spec can stand for
 * reaches it, `unknown` when a spec is not understood (a tag other than `latest`, a path, a variable), else undefined.
 */
export const pinState = (
  command: string,
  args: readonly string[],
  since: string,
): { readonly old: string } | 'unknown' | undefined => {
  let unknown: 'unknown' | undefined
  for (const word of [command, ...args]) {
    const at = /(?:^|[\s/\\"'=])toolscript-mcp@/u.exec(word)
    if (at === null) continue
    const rest = word.slice(at.index + at[0].length)
    const quote = word[at.index]
    // A word of its own holds the whole spec, spaces and all. In a command line it ends at its quote, else at a space.
    const spec = (
      quote === '"' || quote === "'"
        ? rest.split(quote)[0]!
        : /^(?:--package=|-p=)?toolscript-mcp@/u.test(word) && !/\s--?[a-z]/iu.test(rest)
          ? rest
          : rest.split(/\s/u)[0]!
    ).trim()
    const state = specState(spec, since)
    if (state === 'old') return { old: spec.replace(/\s+/gu, ' ') }
    unknown ??= state === 'unknown' ? state : undefined
  }
  return unknown
}

/** The pinned version of an entry that is older than the one that reads `background`, or than `since`. */
export const oldPin = (command: string, args: readonly string[], since: string = KEY_SINCE): string | undefined => {
  const state = pinState(command, args, since)
  return typeof state === 'object' ? state.old : undefined
}

type SpecState = 'old' | 'new' | 'unknown'
type Triple = readonly [number, number, number]

const compare = (a: Triple, b: Triple): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

const specState = (spec: string, since: string): SpecState => {
  if (spec === 'latest') return 'new'
  if (spec === '' || spec.length > 64) return 'unknown'
  const want = since.split('.').map(Number) as [number, number, number]
  const states = spec.split('||').map((alternative): SpecState => {
    // `1.0.0 - 1.1.6`: only the upper end can leave `since` out.
    const text = alternative.trim().replace(/^\S+\s+-\s+(\S+)$/u, '<=$1')
    const comparators = text
      .replace(/([<>]=?|[~^=])\s+/gu, '$1')
      .split(/\s+/u)
      .map(c => comparatorState(c, want))
    // A word that is no comparator is not a range, so nothing of it is judged or printed.
    if (comparators.includes('unknown')) return 'unknown'
    // The comparators of one alternative all hold, so one upper end below `since` is enough.
    return comparators.includes('old') ? 'old' : 'new'
  })
  if (states.every(s => s === 'old')) return 'old'
  return states.includes('new') ? 'new' : 'unknown'
}

const COMPARATOR =
  /^(>=|<=|>|<|~>?|\^|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

const comparatorState = (comparator: string, want: Triple): SpecState => {
  const found = COMPARATOR.exec(comparator)
  if (found === null) return 'unknown'
  const [, op = '', ...parts] = found
  if (op.startsWith('>')) return 'new'
  // The numbers up to the first part that is left out or stands for any.
  const known: number[] = []
  for (const part of parts.slice(0, 3)) {
    if (part === undefined || !/^\d/u.test(part)) break
    known.push(Number(part))
  }
  const [major, minor, patch] = known
  if (major === undefined) return 'new'
  const full: Triple = [major, minor ?? 0, patch ?? 0]
  // `1.1.7-rc.1` comes before 1.1.7.
  if (parts[3] !== undefined && compare(full, want) === 0) return 'unknown'
  if (op === '<') return compare(full, want) <= 0 ? 'old' : 'new'
  // The first version that the comparator leaves out.
  const end: Triple =
    minor === undefined || (op === '^' && major > 0)
      ? [major + 1, 0, 0]
      : patch === undefined || op.startsWith('~') || op === '^'
        ? [major, minor + 1, 0]
        : [major, minor, patch + 1]
  return compare(end, want) <= 0 ? 'old' : 'new'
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

/** True when the two run the same command in the same folder. */
const sameRun = (t: TaskConfig, c: Candidate): boolean =>
  t.command === c.command && JSON.stringify(t.args) === JSON.stringify(c.args) && (t.cwd.join('/') || '.') === c.cwd

/** True for the script of npm that node runs on Windows. */
const isNpmCli = (word: string | undefined): boolean => /(?:^|[\\/])npm-cli\.js$/iu.test(word ?? '')

/** True when the two differ at most by where the program is: the path of node and npm moves with an upgrade. */
const sameButProgram = (t: TaskConfig, c: Candidate): boolean => {
  const program = (command: string) =>
    command
      .split(/[\\/]/u)
      .at(-1)!
      .toLowerCase()
      .replace(/\.exe$/u, '')
  const words = (args: readonly string[]) => JSON.stringify(args.map(a => (isNpmCli(a) ? 'npm-cli.js' : a)))
  return (
    (t.cwd.join('/') || '.') === c.cwd && program(t.command) === program(c.command) && words(t.args) === words(c.args)
  )
}

export type State =
  | { readonly is: 'new' }
  /** `program`: the task `as` this name differs only by the path of the program. */
  | { readonly is: 'clash'; readonly as?: string; readonly program?: true }
  /** The entry has the task already, `as` this name. `plain`: that task is no background job. */
  | { readonly is: 'there'; readonly as: string; readonly plain?: true }

/**
 * How a candidate stands against the tasks of the entry. The same command in the same folder under another name is
 * there already. The same name with anything else is a clash.
 */
export const stateOf = (existing: readonly TaskConfig[], c: Candidate): State => {
  const twin = existing.find(t => t.name !== c.name && t.background === true && sameRun(t, c))
  if (twin !== undefined) return { is: 'there', as: twin.name }
  const t = existing.find(e => e.name === c.name)
  const same =
    t !== undefined &&
    sameRun(t, c) &&
    t.background === true &&
    // A person raises the limit of a task that needs longer. That is still the task.
    (t.timeoutSeconds ?? 0) >= LONG_TASK.timeoutSeconds &&
    Object.keys(t.env).length === 0
  if (same) return { is: 'there', as: c.name }
  const plain = existing.find(e => e.background !== true && sameRun(e, c))
  if (plain !== undefined) return { is: 'there', as: plain.name, plain: true }
  const moved = existing.find(e => !sameRun(e, c) && sameButProgram(e, c))
  if (moved !== undefined) return { is: 'clash', as: moved.name, program: true }
  return t === undefined ? { is: 'new' } : { is: 'clash' }
}

/** What the person is told of a task that the entry has in another form. */
export const stateNote = (state: State, name: string): string | undefined => {
  if (state.is === 'new') return undefined
  if (state.is === 'clash')
    return state.program
      ? 'the root entry has it as "' +
          state.as +
          '" and only the path of the program differs. Remove that task and run onboard tasks again, or set its "command" and "args" to those of the dry run'
      : 'the root entry has another task with this name'
  return (
    'already a task of this root entry' +
    (state.as === name ? '' : ', as "' + state.as + '"') +
    (state.plain
      ? ', without "background": true, so it is no background job. To get one, add "background": true and "timeoutSeconds": ' +
        LONG_TASK.timeoutSeconds +
        ' to it in the config, or remove it and run onboard tasks again'
      : '')
  )
}

/** The config text with the root entry of `spot`, and `tasks` added to it. Every other key stays as the file has it. */
export const withTasks = (
  text: string,
  spot: Spot,
  rootPath: string,
  tasks: readonly (readonly [string, object])[],
): string => {
  type Entry = { path: string; write?: true; tasks?: object }
  const json = JSON.parse(text.replace(/^\uFEFF/u, '')) as { workspace?: { roots: Entry[] } }
  const section = (json.workspace ??= { roots: [] })
  let entry = spot.index === undefined ? undefined : section.roots[spot.index]
  if (entry === undefined) section.roots.push((entry = { path: rootPath, ...(spot.write && { write: true as const }) }))
  if (tasks.length > 0) entry.tasks = { ...entry.tasks, ...Object.fromEntries(tasks) }
  return JSON.stringify(json, null, 2) + '\n'
}

/** What the config adds to the dry run: `perTask` holds what to say of a task, `head` the lines before the list. */
export type Report = {
  readonly perTask: ReadonlyMap<string, string>
  readonly head: readonly string[]
  /** Paths of Windows: `\\` only separates there, so it prints as `/`, and the quoted text doubles nothing. */
  readonly windows?: boolean
}

/** A path or a name for a printed line. */
export const shown = (text: string): string => short(text)

/**
 * The lines of the dry run. A command array is never cut: it is what would run. Much of each line comes from disk, so
 * every line goes through one escape at the end: none can hold a line break or move the cursor.
 */
export const taskLines = (
  root: string,
  { candidates, skipped }: Detected,
  stopped: readonly string[],
  plan: string,
  report: Report = { perTask: new Map(), head: [] },
): string[] => {
  const path = (text: string) => (report.windows ? text.replaceAll('\\', '/') : text)
  const words = (list: readonly string[]) => '[' + list.map(word => quoted(path(word))).join(', ') + ']'
  // The path of node and of npm-cli.js is long and the same for each script, so it prints one time.
  const npm = candidates.find(c => isNpmCli(c.args[0]))
  const command = (c: Candidate) =>
    npm !== undefined && c.command === npm.command && c.args[0] === npm.args[0]
      ? 'npm + ' + words(c.args.slice(1))
      : words([c.command, ...c.args])
  return [
    'toolscript-mcp onboard tasks: a dry run. It ran no command and wrote nothing.',
    'folder: ' + short(path(root)),
    'tasks found: ' + candidates.length,
    ...report.head,
    ...(candidates.length === 0
      ? []
      : ['each task gets "background": ' + LONG_TASK.background + ', "timeoutSeconds": ' + LONG_TASK.timeoutSeconds]),
    ...(npm === undefined ? [] : ['npm is ' + words([npm.command, npm.args[0]!])]),
    ...candidates.map(
      c =>
        '- ' +
        c.name +
        ': cwd ' +
        short(c.cwd) +
        ', command ' +
        command(c) +
        (c.scripts ?? []).map(([name, body]) => ', script ' + name + ': ' + short(body)).join('') +
        (report.perTask.has(c.name) ? '; ' + report.perTask.get(c.name)! : ''),
    ),
    ...(skipped.length === 0 ? [] : ['not proposed:']),
    ...skipped.map(s => '- ' + short(s.path) + ': ' + s.reason),
    ...stopped,
    'plan: ' + plan,
  ].map(printableText)
}
