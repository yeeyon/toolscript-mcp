// Binds a session to its Workspace root, one time at the start (issue #144): the real path of each entry of
// `workspace.roots`, the refusal of a bad root, the choice of the session root, the first-use test of the confined
// file system, and the provider. The result is either a `Bound` workspace or a reason in our own text. Each reason names
// the entry by its place and never shows a path. The server never reads the section again after this.

import type { Transport } from '../sdk/transport.ts'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Config } from '../../core/config.ts'
import { appPath } from '../../core/paths.ts'
import { fileUriPath, narrowRoot } from '../../core/roots.ts'
import {
  LIMITS,
  WorkspaceError,
  bindRoot,
  RESTART_SENTENCE,
  flipCase,
  makeExcluder,
  probeFolds,
  realParts,
  type Excluder,
  rootProblem,
  type RealRoot,
  type WorkspaceConfig,
} from '../../core/workspace.ts'
import { openConfined, type Hook, type Method } from './confined.ts'
import { workspaceShows } from '../../core/virtual.ts'
import { createProvider, type Provider, type ProviderOptions } from './provider.ts'
import { createTaskRunner, resolveTasks, type InvalidTask, type TaskRunner, type TaskSet } from './task.ts'

const realpathNative = promisify(fs.realpath.native)

/** What `connectAll` needs: a new link to the provider, or why there is none. */
export type WorkspaceLink =
  | { readonly ok: true; readonly serve: () => Promise<Transport> }
  | { readonly ok: false; readonly reason: string }

export type Bound = {
  /** The real path of the session root. */
  readonly root: string
  /** The `write` grant of the entry that the root is in: `edit` and `write` are listed only with it. */
  readonly write: boolean
  readonly method: Method
  readonly provider: Provider
  /** The tasks of the entry that the root is in: the names that can run, and the ones that cannot, with the reason. */
  readonly tasks: {
    readonly names: readonly string[]
    /** The names among them that are background tasks. Absent when none is. */
    readonly background?: readonly string[]
    readonly invalid: readonly InvalidTask[]
  }
}

export type Binding = { readonly ok: true; readonly bound: Bound } | { readonly ok: false; readonly reason: string }

export type BindInput = {
  readonly workspace: WorkspaceConfig
  /** The folder where the client started the server. */
  readonly start: string
  readonly home: string
  readonly configFile: string
  readonly log: (line: string) => void
  readonly platform?: string
  readonly hook?: Hook
  readonly limits?: ProviderOptions['limits']
  /** Tests only: `false` turns the prune of `list` and `search` off. */
  readonly prune?: boolean
  /** Tests only: `false` makes `search` take no kind from the listing. */
  readonly listedKinds?: boolean
  /** The environment of the server: its `PATH` finds the command of a task, and a short list of it reaches the task. */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly locks?: ProviderOptions['locks']
  /** `sandbox.callTimeoutSeconds`: a task is stopped one second before the call that runs it. Default 60. */
  readonly callSeconds?: number
  /**
   * The `uri` of the client roots (issue #150), settled one time. They only narrow the root of the session: each one
   * is proven here, and one that fails a step grants nothing. Absent: the root is the bound root.
   */
  readonly clientRoots?: () => Promise<readonly unknown[] | 'modern'>
  /** The result of `bindStep` for this config, when the caller ran it already. Absent: `bindWorkspace` runs it. */
  /** The Workspace tools of the virtual server of the process (issue #203). */
  readonly shows?: ProviderOptions['shows']
  readonly step?: Step
}

const real = (file: string): Promise<string> => realpathNative(file)

/**
 * macOS: whether the volume of `folder` folds case. Two `lstat` calls (a link at the flipped name is never followed),
 * no write; any failure is the strict side.
 */
const volumeFolds = async (folder: string): Promise<boolean> => {
  const flipped = flipCase(folder)
  if (flipped === undefined) return probeFolds('noletter')
  try {
    const [a, b] = await Promise.all([folder, flipped].map(f => fs.promises.lstat(f, { bigint: true })))
    return probeFolds(a!.dev === b!.dev && a!.ino === b!.ino ? 'same' : 'other')
  } catch {
    return probeFolds('error')
  }
}

/**
 * The root after the client roots: the bound root, or a folder inside it. Each entry goes through `fileUriPath`, then
 * `realpath`, then it must be a folder that `rootProblem` accepts. An entry that fails a step grants nothing and is
 * dropped. The log says how many were dropped and never shows a URI.
 */
