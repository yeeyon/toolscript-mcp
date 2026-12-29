// `toolscript-mcp onboard tasks` (issue #384): finds the build and test commands below the current folder and prints
// them as tasks of the built-in Workspace. The dry run reads files and the config, runs no command, starts no process or
// server, uses no network and writes nothing. `--apply` writes the taken tasks into the config and nothing else; it
// reads the client files as `onboard` does, which can run the Codex CLI. The pure parts are in src/core/onboardtasks.ts.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { allowCommand, commandStart } from '../core/commands.ts'
import { configPath, parseConfig, type Config, type Env } from '../core/config.ts'
import { clientProblem, scopedFiles, stdioLaunches } from '../core/init.ts'
import { isToolscriptEntry, wordsOf, type ClientEntry } from '../core/virtualcommand.ts'
import {
  chooseTasks,
  configFlag,
  DETECT_LIMITS,
  globsMayMove,
  isInputName,
  KEY_SINCE,
  LOCK_FILES,
  oldPin,
  ONBOARD_TASKS_USAGE,
  planText,
  shown,
  spotFor,
  stateNote,
  stateOf,
  taskLines,
  taskOf,
  withTasks,
  type Candidate,
  type Detected,
  type Input,
  type Npm,
  type Spot,
} from '../core/onboardtasks.ts'
import { decide as verdictOf, printableText, type Verdict } from '../core/policy.ts'
import { errorText } from '../core/protocol.ts'
import { isBareName, TASK_LIMITS, type TaskConfig } from '../core/task.ts'
import { DEFAULT_SKIP, LIMITS, realParts, RESTART_SENTENCE, rootProblem, WORKSPACE_KEY } from '../core/workspace.ts'
import { writeConfig } from './configfile.ts'
import type { CheckIo } from './diagnose.ts'
import { projectFolders, readClient } from './init.ts'
import { dropLock, takeLock } from './oauthlock.ts'
import { reachesNetwork, withoutLongPrefix } from './netpath.ts'
import { readRegular } from './regularfile.ts'
import { loadConfig } from './start.ts'
import { bindStep } from './workspace/bind.ts'
import { findOnPath, launchProblem } from './workspace/task.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

const exists = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined

/**
 * The lockfile of pnpm or yarn that covers `folder`: in it or above it up to the start folder, or above the start folder
 * inside the same git repository.
 */
const lockAbove = (folder: string, root: string): string | undefined => {
  let lock: string | undefined
  let above = false
  for (let dir = folder; ; dir = path.dirname(dir)) {
    lock ??= LOCK_FILES.find(name => exists(path.join(dir, name)))
    if (lock !== undefined && !above) return lock
    if ((above || dir === root) && exists(path.join(dir, '.git'))) return lock
    if (path.dirname(dir) === dir) return undefined
    above ||= dir === root
  }
}

const LINK = 'it is a link, which the scan does not follow'
/** The most links to folders that get a line each. */
const LINK_LINES = 10

/** True when the link `file` ends in a folder, or on Windows on another computer, which nothing here contacts. */
const isFolder = (file: string): boolean => {
  if (process.platform === 'win32' && reachesNetwork(file)) return true
  try {
    return fs.statSync(file).isDirectory()
  } catch {
    return false
  }
}

/**
 * The input files below `root`, the folders of one level before the next, names in order. A link is never followed.
 * `stopped`: the line for a bound that ended the scan.
 */
