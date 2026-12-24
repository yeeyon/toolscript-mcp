// One program that the command line runs with no client: `functions try` and `run`. Both read a given file as untrusted, connect only
// the servers whose tools the code names as literals, start no login and run through `runCode` with no person to ask. A tool that the
// code does not name is refused at the call, and without `writes` so is a tool that its server does not mark read-only.

import fs from 'node:fs'
import path from 'node:path'
import { functionsInView, modelConfig, realKey, type Virtual } from '../core/virtual.ts'
import { toolLines, type ServerState, type SettledState, type ToolHint } from '../core/catalog.ts'
import { loginReason, protocolOf, type Config, type ServerEntry, type ServerKey } from '../core/config.ts'
import { usedFunctions, type SavedFunction } from '../core/functions.ts'
import { buildsNames, toolsNamed, writeTools } from '../core/functionstry.ts'
import { printableText } from '../core/policy.ts'
import { savedFiles, splitToolName, typoOf, type RunnerDone, type RunnerError } from '../core/protocol.ts'
import type { CallLog, RunEnding } from '../core/runlog.ts'
import type { Guard } from './childguard.ts'
import type { CheckIo } from './diagnose.ts'
import { connectAll, narrowDownstream } from './downstream.ts'
import { runCode, sessionKept, type RunResult } from './run.ts'
import { readFunctions } from './skills.ts'
import { loginFor } from './start.ts'
import { bindFromConfig, linkOf, type WorkspaceLink } from './workspace/bind.ts'

// O_NOFOLLOW makes the open of a link fail with ELOOP. Without it (Windows) a link is found by lstat before the open, as in the reader of
// the function folder (`readText` of skills.ts). The type and the size are checked on the open file, and the bytes are read from it, so a
// file that is swapped or grows after a check is never read in its place.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