const narrowed = async (
  bound: string,
  uris: readonly unknown[],
  homeReal: string,
  platform: string,
  log: (line: string) => void,
  hidden: (folder: string) => boolean,
  folds: boolean | undefined,
): Promise<string> => {
  const read = uris.slice(0, LIMITS.roots)
  const kept: string[] = []
  for (const uri of read) {
    const text = fileUriPath(uri, platform)
    const found =
      text === undefined
        ? undefined
        : await real(text)
            .then(async p => ((await fs.promises.stat(p)).isDirectory() ? p : undefined))
            .catch(() => undefined)
    if (found !== undefined && rootProblem(found, homeReal, platform) === undefined && !hidden(found)) kept.push(found)
  }
  if (kept.length < read.length)
    log(`Workspace: ${read.length - kept.length} of ${read.length} client roots were dropped`)
  const root = narrowRoot(bound, kept, platform, folds)
  if (root !== bound && hidden(root)) return bound
  if (root !== bound) log(`Workspace: a client root narrowed the root to ${root}`)
  return root
}

/** What the config alone decides: the entry of the session, its root before the client roots, and the exclusions. */
export type Step =
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true
      readonly homeReal: string
      readonly entry: RealRoot
      readonly index: number
      readonly root: string
      readonly offsetOf: (folder: string) => string[]
      readonly entryExcluded: Excluder
      readonly hidden: (folder: string) => boolean
    }

/**
 * The part of the bind that reads the config and no client root: the real path and the check of each entry, `bindRoot`,
 * the refusal of the start folder and its `workspace.exclude` check. Client roots only narrow what it gives (decision
 * 035), so a step that failed stays failed. Each reason ends with the restart sentence: the section is read one time.
 */
export const bindStep = async (input: StepInput): Promise<Step> => {
  try {
    return await stepOf(input)
  } catch {
    // The step never rejects: the server awaits it at its start.
    return { ok: false, reason: `Workspace could not read its roots. ${RESTART_SENTENCE}` }
  }
}

type StepInput = Pick<BindInput, 'workspace' | 'start' | 'home' | 'configFile' | 'platform'>

const stepOf = async ({
  workspace,
  start,
  home,
  configFile,
  platform = process.platform,
}: StepInput): Promise<Step> => {
  const refuse = (reason: string): Step => ({ ok: false, reason: `${reason}. ${RESTART_SENTENCE}` })
  const homeReal = await real(home).catch(() => home)
  const roots: RealRoot[] = []
  for (const [i, root] of workspace.roots.entries()) {
    const place = `workspace.roots[${i}].path`
    const found = await real(root.path)
      .then(async p => ((await fs.promises.stat(p)).isDirectory() ? p : undefined))
      .catch(() => undefined)
    if (found === undefined) return refuse(`${place} is not a folder that exists`)
    const problem = rootProblem(found, homeReal, platform)
    if (problem !== undefined) return refuse(`${place} is refused: ${problem}`)
    roots.push({ path: found, write: root.write, folds: platform === 'darwin' ? await volumeFolds(found) : undefined })
  }
  const bound = bindRoot(roots, await real(start).catch(() => path.resolve(start)), platform)
  // The reason of `bindRoot` already ends with the sentence.
  if (!bound.ok) return { ok: false, reason: bound.reason }
  const problem = rootProblem(bound.root, homeReal, platform)
  if (problem !== undefined)
    return refuse(`the folder where the client started toolscript-mcp is refused as a root: ${problem}`)
  // The exclude globs are relative to the entry path, so a root below the entry keeps every glob that goes through it.
  const entry = roots[bound.index]!
  const forbidden = [await real(configFile).catch(() => path.resolve(configFile)), appPath(homeReal)]
  const entryExcluded = makeExcluder(entry.path, workspace.exclude, forbidden)
  const entryParts = realParts(entry.path, platform).length
  const offsetOf = (folder: string): string[] => realParts(folder, platform).slice(entryParts)
  const hidden = (folder: string): boolean => {
    const offset = offsetOf(folder)
    return offset.length > 0 && entryExcluded(offset)
  }
  if (hidden(bound.root))
    return refuse('the folder where the client started toolscript-mcp is excluded by workspace.exclude')
  return { ok: true, homeReal, entry, index: bound.index, root: bound.root, offsetOf, entryExcluded, hidden }
}