export const scan = (root: string, now: () => number): { inputs: Input[]; stopped: string[]; links: string[] } => {
  const inputs: Input[] = []
  // Links to folders that have no input name: they are reported and are no part of the plan.
  const links: string[] = []
  const deadline = now() + DETECT_LIMITS.millis
  const stop = (what: string) => ({
    inputs,
    links,
    stopped: ['the scan stopped after ' + what + '. The list can lack tasks.'],
  })
  const late = () => now() > deadline
  const seconds = DETECT_LIMITS.millis / 1000 + ' s'
  let queue: string[][] = [[]]
  let files = 0
  for (let depth = 0; depth <= DETECT_LIMITS.depth; depth++) {
    const next: string[][] = []
    for (const folder of queue) {
      const here = path.join(root, ...folder)
      const entries: fs.Dirent[] = []
      try {
        const dir = fs.opendirSync(here)
        try {
          for (let e = dir.readSync(); e !== null; e = dir.readSync()) {
            if (late()) return stop(seconds)
            entries.push(e)
          }
        } finally {
          dir.closeSync()
        }
      } catch {
        inputs.push({ folder: folder.slice(0, -1), name: folder.at(-1) ?? '.', problem: 'the folder cannot be read' })
        continue
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1))
      for (const e of entries) {
        const skipped = e.name.startsWith('.') || DEFAULT_SKIP.includes(e.name)
        if (e.isSymbolicLink()) {
          if (late()) return stop(seconds)
          if (isInputName(e.name)) {
            if (files++ >= DETECT_LIMITS.files) return stop(DETECT_LIMITS.files + ' files')
            inputs.push({ folder, name: e.name, problem: LINK })
          } else if (!skipped && isFolder(path.join(here, e.name))) links.push([...folder, e.name].join('/'))
        } else if (e.isDirectory()) {
          if (!skipped) next.push([...folder, e.name])
        } else if (isInputName(e.name)) {
          if (late()) return stop(seconds)
          if (files++ >= DETECT_LIMITS.files) return stop(DETECT_LIMITS.files + ' files')
          let lock: string | undefined
          try {
            lock = e.name === 'package.json' ? lockAbove(here, root) : undefined
          } catch {
            // A folder that can be listed and not entered.
            inputs.push({ folder, name: e.name, problem: 'the folder cannot be searched for a lockfile' })
            continue
          }
          const read = readRegular(path.join(here, e.name), DETECT_LIMITS.fileBytes)
          inputs.push({
            folder,
            name: e.name,
            ...(read.ok ? { text: read.text } : { problem: read.reason }),
            ...(lock !== undefined && { lock }),
          })
        }
      }
    }
    queue = next
  }
  return { inputs, stopped: [], links }
}