/** A file that a command is given: a regular file (never a link) of at most `max` bytes, as bytes, or why not. */
export const readGiven = (
  file: string,
  max: number,
  what: string,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } => {
  const no = (why: string) => ({ ok: false as const, reason: `${what} ${printableText(file)} ${why}` })
  const link = 'is a link, and a link is not read'
  let fd: number | undefined
  try {
    if (fs.constants.O_NOFOLLOW === undefined && fs.lstatSync(file).isSymbolicLink()) return no(link)
    fd = fs.openSync(file, OPEN_FLAGS)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return no('is not a regular file')
    if (st.size > max) return no(`is ${st.size} bytes, more than ${max} bytes`)
    // At most max + 1 bytes, so a file that grew after the fstat shows as too long and is never read whole.
    const buffer = Buffer.alloc(max + 1)
    let length = 0
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (n === 0) break
      length += n
    }
    return length > max ? no(`is more than ${max} bytes`) : { ok: true, bytes: buffer.subarray(0, length) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return no('cannot be read: it does not exist')
    if (code === 'ELOOP') return no(link)
    // A folder fails the open on Windows (EISDIR or EPERM) before fstat can say what it is.
    if (code === 'EISDIR') return no('is not a regular file')
    return no('cannot be read')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** What the code of a program and of the saved functions that it uses says before any server is connected. */
export type Plan = {
  /** The tools that the code names as literals. */
  readonly tools: readonly string[]
  /** The servers of those tools that the config holds. */
  readonly keys: readonly ServerKey[]
  /** The saved functions that the program uses, as a session resolves them. */
  readonly used: readonly string[]
  /** A name built at run time: in the function `name`, or in the program when it has none. */
  readonly built?: { readonly name?: string }
}

/**
 * The plan of `program`. The saved ones are the list that a session uses (`readFunctions`, the first file of a name), and a draft of
 * `drafts` wins by name, as `libOf` of the run does: one resolution, so the gate checks the function that runs.
 */
export const planOne = (program: string, config: Config, home: string, drafts: readonly SavedFunction[] = []): Plan => {
  const views = functionsInView(
    readFunctions(home, () => {}),
    config.virtual,
  )
  const saved = new Map<string, SavedFunction>(views.map(s => [s.name, s]))
  for (const draft of drafts) saved.set(draft.name, draft)
  const used = usedFunctions(program, saved).map(n => saved.get(n)!)
  const builder = used.find(u => buildsNames(u.code))
  const built = builder !== undefined ? { name: builder.name } : buildsNames(program) ? {} : undefined
  const tools = [...new Set([program, ...used.map(f => f.code)].flatMap(toolsNamed))]
  const keys = [...new Set(tools.flatMap(t => splitToolName(t)?.server ?? []))] as ServerKey[]
  return {
    tools,
    keys: keys.filter(k => config.servers.has(k)),
    used: used.map(f => f.name),
    ...(built !== undefined && { built }),
  }
}

/**
 * The refusal of the tools whose server the config does not hold, one line for each server, before any server is connected.
 * In a view, a server outside it gets the same text as a key that no config holds. Undefined when each server is there.
 */
export const missingServers = (
  tools: readonly string[],
  config: Config,
  file: string,
): { readonly lines: readonly string[]; readonly tools: readonly string[] } | undefined => {
  // A name with no server part is left to the check of the run, which says what is wrong with it.
  const missing = tools.filter(t => {
    const server = splitToolName(t)?.server
    return server !== undefined && !config.servers.has(server as ServerKey)
  })
  if (missing.length === 0) return undefined
  const lines = [...new Set(missing.map(t => splitToolName(t)!.server))].map(key => {
    const near = typoOf(key, [...config.servers.keys()])
    return `not run: no server ${printableText(key)} in ${printableText(path.resolve(file))}${near === undefined ? '' : ` (did you mean ${printableText(near)}?)`}. No server was connected and no call was made.`
  })
  return { lines, tools: missing }
}

/** Why the view leaves the function `fn` out, for the person who asked for it by name. Undefined when the view has it. */
export const leftOut = (fn: SavedFunction, view: Virtual | undefined, home: string): string | undefined => {
  let why: string | undefined
  const others = readFunctions(home, () => {}).filter(f => f.name !== fn.name)
  functionsInView([fn, ...others], view, (name, key, holder) => {
    if (name !== fn.name) return
    const who = holder === name ? 'it' : `lib.${holder}, which it uses,`
    why = `lib.${name} is left out of the virtual server ${view!.name}: ${who} names the server ${key}, which is outside it`
  })
  return why
}

export type OneShot = {
  /** The command as a person typed it, for the refusal texts: `functions try` or `run`. */
  readonly command: string
  readonly io: CheckIo
  /** The config with the server keys (of `narrowConfig` in a view). The program and `plan` use the names of `modelConfig`. */
  readonly config: Config
  /** The path of the config file. */
  readonly file: string
  readonly program: string
  readonly plan: Plan
  readonly drafts?: readonly SavedFunction[]
  readonly writes: boolean
  /** The line of a run that is not made because of tools that are not read-only. */
  readonly notRun: (tools: readonly string[]) => string
  /** The folder of saveFile for this run. */
  readonly filesDir: string
  /** Lets a result save its shape in the learned file. */
  readonly keepShapes: boolean
  /** Ends the run: the connects, the sandbox and the children. */
  readonly signal: AbortSignal
  readonly guard?: Guard
  readonly log: (line: string) => void
}

export type Outcome =
  | { readonly kind: 'unreachable'; readonly key: ServerKey; readonly reason: string; readonly login?: string }
  | { readonly kind: 'writes'; readonly tools: readonly string[] }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'ran'
      readonly result: RunResult
      readonly calls: readonly CallLog[]
      readonly ending: RunEnding
      readonly value?: RunnerDone | RunnerError
      readonly seconds: number
    }

/**
 * Connects `servers` (by their keys) and waits until each one connected or failed, or the signal aborts. It answers to the names
 * of the view. The caller closes the result.
 */
const connectLive = async (
  o: OneShot,
  servers: ReadonlyMap<ServerKey, ServerEntry>,
  workspace: WorkspaceLink | undefined,
) => {
  const { io } = o
  const linked = connectAll(servers, io.version, () => {}, {
    home: io.home,
    login: loginFor(io.launch, o.file, io.env, io.platform, io.home),
    childStderr: () => {},
    unshown: `${o.command} does not show the error text of a server, because the text is untrusted`,
    // A connect is as a session does it: on `auto` a link probes, and a server in TOOLSCRIPT_LEGACY_SERVERS stays on the old protocol.
    protocol: key => protocolOf(o.config.protocol, key),
    ...(workspace !== undefined && { workspace }),
    ...(o.guard !== undefined && { guard: o.guard }),
  })
  const downstream = narrowDownstream(linked, o.config.virtual)
  const aborted = new Promise<void>(resolve => o.signal.addEventListener('abort', () => resolve(), { once: true }))
  for (;;) {
    const states = downstream.states()
    if (o.signal.aborted || states.every((s): s is SettledState => s.status === 'connected' || s.status === 'failed'))
      return { downstream, states }
    const waiting = states.filter(s => s.status === 'connecting').map(s => s.key)
    await Promise.race([downstream.retry(waiting, o.signal), aborted])
  }
}

/** Connects what the plan names and runs the program once. It closes all that it opened. */
export const runOne = async (o: OneShot): Promise<Outcome> => {
  const { io, config, plan } = o
  const seen = modelConfig(config)
  const servers = new Map(plan.keys.map(k => realKey(config.virtual, k)).map(k => [k, config.servers.get(k)!] as const))
  // The Workspace binds its root here as `tools` does: from the folder where this command runs.
  const needsWorkspace = [...servers.values()].some(s => s.kind === 'workspace')
  const binding = needsWorkspace ? await bindFromConfig(config, o.file, io) : undefined
  const live = await connectLive(o, servers, binding && linkOf(binding))
  try {
    if (o.signal.aborted) return { kind: 'aborted' }
    const failed = live.states.find(s => s.status === 'failed')
    if (failed?.status === 'failed') {
      const command = loginFor(io.launch, o.file, io.env, io.platform, io.home)(realKey(config.virtual, failed.key))
      return {
        kind: 'unreachable',
        key: failed.key,
        reason: failed.reason,
        ...(failed.reason.startsWith(loginReason(command)) && { login: command }),
      }
    }
    const marks = new Map(
      live.states
        .filter((s): s is Extract<ServerState, { status: 'connected' }> => s.status === 'connected')
        .flatMap(s => toolLines(s, seen.policy, seen.guards).map(l => [l.name, l.hint] as const)),
    )
    const blocked = writeTools(plan.tools, t => marks.get(t))
    if (blocked.length > 0 && !o.writes) return { kind: 'writes', tools: blocked }
    // The tools that the run may call: those that the code names as literals, and without writes only the read-only ones. A call of
    // any other tool, whatever built its name, is refused at the call, so a miss of the static check fails closed.
    const approved = new Set(plan.tools.filter(t => o.writes || !blocked.includes(t)))
    let calls: readonly CallLog[] = []
    let ending: RunEnding = 'refused'
    let value: RunnerDone | RunnerError | undefined
    const started = performance.now()
    const result = await runCode(
      {
        downstream: live.downstream,
        config: seen,
        kept: sessionKept(),
        written: new Map(),
        untrustedFiles: new Set(),
        saved: savedFiles(),
        shapes: new Map(),
        filesDir: o.filesDir,
        keepShapes: o.keepShapes,
        policyNote: '',
        // The command cannot ask a person: an ask rule, a tool that needs a person and a name built at run time refuse the run.
        ask: async () => 'unsupported',
        canAsk: () => false,
        signal: o.signal,
        log: o.log,
        home: io.home,
        ...(binding?.ok === true && { workspaceRoot: binding.bound.root }),
        ...(o.drafts !== undefined && { functions: o.drafts }),
        approvedTool: tool =>
          approved.has(tool)
            ? undefined
            : `not approved: ${printableText(tool)} is not a tool that the code names as a literal call${o.writes ? '' : ' and that its server marks read-only'}, so ${o.command} does not run it`,
        // Without writes, the mark is read again at each call, in the list that the dispatch uses: a tool that a relist added, or that
        // lost its read-only mark since the first list, is refused here even though the first list let it through.
        ...(!o.writes && {
          approvedLive: (tool: string, hint: ToolHint) => (hint === 'read-only' ? undefined : o.notRun([tool])),
        }),
        onRan: ran => {
          calls = ran.calls
          ending = ran.ending
          value = ran.outcome
        },
      },
      o.program,
    )
    return {
      kind: 'ran',
      result,
      calls,
      ending,
      ...(value !== undefined && { value }),
      seconds: (performance.now() - started) / 1000,
    }
  } finally {
    await live.downstream.close()
    if (binding?.ok === true) binding.bound.provider.close()
    await o.guard?.close()
  }
}