export const bindWorkspace = async ({
  workspace,
  start,
  home,
  configFile,
  log,
  platform = process.platform,
  hook,
  limits,
  prune,
  listedKinds,
  env = process.env,
  locks,
  callSeconds,
  clientRoots,
  step,
  shows,
}: BindInput): Promise<Binding> => {
  const refuse = (reason: string): Binding => ({ ok: false, reason })
  const stepped = step ?? (await bindStep({ workspace, start, home, configFile, platform }))
  if (!stepped.ok) return refuse(stepped.reason)
  const { homeReal, entry, offsetOf, entryExcluded, hidden } = stepped
  const bound = { index: stepped.index, root: stepped.root }
  // The roots of the client only narrow the bound root. This is settled one time, before the provider exists.
  let root = bound.root
  if (clientRoots !== undefined) {
    try {
      const uris = await clientRoots().catch(() => [])
      // A modern client that declared roots and gave none: no Workspace, and never the bound root that no root of it narrowed.
      if (uris === 'modern')
        return refuse(
          'the client of a 2026-07-28 connection gives no roots. To use the configured root with this client, the person sets TOOLSCRIPT_PROTOCOL=legacy in the env of toolscript in the client',
        )
      root = await narrowed(bound.root, uris, homeReal, platform, log, hidden, entry.folds)
    } catch {
      root = bound.root
    }
  }
  try {
    const confined = await openConfined(root, { platform, ...(hook !== undefined && { hook }) })
    const offset = offsetOf(root)
    const excluded: Excluder = parts => entryExcluded([...offset, ...parts])
    // The tasks of the entry that the root is in. A session whose entry has none runs none, and the tasks of another
    // entry are never looked at.
    const configured = workspace.roots[bound.index]!.tasks ?? []
    let own: Awaited<ReturnType<typeof openConfined>> | undefined
    let set: TaskSet = { valid: [], invalid: [] }
    let tasks: TaskRunner | undefined
    if (configured.length > 0) {
      // The folder of a task is relative to the entry. The root of the session can be a folder inside the entry.
      own = entry.path === root ? undefined : await openConfined(entry.path, { platform })
      const proofFs = own ?? confined
      set = await resolveTasks({
        tasks: configured,
        entry: entry.path,
        source: env,
        platform,
        proof: async parts => {
          const dir = await proofFs.dir(parts)
          try {
            if (entryExcluded(dir.parts)) throw new WorkspaceError('excluded', 'the path is excluded from Workspace')
            return dir.parts
          } finally {
            await dir.close()
          }
        },
      })
      tasks = createTaskRunner(set, {
        ...(callSeconds !== undefined && { callMs: callSeconds * 1000 }),
        note: log,
      })
    }
    const made = createProvider({
      confined,
      root,
      home: homeReal,
      write: entry.write,
      excluded,
      skip: workspace.skip,
      ...(workspace.gitignore === false && { gitignore: false }),
      windows: platform === 'win32',
      log,
      ...(shows !== undefined && { shows }),
      limits: { ...(callSeconds !== undefined && { callMs: callSeconds * 1000 }), ...limits },
      ...(prune === false && { prune: false }),
      ...(listedKinds === false && { listedKinds: false }),
      ...(tasks !== undefined && { tasks }),
      ...(locks !== undefined && { locks }),
    })
    // The handle of an entry other than the root closes with the provider.
    const provider: Provider =
      own === undefined ? made : { ...made, close: async () => (await made.close(), await own.close()) }
    return {
      ok: true,
      bound: {
        root,
        write: entry.write,
        method: confined.method,
        provider,
        tasks: {
          names: set.valid.map(t => t.name),
          ...(tasks !== undefined && tasks.background.length > 0 && { background: tasks.background }),
          invalid: set.invalid,
        },
      },
    }
  } catch (err) {
    if (err instanceof WorkspaceError) return refuse(err.message)
    return refuse('Workspace could not open its root')
  }
}

/**
 * The binding of a loaded config for a command of the CLI (`tools`, `doctor`): the root is the folder where the
 * command runs. Undefined when the config has no `workspace` section. The caller closes `bound.provider`.
 */
export const bindFromConfig = (
  config: Config,
  file: string,
  io: { readonly home: string; readonly platform: string },
): Promise<Binding> | undefined =>
  config.workspace === undefined
    ? undefined
    : bindWorkspace({
        workspace: config.workspace,
        start: process.cwd(),
        home: io.home,
        configFile: file,
        log: () => {},
        platform: io.platform,
        ...(config.virtual && { shows: workspaceShows(config.virtual) }),
      })

/** The link that `connectAll` takes for a binding. */
export const linkOf = (binding: Binding): WorkspaceLink =>
  binding.ok ? { ok: true, serve: binding.bound.provider.serve } : { ok: false, reason: binding.reason }