/** `file` with its links resolved, or as it is when that fails. */
const realFile = (file: string): string => {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

/**
 * How an npm script starts. On Windows `npm` is a .cmd file, which a task cannot start, so node runs the npm-cli.js in
 * the folder of node.exe. A version manager can start node through a link that lasts only as long as one shell (fnm), so
 * the task names the real folder.
 */
const npmStart = (platform: string, started: string): Npm => {
  if (platform !== 'win32') return { command: 'npm', args: [] }
  const execPath = realFile(started)
  const cli = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return fs.statSync(cli, { throwIfNoEntry: false })?.isFile()
    ? { command: execPath, args: [cli] }
    : { reason: 'there is no node_modules/npm/bin/npm-cli.js beside node.exe, and a task cannot start npm.cmd' }
}

export type DetectOptions = {
  readonly root: string
  readonly platform: string
  readonly execPath: string
  readonly now: () => number
  readonly env: Env
  readonly home: string
  /** The config file that the tasks would go into. */
  readonly file: string
}

type Found = {
  readonly inputs: Input[]
  readonly stopped: string[]
  readonly links: string[]
  readonly found: Detected
}

const detect = ({ root, platform, execPath, now }: DetectOptions): Found => {
  const { inputs, stopped, links } = scan(root, now)
  return { inputs, stopped, links, found: chooseTasks(inputs, npmStart(platform, execPath), platform, digest) }
}

/** The config as apply would change it. */
type Survey = {
  /** Why apply writes nothing into this config for this folder. Empty: it can. */
  readonly refusals: readonly string[]
  /** The text of the file, or of a new config when there is no file. */
  readonly text: string
  readonly exists: boolean
  readonly spot: Spot
  /** The path that a new entry gets. */
  readonly rootPath: string
  /** The tasks of the entry that is this folder. */
  readonly existing: readonly TaskConfig[]
  readonly notes: readonly string[]
  /** What the policy does with `start_task`, once Workspace is on. */
  readonly start: Verdict['action']
  /** All of the config that decides what the dry run says: it is part of the plan. */
  readonly basis: unknown
  /** The basis as it was before the entry of this folder, when that entry can be the work of an earlier apply. */
  readonly without?: { readonly basis: unknown; readonly tasks: readonly TaskConfig[] }
}

const NEW_CONFIG = JSON.stringify({ mcpServers: {}, policy: [] })

const realDir = (folder: string): string | undefined => {
  try {
    return fs.realpathSync.native(folder)
  } catch {
    return undefined
  }
}

/** The config for the folder `root`: the entry that the tasks go into, and every rule of the roots that stops apply. */
const survey = async ({ root, file, env, platform, home }: DetectOptions): Promise<Survey> => {
  const loaded = loadConfig(file, env, platform)
  const exists = loaded.ok || !loaded.missing
  const text = loaded.ok ? loaded.text : NEW_CONFIG
  const rootPath = platform === 'win32' ? root.replaceAll('\\', '/') : root
  const spotless = { spot: { write: false }, existing: [], notes: [], basis: null, start: 'ask' as const }
  const none = { text, exists, rootPath, ...spotless }
  if (!loaded.ok && !loaded.missing) return { ...none, refusals: loaded.lines }
  const parsed = loaded.ok ? loaded : parseConfig(text, env, process.execPath, platform)
  if (!parsed.ok) return { ...none, refusals: parsed.errors }
  const config: Config = parsed.config
  const server = config.servers.get(WORKSPACE_KEY as never)
  if (server?.kind === 'invalid')
    return { ...none, refusals: ['the Workspace of the config has errors:', ...server.errors] }
  if (server !== undefined && config.workspace === undefined)
    return { ...none, refusals: ['the config has an mcpServers entry with the key "workspace", which Workspace uses'] }

  const roots = config.workspace?.roots ?? []
  const entries = roots.map(r => ({ path: realDir(r.path), write: r.write }))
  const spot = spotFor(entries, root, platform)
  const added = spot.index === undefined
  const existing = spot.index === undefined ? [] : (roots[spot.index]!.tasks ?? [])
  const notes: string[] = []
  const refusals: string[] = []
  const homeReal = realDir(home) ?? home
  const problem = rootProblem(root, homeReal, platform)
  if (problem !== undefined) refusals.push('this folder cannot be a root: ' + problem)
  else if (rootPath.includes('${'))
    refusals.push('the config would read a ${...} in the path of this folder as a variable')
  else if (added && roots.length >= LIMITS.roots)
    refusals.push('workspace.roots already has ' + LIMITS.roots + ' entries, the limit')
  else {
    const step = (next: string) => {
      const made = parseConfig(next, env, process.execPath, platform)
      return made.ok && made.config.workspace !== undefined
        ? bindStep({ workspace: made.config.workspace, start: root, home, configFile: file, platform })
        : undefined
    }
    if (added && spot.cover !== undefined) {
      // The entry that holds this folder can hide it, or a part of it, in a way that a new entry does not.
      const now = await step(text)
      const offset = realParts(root, platform).slice(realParts(entries[spot.cover]!.path!, platform).length)
      if (now?.ok !== true) refusals.push(now?.reason ?? 'the config cannot be read')
      else if (globsMayMove(config.workspace!.exclude, offset))
        refusals.push(
          'workspace.exclude has a glob with / that is read from the folder of a root entry. A new entry for this folder would read it from here and could hide less. Add the tasks to the config by hand',
        )
    }
    if (refusals.length === 0) {
      const after = await step(withTasks(text, spot, rootPath, []))
      if (after?.ok !== true) refusals.push(after?.reason ?? 'the config cannot take a root for this folder')
    }
  }
  if (added && spot.cover !== undefined) {
    const above = (roots[spot.cover]!.tasks ?? []).map(t => t.name)
    if (above.length > 0)
      notes.push(
        'note: this folder gets its own entry, so a session here no longer has the tasks of the entry above it: ' +
          above.join(', '),
      )
  }
  if (added && roots.length === 1)
    notes.push(
      'note: with a second entry, a session that starts outside every entry gets no Workspace. Today it gets ' +
        shown(roots[0]!.path),
    )
  if (added && roots.length === 0)
    notes.push('note: with one entry, a session that starts in any folder gets this folder and its tasks')
  const section = config.workspace
  const basisOf = (at: Spot, skipped?: number) => ({
    entry: at.index === undefined ? 'new' : 'there',
    write: at.write,
    cover: at.cover === undefined ? null : roots[at.cover]!.path,
    roots: roots.flatMap((r, i) =>
      i === skipped
        ? []
        : [[r.path, entries[i]!.path ?? null, r.write, i === at.index || i === at.cover ? (r.tasks ?? []) : []]],
    ),
    exclude: section?.exclude ?? [],
    skip: section?.skip ?? DEFAULT_SKIP,
    gitignore: section?.gitignore ?? true,
  })
  // Apply appends a new entry, so only the last entry can be one that it made.
  let without: Survey['without']
  if (spot.index === roots.length - 1 && roots[spot.index]!.path === rootPath && existing.length > 0) {
    const before = spotFor(entries.slice(0, -1), root, platform)
    if (before.write === spot.write) without = { basis: basisOf(before, spot.index), tasks: existing }
  }
  // Workspace is on after apply, so a rule counts for start_task only as it does then.
  const guards = { bridges: config.guards.bridges, workspace: true }
  const start = verdictOf(config.policy, guards, START_TASK).action
  return { refusals, text, exists, rootPath, spot, existing, notes, start, basis: basisOf(spot), without }
}

/** The hash that apply needs: the detected files and tasks, the config file and the basis of the config. */
const planOf = (o: DetectOptions, d: Found, basis: unknown): string =>
  digest(JSON.stringify([planText(o.root, d.inputs, d.found, digest), o.file, basis])).slice(0, 16)

/**
 * True when `plan` is that of the config now. It is also true for a config that differs only by the entry of this folder
 * with tasks of this plan: an earlier apply of the same plan made it, so a second one can add more.
 */
const planHolds = (o: DetectOptions, d: Found, s: Survey, plan: string): boolean =>
  planOf(o, d, s.basis) === plan ||
  (s.without !== undefined &&
    s.without.tasks.every(t => {
      const c = d.found.candidates.find(c => c.name === t.name)
      const state = c && stateOf(s.without!.tasks, c)
      return state?.is === 'there' && state.plain !== true
    }) &&
    planOf(o, d, s.without.basis) === plan)

/** Why a task could not start: its command is looked up as the server looks it up at its start. */
const programProblem = (c: Candidate, { env, platform }: DetectOptions): string | undefined => {
  const file = isBareName(c.command, platform === 'win32') ? findOnPath(c.command, env, platform) : c.command
  if (file === undefined) return '`' + c.command + '` is not on PATH'
  return launchProblem(file, platform)
}

/** The name of a task that runs long: `build` or `test`, alone or as the end of a name. */
const LONG_NAME = /(?:^|-)(?:build|test)$/u

/** A path for a printed line, with / on Windows, so the quoted text holds no doubled backslash. */
const slashed = (file: string, platform: string): string =>
  shown(platform === 'win32' ? file.replaceAll('\\', '/') : file)

const START_TASK = 'mcp__workspace__start_task'

/** What to say when a policy rule decides `start_task`, so that it does not ask. */
const PROMPT: Readonly<Record<Exclude<Verdict['action'], 'ask'>, string>> = {
  allow: 'A policy rule allows start_task, so these tasks start with no prompt. No rule was changed.',
  deny: 'A policy rule denies start_task, so no task starts until that rule changes. No rule was changed.',
}

const targetLine = (s: Survey): string =>
  'target: ' +
  (s.spot.index !== undefined
    ? 'the root entry of this folder, which has ' + s.existing.length + ' of ' + TASK_LIMITS.tasks + ' tasks'
    : 'a new root entry for this folder, which takes at most ' +
      TASK_LIMITS.tasks +
      ' tasks, ' +
      (s.spot.write ? 'with "write": true, as the entry above it has' : 'read-only'))

/** The lines of the dry run for `root`. */
export const detectLines = async (o: DetectOptions, launch: CheckIo['launch']): Promise<string[]> => {
  const d = detect(o)
  const s = await survey(o)
  const plan = planOf(o, d, s.basis)
  const perTask = new Map<string, string>()
  const take: string[] = []
  for (const c of d.found.candidates) {
    const state = stateOf(s.existing, c)
    const problem = programProblem(c, o)
    if (state.is === 'there') perTask.set(c.name, stateNote(state, c.name)!)
    else if (state.is === 'clash') perTask.set(c.name, 'apply refuses it: ' + stateNote(state, c.name))
    else if (problem !== undefined) perTask.set(c.name, 'apply refuses it: ' + problem)
    else take.push(c.name)
  }
  const head = [
    'config: ' + slashed(o.file, o.platform),
    ...(s.refusals.length > 0
      ? s.refusals.map(r => 'apply refuses: ' + r)
      : [targetLine(s), ...s.notes, ...(s.start === 'ask' ? [] : [PROMPT[s.start]])]),
  ]
  const room = TASK_LIMITS.tasks - s.existing.length
  if (s.refusals.length === 0 && take.length > 0 && room > 0) {
    const start = commandStart(o.file, o.platform, launch, 'onboard tasks')
    if (take.length > room) {
      head.push(
        'note: the root entry has room for only ' +
          room +
          ' more of these tasks. The command takes build and test first',
      )
      // The sort is stable: each folder keeps its build and test together.
      take.sort((a, b) => Number(!LONG_NAME.test(a)) - Number(!LONG_NAME.test(b)))
    }
    head.push(
      ...(start.ok
        ? [
            'To add tasks, keep the names that you want and run:',
            '    ' +
              start.run +
              ' onboard tasks --apply --config ' +
              start.config +
              ' --take ' +
              take.slice(0, room).join(',') +
              ' --plan ' +
              plan,
          ]
        : start.lines),
    )
  } else if (s.refusals.length === 0 && room <= 0) head.push('note: the root entry has no room for another task')
  const more = d.links.length - LINK_LINES
  const skipped = [...d.found.skipped, ...d.links.slice(0, LINK_LINES).map(path => ({ path, reason: LINK }))]
  const stopped = [...(more > 0 ? [more + ' more links to folders are not followed'] : []), ...d.stopped]
  return taskLines(o.root, { ...d.found, skipped }, stopped, plan, { perTask, head, windows: o.platform === 'win32' })
}

/**
 * True when the config path `theirs` of a client entry is the file `config` (a real path; `file` is its text). A repository can
 * hold that entry, so on Windows a path that leads to another computer is compared as text only (netpath.ts).
 */
export const isConfig = (
  theirs: string,
  file: string,
  config: string,
  platform: string,
  real: (file: string) => string | undefined = realDir,
): boolean => {
  const named = platform === 'win32' ? withoutLongPrefix(theirs) : theirs
  if (platform !== 'win32' || !reachesNetwork(named)) return (real(named) ?? named) === config
  return [path.resolve(file), config].some(same => same.toLowerCase() === named.toLowerCase())
}

/**
 * The stdio entries of the clients that start toolscript-mcp with the config `file`, of this machine and of the folder
 * `root`. `who` names an entry for a person: its name, client and scope, never an argument or a variable. `unread`: the
 * client files whose entries cannot be read. A `.mcp.json` comes with a repository, so no path of another program is looked at.
 */
export const clientLaunches = async (
  { root, file, env, platform, home }: Pick<DetectOptions, 'root' | 'file' | 'env' | 'platform' | 'home'>,
  real: (file: string) => string | undefined = realDir,
) => {
  const project = await projectFolders(root)
  const reads = await Promise.all(
    scopedFiles(env, platform, home, project).map(f => readClient(f, env, home, project.start)),
  )
  const config = real(file) ?? file
  // A client does not get these from the shell of this command.
  const theirEnv = { ...env, TOOLSCRIPT_CONFIG: undefined, TOOLSCRIPT_VIRTUAL: undefined }
  const unjudged: string[] = []
  // Whether the entry reads this config. One whose config cannot be told is named with the reason, never left out in silence.
  const isOurs = (launch: ClientEntry, who: string): boolean => {
    const flag = configFlag(wordsOf(launch.command, launch.args))
    const named = configPath(flag, { ...theirEnv, ...launch.env }, platform, home)
    const theirs = path.resolve(named)
    const variable = named.includes('${')
    if (!variable && isConfig(theirs, file, config, platform, real)) return true
    if (variable) unjudged.push(who + ': its config path holds a variable')
    else if (platform === 'win32' && reachesNetwork(theirs))
      unjudged.push(who + ': its config is on another computer, which is not contacted')
    else if (!path.isAbsolute(named)) unjudged.push(who + ': its config path is relative')
    return false
  }
  const launches = reads.flatMap(read =>
    stdioLaunches(read, platform)
      .filter(isToolscriptEntry)
      .flatMap(launch => {
        const scope = read.scope === undefined ? '' : ' (' + read.scope + ' scope)'
        const who = 'the entry ' + shown(launch.name) + ' of ' + read.client + scope
        return isOurs(launch, who) ? [{ launch, who }] : []
      }),
  )
  // The local and the user scope of Claude Code are one file.
  const unread = new Map(
    reads.flatMap(read => {
      const problem = clientProblem(read, platform)
      return problem === undefined
        ? []
        : [[read.path, 'the client file ' + printableText(read.path) + ' (' + read.client + '): ' + problem] as const]
    }),
  )
  return { launches, unjudged, unread: [...unread.values()] }
}

/** The client entries that start a version of toolscript-mcp that would refuse this config with a background task. */
const oldEntries = async (options: DetectOptions): Promise<string[]> =>
  (await clientLaunches(options)).launches.flatMap(({ launch, who }) => {
    const spec = oldPin(launch.command, launch.args)
    if (spec === undefined) return []
    return [
      who +
        ' runs toolscript-mcp@' +
        printableText(spec) +
        ', which refuses a config with "background". Change it to ' +
        KEY_SINCE +
        ' or later, or to no version, then run apply again',
    ]
  })

type Decision =
  | { readonly code: 0 | 2; readonly lines: string[] }
  | { readonly survey: Survey; readonly next: string; readonly lines: string[] }

/** What apply does with the config as it is now. It writes nothing. */
const decide = async (
  o: DetectOptions,
  launch: CheckIo['launch'],
  take: readonly string[],
  plan: string,
  pinned: () => Promise<string[]>,
): Promise<Decision> => {
  const refuse = (...lines: string[]): Decision => ({ code: 2, lines: [...lines, 'apply wrote nothing.'] })
  const d = detect(o)
  const s = await survey(o)
  if (s.refusals.length > 0) return refuse(...s.refusals)
  // The same command again has nothing to write, so it needs no plan: the first run changed what the plan holds.
  const named = d.found.candidates.filter(c => take.includes(c.name))
  const have = named.map(c => stateOf(s.existing, c))
  if (take.every(name => named.some(c => c.name === name)) && have.every(state => state.is === 'there' && !state.plain))
    return {
      code: 0,
      lines: [
        'No change: the root entry already has ' +
          have.flatMap(state => (state.is === 'there' ? [state.as] : [])).join(', ') +
          '.',
      ],
    }
  if (!planHolds(o, d, s, plan))
    return refuse(
      'the plan is not ' +
        shown(plan) +
        ' now: the files, the folder or the config changed, or --config differs. Run onboard tasks again.',
    )
  const unknown = take.filter(name => !d.found.candidates.some(c => c.name === name))
  if (unknown.length > 0) return refuse('no task of the plan has the name ' + unknown.map(shown).join(', '))
  const taken = d.found.candidates.filter(c => take.includes(c.name))
  const states = new Map(taken.map(c => [c, stateOf(s.existing, c)]))
  const clash = taken.filter(c => states.get(c)!.is === 'clash')
  if (clash.length > 0)
    return refuse(...clash.map(c => c.name + ': ' + stateNote(states.get(c)!, c.name)), 'apply replaces no task.')
  const fresh = taken.filter(c => states.get(c)!.is === 'new')
  const there = [...states.values()].flatMap(state => (state.is === 'there' ? [state.as] : []))
  const plain = [...states].flatMap(([c, state]) =>
    state.is === 'there' && state.plain ? [c.name + ': ' + stateNote(state, c.name)] : [],
  )
  if (fresh.length === 0)
    return { code: 0, lines: ['No change: the root entry already has ' + there.join(', ') + '.', ...plain] }
  const programs = fresh.flatMap(c => {
    const problem = programProblem(c, o)
    return problem === undefined ? [] : [c.name + ': ' + problem]
  })
  if (programs.length > 0) return refuse(...programs)
  if (s.existing.length + fresh.length > TASK_LIMITS.tasks)
    return refuse(
      'the root entry has ' + s.existing.length + ' tasks and takes at most ' + TASK_LIMITS.tasks + ' tasks',
    )
  const pins = await pinned()
  if (pins.length > 0) return refuse(...pins)
  const next = withTasks(
    s.text,
    s.spot,
    s.rootPath,
    fresh.map(c => [c.name, taskOf(c)] as const),
  )
  const made = parseConfig(next, o.env, process.execPath, o.platform)
  if (!made.ok || made.config.servers.get(WORKSPACE_KEY as never)?.kind !== 'workspace')
    return refuse('the config with these tasks would have errors')
  const start = commandStart(o.file, o.platform, launch, 'onboard tasks')
  const prompt =
    s.start !== 'ask'
      ? [PROMPT[s.start]]
      : [
          'No allow rule was added. start_task asks before each start. To allow it without a prompt, run this command:',
          ...(start.ok ? [allowCommand(start, [START_TASK], false)] : start.lines),
        ]
  return {
    survey: s,
    next,
    lines: [
      'Wrote ' + slashed(o.file, o.platform) + '.',
      'root: ' + slashed(o.root, o.platform) + (s.spot.write ? ', with "write": true' : ', read-only'),
      'added: ' + fresh.map(c => c.name).join(', '),
      ...(there.length > 0 ? ['already there: ' + there.join(', ')] : []),
      ...plain,
      ...s.notes,
      ...prompt,
      RESTART_SENTENCE,
    ],
  }
}

const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 8_000

/** Tests only. */
export type Hooks = { readonly cwd?: string; readonly beforeWrite?: () => void | Promise<void> }

/** Every line of this command that holds a text from disk, a config or an error is printed here, escaped. */
const say = (io: CheckIo, code: number, lines: readonly string[]): number => {
  io.print(lines.map(printableText).join('\n'))
  return code
}

/**
 * Writes the taken tasks. The first decision makes no lock file, so a refusal leaves no trace. The second one runs
 * under the lock of the config, so two applies never lose a task, and the file is compared once more before the write,
 * for a writer that takes no lock.
 */
const apply = async (
  o: DetectOptions,
  io: CheckIo,
  take: readonly string[],
  plan: string,
  hooks: Hooks,
): Promise<number> => {
  // The client files are read one time, outside the lock: the Codex CLI can take longer than a lock stays fresh.
  let pins: Promise<string[]> | undefined
  const pinned = () => (pins ??= oldEntries(o))
  const changed = () =>
    say(io, 2, ['the config changed while apply ran. Run onboard tasks again.', 'apply wrote nothing.'])
  try {
    const first = await decide(o, io.launch, take, plan, pinned)
    if ('code' in first) return say(io, first.code, first.lines)
    // A link stays a link: the file that it names is the one that changes.
    const target = realDir(o.file) ?? o.file
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    const held = await takeLock(target, Date.now() + LOCK_WAIT_MS, LOCK_STALE_MS, undefined, 'apply stops.')
    if (held === 'busy' || held === 'none')
      return say(io, 2, [
        held === 'busy' ? 'another apply holds the lock of the config.' : 'cannot make the lock of the config.',
        'apply wrote nothing.',
      ])
    try {
      const d = await decide(o, io.launch, take, plan, pinned)
      if ('code' in d) return say(io, d.code, d.lines)
      await hooks.beforeWrite?.()
      const { exists, text } = d.survey
      if (readText(target) !== (exists ? text : undefined)) return changed()
      // A file that is not UTF-8 would not come back as it was.
      if (exists && !Buffer.from(text).equals(fs.readFileSync(target)))
        return say(io, 2, ['the config is not UTF-8 text.', 'apply wrote nothing.'])
      const mode = exists ? fs.statSync(target).mode & 0o777 : undefined
      try {
        await writeConfig(target, d.next, exists, false, mode)
      } catch (err) {
        if (!exists && (err as NodeJS.ErrnoException).code === 'EEXIST') return changed()
        throw err
      }
      return say(io, 0, d.lines)
    } finally {
      await dropLock(held)
    }
  } catch (err) {
    return say(io, 1, ['cannot write ' + o.file + ': ' + errorText(err)])
  }
}

/** Runs `onboard tasks` in the current folder and returns the exit code. */
export const runOnboardTasks = async (args: readonly string[], io: CheckIo, hooks: Hooks = {}): Promise<number> => {
  let values: { help?: boolean; apply?: boolean; take?: string; plan?: string; config?: string }
  try {
    ;({ values } = parseArgs({
      args: [...args],
      options: {
        help: { type: 'boolean', short: 'h' },
        apply: { type: 'boolean' },
        take: { type: 'string' },
        plan: { type: 'string' },
        config: { type: 'string' },
      },
    }))
  } catch (err) {
    return say(io, 2, [errorText(err), ...ONBOARD_TASKS_USAGE.split('\n')])
  }
  if (values.help) {
    io.print(ONBOARD_TASKS_USAGE)
    return 0
  }
  const take = [
    ...new Set(
      (values.take ?? '')
        .split(',')
        .map(n => n.trim())
        .filter(Boolean),
    ),
  ]
  const wantsApply = values.apply === true
  if (wantsApply ? take.length === 0 || !values.plan : values.take !== undefined || values.plan !== undefined) {
    io.print(
      (wantsApply ? '--apply needs --take and --plan.' : '--take and --plan go only with --apply.') +
        ' Nothing was written.\n' +
        ONBOARD_TASKS_USAGE,
    )
    return 2
  }
  let options: DetectOptions
  try {
    options = {
      root: fs.realpathSync.native(hooks.cwd ?? process.cwd()),
      platform: io.platform,
      execPath: process.execPath,
      now: Date.now,
      env: io.env,
      home: io.home,
      file: path.resolve(configPath(values.config, io.env, io.platform, io.home)),
    }
  } catch (err) {
    return say(io, 1, ['cannot read the current folder: ' + errorText(err)])
  }
  if (wantsApply) return apply(options, io, take, values.plan!, hooks)
  try {
    return say(io, 0, await detectLines(options, io.launch))
  } catch (err) {
    return say(io, 1, ['cannot read the current folder: ' + errorText(err)])
  }
}
