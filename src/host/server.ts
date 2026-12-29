// The MCP server that a client starts: it lists the tools in SERVED and
// answers their calls. The schemas come from TOOLS as JSON Schema, so the
// handlers are set on a Server of the SDK: McpServer.registerTool
// takes only Zod schemas.
//
// `createHost` makes the state of the process one time (the kept results, the saveFile folder, the learned shapes, the policy
// and the runs in flight) and gives a factory of instances. `serveStdio` calls the factory for a probe and again for the
// connection (issue #154, PR 13), so an instance holds no state of its own: it builds a `HostServer` and sets its two handlers.

import {
  HostServer,
  ProtocolError,
  ProtocolErrorCode,
  inputRequired,
  onCallTool,
  onListTools,
  type CreateTaskResult,
  type CallExtra,
  type CallToolResult,
  type InputRequiredResult,
} from './sdk/server.ts'
import { onTasks } from './sdk/tasks.ts'
import { COMMAND_PAIR, FOLLOW_CAP_MS, MAX_FOLLOWS, PROMOTE_AFTER_MS, TASK_PAIR } from '../core/background.ts'
import { createTasks, supportsTasks, TASKS_EXTENSION, type AskForm } from './mcptasks.ts'
import type { SkillsServing } from './sdk/skills.ts'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  foundNames,
  inlineClient,
  namedServer,
  searchResult,
  shownShapes,
  shownStates,
  type InlineClient,
  type ServerState,
} from '../core/catalog.ts'
import { formatFunctions, functionsFor } from '../core/functions.ts'
import { aliasKey, policyOf, type Config, type ServerKey } from '../core/config.ts'
import { filesFolder } from '../core/paths.ts'
import {
  askText,
  declinedNote,
  keptPolicyNote,
  loosenText,
  onlyTightens,
  policyChange,
  samePolicy,
  stalePolicyNote,
  type Policy,
} from '../core/policy.ts'
import { errorText, inlineDescription, savedFiles, serverInstructions, type Written } from '../core/protocol.ts'
import {
  MAX_ROUNDS,
  answerOf,
  argsHash,
  nextRound,
  parseFields,
  policyHash,
  toolsHash,
  type StateKind,
  type StatePayload,
} from '../core/state.ts'
import { PROPOSING, SEARCH_LIMIT, SERVED, listedFor, parseInput, registration, type ServedName } from '../core/tools.ts'
import { functionsInView, viewHints, viewShapes } from '../core/virtual.ts'
import { WORKSPACE_KEY } from '../core/workspace.ts'
import type { Downstream } from './downstream.ts'
import { runCode, sessionKept, type Approval, type RunContext } from './run.ts'
import { createProgress, type RunProgress } from './progress.ts'
import { proposeHint } from './hintpending.ts'
import type { NativeTool, ViewTools } from './viewtools.ts'
import { INLINE_WAIT_MS, inlineFor } from './inline.ts'
import { SHAPES_WAIT_MS, loadShapes, removeOrphans, schemaHash, within } from './shapes.ts'
import { noteDropped, readFunctions, readHintFiles } from './skills.ts'
import type { SkillHintFile } from '../core/skills.ts'
import type { Roots } from './workspace/roots.ts'
import { createRootsRound } from './workspace/rootsround.ts'
import { createRootsState, processSealer, type Sealer } from './workspace/rootsstate.ts'

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], isError })

// A person can take a while to read the program in the prompt.
const ASK_TIMEOUT_MS = 10 * 60_000

/**
 * What a call reads of its request. `round` is the state of an approval that this request carries (opened, and used up), and
 * the flags of the stages that read it: a policy stage and a tools stage, in that order, share one request.
 */
type Extra = CallExtra & {
  readonly round: Round
  readonly progress?: RunProgress
  /** The saved functions of the run of a tool of a view. */
  readonly onlyFunctions?: ViewTools['functions']
  /** That run's program with no arguments, for the check before the run. */
  readonly checked?: string
}

type Round = {
  /** The hash of this call's tool name and arguments. */
  readonly args: string
  /** The opened payload of the approval state that the client echoed, if any. */
  readonly payload: StatePayload | undefined
  /** The round that a new prompt of this call gets, when no approval state was presented: 2 after a roots round, else 1. */
  readonly base: number
  /** True once a stage took the payload as its answer. */
  used: boolean
  /** True once the stage of the looser policy was reached in this request. */
  policySeen: boolean
}

/** The kind of the states of the approval in the sealer of the process, which the roots round shares. */
const APPROVAL = 'approval'

/** The answer that a bad state gets, the same for every reason (the text and data of the SDK). */
const invalidState = (): ProtocolError =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid or expired requestState', {
    reason: 'invalid_request_state',
  })

/** The answer that asks the person: one elicitation `approve` with an empty form, and the sealed state of the round. */
const approvalRequest = (message: string, requestState: string): InputRequiredResult =>
  inputRequired({
    inputRequests: { approve: inputRequired.elicit({ message, requestedSchema: { type: 'object', properties: {} } }) },
    requestState,
  })

/** Thrown by a stage of the approval when the person must be asked on a 2026-07-28 connection: the handler turns it into `input_required`. */
class NeedsInput extends Error {
  readonly kind: StateKind
  readonly prompt: string
  readonly round: number
  readonly tools: string
  readonly policy: string
  constructor(kind: StateKind, prompt: string, round: number, tools: string, policy: string) {
    super('the person must be asked')
    this.kind = kind
    this.prompt = prompt
    this.round = round
    this.tools = tools
    this.policy = policy
  }
}

/** What a stage of the approval is about: the looser policy that the file proposes, or the tools that a plan asks for. */
type Subject =
  | { readonly kind: 'policy'; readonly policy: Policy }
  | {
      readonly kind: 'tools'
      readonly tools: readonly string[]
      /** One entry for each saved function that the program uses, with the hash of its code: a function file that changed is asked again. */
      readonly lib?: readonly string[]
      readonly policy: Policy
    }

type Context = {
  readonly aliases: Config['searchAliases']
  readonly downstream: Downstream
  /** The shapes that `search_tools` shows now: the session's, and the stored ones that match their tool's schema. */
  readonly shapes: (states: readonly ServerState[]) => Promise<ReadonlyMap<string, string>>
  readonly canAsk: () => boolean
  readonly run: (code: string, extra: Extra) => Promise<CallToolResult | CreateTaskResult>
  readonly extra: Extra
  /** A modern connection only: waits (bounded, once for the process) for a Workspace attempt that is still connecting. */
  readonly workspaceWait?: () => Promise<void>
  /** The saved-functions section of a search result for the found tool names and the query, or ''. Reads the function folder now. */
  readonly functions: (tools: readonly string[], query: string) => string
  /** The hint files that a result can show, read when a result needs them: the bundled ones and the person's own, at each search. */
  readonly hints: () => readonly SkillHintFile[]
}

const sha = (text: string): string => createHash('sha256').update(text).digest('base64url')

/**
 * True when the client capabilities of a request declare the form mode of elicitation: `form`, or an empty `elicitation` object (form is
 * the default mode in 2025-11-25 and 2026-07-28). `{ url: {} }` alone is not form, and nothing here asks in url mode.
 */
const formCapability = (capabilities: unknown): boolean => {
  if (typeof capabilities !== 'object' || capabilities === null) return false
  const elicitation = (capabilities as { elicitation?: unknown }).elicitation
  if (typeof elicitation !== 'object' || elicitation === null || Array.isArray(elicitation)) return false
  const modes = elicitation as { form?: unknown }
  return modes.form !== undefined || Object.keys(elicitation).length === 0
}

type Handler = (args: object, ctx: Context) => Promise<CallToolResult | CreateTaskResult>

// A cancelled search drops its wait. Other callers still share the connection and the Workspace bind.
const waitForSearch = async (wait: Promise<unknown>, signal: AbortSignal): Promise<void> => {
  signal.throwIfAborted()
  let stop!: () => void
  const aborted = new Promise<void>(resolve => {
    stop = resolve
  })
  signal.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([wait, aborted])
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

const HANDLERS: Record<ServedName, Handler> = {
  search_tools: async (args, { downstream, shapes, canAsk, workspaceWait, functions, hints, extra, aliases }) => {
    const { query, limit: asked } = parseInput('search_tools', args)
    const limit = Math.min(100, Math.max(1, asked || SEARCH_LIMIT))
    // Match the same key as the catalog, including case ambiguity. The roots round has already run.
    const initial = downstream.states()
    const key = namedServer(initial, query)
    const alias = !key && query.length <= 100 ? aliases?.get(aliasKey(query)) : undefined
    const named = alias ? initial.find(s => s.key === alias.server) : key
    if (alias && !named) return text('The server for this search alias is unavailable. Check the server configuration.')
    const signal = extra.signal
    if (named === undefined) {
      await waitForSearch(Promise.all([downstream.settled, workspaceWait?.()]), signal)
    } else if (named.status === 'connecting') {
      const wait = named.key === WORKSPACE_KEY && workspaceWait ? workspaceWait() : downstream.settledFor([named.key])
      await waitForSearch(wait, signal)
    }
    await downstream.retry(named ? [named.key] : undefined, signal, 'search')
    signal.throwIfAborted()
    // A server that is asleep shows its cached tools. Only this display reads them.
    const states = shownStates(downstream.states())
    const found = searchResult(states, query, limit, await shapes(states), canAsk(), hints, alias?.tool)
    const section = functions(foundNames(states, query, limit, alias?.tool), alias?.tool ?? query)
    // A server can send half a surrogate pair, and a client can refuse the whole reply for it.
    return text((section === '' ? found : `${found}\n\n${section}`).toWellFormed())
  },
  run_code: async (args, { run, extra }) => run(parseInput('run_code', args).code, extra),
}

const isServed = (name: string): name is ServedName => (SERVED as readonly string[]).includes(name)

/** The era of the connection that an instance serves: `legacy` is the 2025 protocol, `modern` is 2026-07-28. */
export type Era = 'legacy' | 'modern'

export type Host = {
  /**
   * A new instance for a connection of `era`. It builds a server and sets two handlers: no file is read, no child starts, no
   * timer or listener is made, and closing the instance stops no run and removes no file.
   */
  readonly make: (era: Era) => HostServer
  /** The folder of `saveFile` of this process. */
  readonly filesDir: string
  /** Kills the sandbox of each run in flight and waits until its exchange dir is gone. */
  readonly stopRuns: () => Promise<void>
}

/** What the caller hears of a modern connection. */
export type HostHooks = {
  /**
   * The roots of the Workspace (issue #154, P3-2). With them, a modern connection asks the client for its roots at the first call
   * (`input_required`) and the Workspace follows the answer. Without them, a modern connection has no Workspace.
   */
  readonly roots?: Pick<Roots, 'isSettled' | 'answer' | 'modern'>
  /** Skills for a modern instance (S2): attached to each one before it connects. Never to a legacy instance. Read at each `make`, so
   *  the start scan of the process has to be settled before a modern instance is made (`serveBoth`, `modernReady`). */
  readonly skills?: () => SkillsServing | undefined
  /**
   * True when a modern instance lists `add_hint`: the process has Skills on (`auto`, `TOOLSCRIPT_SKILLS` not 0), whether or not a skill
   * applies yet. A legacy instance never lists it, so its `tools/list` is the two tools of 1.0.5 byte for byte.
   */
  readonly proposals?: boolean
  /** The opt-in command owner with start_command and read_command_output. */
  readonly backgroundServer?: string
  /** In auto mode a command needs a compatible, permitted status reader on the same live server. */
  readonly backgroundAuto?: boolean
  /**
   * The opt-in follow of the background tasks of the built-in Workspace (issue #384), with no command server set. The
   * config names a background task for the session entry. The bind of a run decides whether the pair is there.
   */
  readonly workspaceFollow?: boolean
  /** The longest wait for a background command, in ms, from `TOOLSCRIPT_BACKGROUND_WAIT_MS`. Default: the cap. */
  readonly backgroundWaitMs?: number
  /** The threshold from the receipt, in ms, before the host can promote a working command to a task. */
  readonly backgroundPromoteMs?: number
  /** The configured trusted downstream server whose forms can suspend a modern run. */
  readonly taskInputServer?: string
  /** Tests only: the sealer of the states (its key and its clock). Default: the one of the process, which the roots round shares. */
  readonly sealer?: Sealer
  /** The id of the pending onboarding attempt (issue #216), read at the start: a run that holds its marker line gets it on its log line. */
  readonly attempt?: string
  /** The saved functions that the view offers as tools of their own, read at the start. */
  readonly viewTools?: ViewTools
  /** The tools up front for Claude Code and Codex (1.1.7). `TOOLSCRIPT_INLINE=0` turns it off. */
  readonly inline?: boolean
  /** Tests only: the bound in ms on the wait of a modern search for a Workspace bind that is still running. Default WORKSPACE_WAIT_MS. */
  readonly workspaceWaitMs?: number
}

/**
 * The longest wait of a modern search for the bind of the Workspace, counted from the roots round that settled the roots. The roots of a
 * modern connection settle in the retry of the first served call, which can come after the first wait of the downstream (FIRST_WAIT_MS,
 * 10 s): the bind and the in-memory connect then still have to run. Under FIRST_WAIT_MS, and it runs beside the first wait, so a search waits for the longer of the two and never their sum.
 */
export const WORKSPACE_WAIT_MS = 5_000

export type Served = {
  readonly server: HostServer
  /** Kills the sandbox of each run in flight and waits until its exchange dir is gone. */
  readonly stopRuns: () => Promise<void>
}

export const createHost = (
  downstream: Downstream,
  config: Config,
  configFile: string,
  version: string,
  log: (line: string) => void,
  /**
   * The session root of the built-in Workspace and the names of the tasks of its root entry, for the approval prompt
   * and the guard, when it is bound. It settles after the client roots (issue #150), so a run waits for it.
   */
  workspace?: Promise<
    | {
        readonly root: string
        readonly tasks: readonly string[]
        readonly background?: readonly string[] | undefined
        /** Ends one background task of the Workspace, with its process tree. Not a tool: only the host calls it. */
        readonly endTask?: (run: string) => void
      }
    | undefined
  >,
  /** True when the config part of the Workspace bind failed (`bindStep`): the instructions say it is not available. */
  workspaceDown = false,
  hooks: HostHooks = {},
): Host => {
  // One server process serves one client session: its kept results and its saveFile folder. All of it is made one time
  // here, whatever the number of instances that the factory makes.
  const kept = sessionKept()
  const written: Written = new Map()
  const untrustedFiles = new Set<string>()
  const saved = savedFiles()
  const home = os.homedir()
  const shapes = new Map<string, string>()
  // The shapes of earlier sessions load in the background: tools/list does not wait for them. A search waits.
  // The file keeps the server keys: a view reads the shapes of its servers by its own names.
  const stored = loadShapes(home, log).then(shapes => viewShapes(shapes, config.virtual))
  void removeOrphans(home)
  // A read that sticks costs a search at most SHAPES_WAIT_MS, and the search then shows no stored shape.
  const shownNow: Context['shapes'] = async states =>
    shownShapes(states, shapes, await within(stored, SHAPES_WAIT_MS, {}), schemaHash)
  const savedFunctions = () => functionsInView(readFunctions(home, log), config.virtual, noteDropped)
  // The saved functions are read at each search, not at the start: a missing folder costs one failed readdir.
  const functionsText: Context['functions'] = (tools, query) =>
    formatFunctions(functionsFor(savedFunctions(), tools, query), config.virtual?.name)
  // The hint files are read at each search that can show them, not at the start: the bundled ones once for the process.
  const hintFiles: Context['hints'] = () =>
    viewHints(
      readHintFiles({ home, bundledDir: fileURLToPath(new URL('../../hints', import.meta.url)), log }),
      config.virtual,
    )
  const filesDir = path.resolve(filesFolder(home), randomUUID())
  const stopping = new AbortController()
  const runs = new Set<Promise<unknown>>()
  // A client with Tasks can have a call moved to the background: by a command server, or by the Workspace.
  const followable = hooks.backgroundServer !== undefined || hooks.workspaceFollow === true
  const tasks = hooks.taskInputServer === undefined && !followable ? undefined : createTasks()
  // The runs that wait for a background command, in this process. Over MAX_FOLLOWS a run is not promoted.
  let follows = 0
  const takeFollow = (): (() => void) | undefined => {
    if (follows >= MAX_FOLLOWS) return undefined
    follows++
    let held = true
    return () => {
      if (!held) return
      held = false
      follows--
    }
  }

  // The policy is read again at each run, so an edit needs no restart. A
  // program can write the config through a tool that the policy allows, so a
  // looser policy applies only when the person approves it, or at a restart.
  // A config that does not read keeps the policy in force, and the result says so.
  // A policy that the person declined is not asked again until the file holds another one.
  let policy = config.policy
  let declined: Policy | undefined
  type Prompter = (extra: Extra, message: string, subject: Subject) => Promise<Approval | 'unanswered'>
  // `skip`: a looser policy whose prompt got no answer in this run. It is not asked a second time in the run.
  type Fresh = { readonly policy: Policy; readonly note: string; readonly unanswered?: Policy }
  const reload = async (extra: Extra, prompt: Prompter, skip?: Policy): Promise<Fresh> => {
    const read = await fs.promises.readFile(configFile, 'utf8').then(policyOf, err => ({
      ok: false as const,
      errors: [`cannot read the config: ${errorText(err)}`],
    }))
    if (!read.ok) {
      log(`the policy was not reloaded: ${read.errors.join('; ')}`)
      return { policy, note: stalePolicyNote(read.errors) }
    }
    if (declined !== undefined && samePolicy(declined, read.policy)) return { policy, note: declinedNote(configFile) }
    declined = undefined
    const change = policyChange(policy, read.policy)
    if (change === '') return { policy, note: '' }
    const note = policyChange(policy, read.policy, 'note')
    if (!onlyTightens(policy, read.policy, config.guards)) {
      if (skip !== undefined && samePolicy(skip, read.policy))
        return { policy, note: keptPolicyNote(configFile, note, 'decline'), unanswered: skip }
      // The prompt names every changed rule uncut. The log keeps the short form, and the note no text of the file.
      const answer = await prompt(
        extra,
        loosenText(configFile, policyChange(policy, read.policy, 'prompt'), read.policy),
        { kind: 'policy', policy: read.policy },
      )
      if (answer !== 'accept') {
        // Only an explicit decline stops the next prompts. A prompt with no answer is asked again at the next run.
        if (answer === 'decline') declined = read.policy
        const why =
          answer === 'decline'
            ? 'the person declined it'
            : answer === 'unanswered'
              ? 'the prompt got no answer'
              : 'restart toolscript-mcp to apply it'
        log(
          `the policy in ${configFile} was not applied, because it can let a tool run with less approval (${change}): ${why}`,
        )
        return {
          policy,
          note: keptPolicyNote(configFile, note, answer === 'unsupported' ? answer : 'decline'),
          ...(answer === 'unanswered' && { unanswered: read.policy }),
        }
      }
    }
    policy = read.policy
    log(`the policy changed: ${change}`)
    return { policy, note: `The policy changed: ${note}.` }
  }
  // One reload at a time: two runs never ask at once, and a run sees the answer to the prompt before it.
  let reloading: Promise<unknown> = Promise.resolve()
  const freshPolicy = (extra: Extra, prompt: Prompter, skip?: Policy): Promise<Fresh> => {
    const fresh = reloading.then(() => reload(extra, prompt, skip))
    reloading = fresh.catch(() => {})
    return fresh
  }

  // The states of the roots round and of the approval share one sealer: one key, made at process start and never written or logged
  // (a restart ends every open state), and one used-once table. The kinds differ by the kind in the sealed payload.
  const sealer = hooks.sealer ?? processSealer
  // The roots round of a modern connection: only when the config has the Workspace and the caller gave its roots.
  const rootsRound =
    config.workspace !== undefined && hooks.roots !== undefined
      ? createRootsRound({ roots: hooks.roots, log, state: createRootsState(sealer) })
      : undefined

  // One wait for the process: a Workspace attempt that still hangs after it is shown as connecting, and no later search waits for it.
  // Every search that comes while it runs awaits the same promise, so the wait is bounded and paid once.
  let workspaceWaiting: Promise<void> | undefined
  const waitWorkspace = async (): Promise<void> => {
    const key = WORKSPACE_KEY as ServerKey
    if (workspaceWaiting === undefined) {
      if (!downstream.states().some(s => s.key === key && s.status === 'connecting')) return
      workspaceWaiting = downstream.settledFor([key], hooks.workspaceWaitMs ?? WORKSPACE_WAIT_MS)
    }
    await workspaceWaiting
  }

  // The tools shown up front (1.1.7): computed at the first ask of a gated client, then the same bytes for the life of the
  // process, so the prompt cache of the client holds.
  const inlined = new Map<InlineClient, Promise<string>>()
  const inlineText = (client: InlineClient, view: Downstream, capabilities: unknown, base: string): Promise<string> => {
    const known = inlined.get(client)
    if (known !== undefined) return known
    // Each server counts in "k of n". The Workspace binds after the first call of a modern connection, and counts from the config.
    const waited = [...config.servers].flatMap(([key, entry]) =>
      entry.kind !== 'invalid' && entry.kind !== 'workspace' ? [key] : [],
    )
    const made = Promise.all([
      within(view.settledFor(waited), INLINE_WAIT_MS, undefined),
      within(stored, INLINE_WAIT_MS, {}),
    ])
      .then(([, shapesFile]) => {
        const from = {
          config,
          states: view.states(),
          policy,
          learned: shapes,
          stored: shapesFile,
          hints: hintFiles,
          functions: savedFunctions,
        }
        return inlineFor({ ...from, canAsk: formCapability(capabilities) }, client, base).text
      })
      .catch(err => {
        log(`the tools were not shown up front: ${errorText(err)}`)
        return ''
      })
    inlined.set(client, made)
    return made
  }

  const make = (era: Era): HostServer => {
    // A modern connection has the Workspace once the roots round of its first call settled: with the roots of its client, or with
    // none for a client that declares none. With no way to ask (no roots in the hooks) it has none: the roots/list request does
    // not exist in that era, and the bound root without them is wider than a client roots give. Its instructions say what they
    // say for a Workspace that is not available, and its tools are not listed or callable.
    const noWorkspace = era === 'modern' && config.workspace !== undefined && rootsRound === undefined
    const instructions = serverInstructions([...config.servers.keys()], config.bridges, workspaceDown || noWorkspace)
    const mcp = new HostServer(
      { name: 'toolscript-mcp', version },
      {
        // listChanged: as the capabilities that McpServer of the first SDK declared for its tools, and clients saw.
        capabilities: { tools: { listChanged: true } },
        instructions,
        // The legacy shim of the SDK never serves a request: the push prompt of a legacy connection is the one of today.
        inputRequired: { legacyShim: false },
      },
    )
    const view: Downstream = noWorkspace
      ? { ...downstream, states: () => downstream.states().filter(s => s.key !== WORKSPACE_KEY) }
      : downstream
    const gated = (name: unknown): InlineClient | undefined => (hooks.inline ? inlineClient(name) : undefined)
    mcp.instructionsFor = (name, capabilities) =>
      gated(name) !== 'instructions'
        ? undefined
        : inlineText('instructions', view, capabilities, instructions).then(tools =>
            tools === '' ? instructions : `${instructions}\n\n${tools}`,
          )
    // A legacy connection can be asked when its client declared the form capability at `initialize`. A modern request can be asked
    // when ITS OWN envelope declares it: a value of another request is never used, and the SDK throws on `elicitInput` in that
    // era, so the person is asked by `input_required` (below).
    const canAsk = (extra: Extra): boolean =>
      era === 'legacy'
        ? mcp.getClientCapabilities()?.elicitation?.form !== undefined
        : formCapability(extra.capabilities)
    // 'unanswered': the person dismissed the prompt, or it failed, timed out or was cancelled.
    const prompt: Prompter = async (extra, message, subject) => {
      if (!canAsk(extra)) return 'unsupported'
      if (era === 'modern') return modernStage(extra, message, subject)
      try {
        const r = await mcp.elicitInput(
          { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
          { signal: extra.signal, timeout: ASK_TIMEOUT_MS, relatedRequestId: extra.requestId },
        )
        return r.action === 'accept' ? 'accept' : r.action === 'decline' ? 'decline' : 'unanswered'
      } catch (err) {
        log(`the approval prompt failed: ${errorText(err)}`)
        return 'unanswered'
      }
    }
    const elicit = async (extra: Extra, message: string, subject: Subject): Promise<Approval> => {
      const answer = await prompt(extra, message, subject)
      return answer === 'unanswered' ? 'decline' : answer
    }
    // One stage of the approval on a modern connection: it uses the state of this request when that state is for this stage and
    // this subject, and else it asks the person (a `NeedsInput` that the handler turns into `input_required`). A plan that is
    // not the one of the state, or a policy that is not, gets a new round: nothing runs on an old answer.
    const modernStage = (extra: Extra, message: string, subject: Subject): Approval | 'unanswered' => {
      const { round } = extra
      const payload = round.payload
      const tools = toolsHash(sha, subject.kind === 'tools' ? [...subject.tools, ...(subject.lib ?? [])] : [])
      const policyH = policyHash(sha, subject.policy)
      if (subject.kind === 'policy') round.policySeen = true
      if (payload !== undefined && payload.k === subject.kind && payload.t === tools && payload.p === policyH) {
        round.used = true
        const answer = answerOf(extra.inputResponses)
        return answer === 'accept' ? 'accept' : answer === 'decline' ? 'decline' : 'unanswered'
      }
      // A state of the looser policy that no stage of this request used is not for this call.
      if (payload?.k === 'policy' && !round.used && subject.kind === 'tools' && !round.policySeen) throw invalidState()
      const number = payload === undefined ? round.base : nextRound(payload)
      if (number > MAX_ROUNDS) return 'unanswered'
      throw new NeedsInput(subject.kind, message, number, tools, policyH)
    }

    const runInline = async (
      code: string,
      extra: Extra,
      taskInput?: { readonly server: string; readonly ask: AskForm },
      taskSignal?: AbortSignal,
      background?: () => boolean,
    ): Promise<CallToolResult> => {
      const fresh = await freshPolicy(extra, prompt)
      let unanswered = fresh.unanswered
      // No run starts on a root wider than the effective one: the prompt and the guard use the settled root. A modern
      // connection waits for none: it has no Workspace.
      const bound = noWorkspace ? undefined : await workspace
      const workspaceRoot = bound?.root
      const workspaceTasks = bound?.tasks
      const workspaceBackground = bound?.background
      // The command owner of this run: the configured server, or the Workspace when its session entry has a background task.
      const owner =
        hooks.backgroundServer !== undefined
          ? { server: hooks.backgroundServer, pair: COMMAND_PAIR, auto: hooks.backgroundAuto === true }
          : hooks.workspaceFollow === true && workspaceBackground?.length && bound?.endTask !== undefined
            ? { server: WORKSPACE_KEY, pair: TASK_PAIR, auto: true, builtIn: true, end: bound.endTask }
            : undefined
      const stale = taskInput === undefined && background === undefined ? undefined : new AbortController()
      const currentPolicy = async (): Promise<boolean> => {
        // Do not resume a held request under a policy that changed while the person read the form.
        const read = await fs.promises.readFile(configFile, 'utf8').then(policyOf, () => undefined)
        const current = read?.ok === true && samePolicy(read.policy, fresh.policy) && samePolicy(policy, fresh.policy)
        if (!current && stale !== undefined) {
          log('a task did not resume: the policy changed or could not be read')
          stale.abort()
        }
        return current
      }
      const ctx: RunContext = {
        downstream: view,
        config: { ...config, policy: fresh.policy },
        kept,
        written,
        untrustedFiles,
        saved,
        shapes,
        filesDir,
        policyNote: fresh.note,
        hintFiles,
        ask: (needed, code, libs) =>
          elicit(
            extra,
            askText(
              needed,
              code,
              config.guards,
              {
                ...(workspaceRoot !== undefined && { root: workspaceRoot }),
                ...(workspaceTasks !== undefined && { tasks: workspaceTasks }),
                ...(workspaceBackground !== undefined && { background: workspaceBackground }),
              },
              libs,
            ),
            {
              kind: 'tools',
              tools: [...needed.ask, ...needed.interactive],
              lib: libs.map(f => `lib.${f.name}:${sha(f.code)}`),
              policy: fresh.policy,
            },
          ),
        canAsk: () => canAsk(extra),
        // A retry of a 2026-07-28 call reads the policy at its start; a legacy prompt is answered within the call.
        ...(era === 'legacy' && {
          reread: async () => {
            const now = await freshPolicy(extra, prompt, unanswered)
            unanswered = now.unanswered ?? unanswered
            return now
          },
        }),
        ...(extra.progress !== undefined && { progress: extra.progress }),
        signal: AbortSignal.any([
          extra.signal,
          stopping.signal,
          ...(taskSignal ? [taskSignal] : []),
          ...(stale ? [stale.signal] : []),
        ]),
        ...(background !== undefined &&
          owner !== undefined && {
            background: {
              ...owner,
              promote: background,
              currentPolicy,
              take: takeFollow,
              why: () =>
                taskSignal?.aborted !== true || stopping.signal.aborted
                  ? undefined
                  : taskSignal.reason === 'expired'
                    ? 'expired'
                    : 'cancelled',
              capMs: hooks.backgroundWaitMs ?? FOLLOW_CAP_MS,
              promoteAfterMs: hooks.backgroundPromoteMs ?? PROMOTE_AFTER_MS,
            },
          }),
        ...(taskInput !== undefined && { taskInput: { ...taskInput, currentPolicy } }),
        log,
        home,
        ...(workspaceRoot !== undefined && { workspaceRoot }),
        ...(extra.onlyFunctions !== undefined && { onlyFunctions: extra.onlyFunctions }),
        ...(extra.checked !== undefined && { checked: extra.checked }),
        ...(hooks.attempt !== undefined && { attempt: hooks.attempt }),
      }
      const running = runCode(ctx, code)
      runs.add(running)
      try {
        const r = await running
        const result = text(r.text, r.isError)
        return { ...result, content: [...result.content, ...r.images.map(i => ({ type: 'image' as const, ...i }))] }
      } finally {
        runs.delete(running)
      }
    }

    const inputServer = hooks.taskInputServer
    const modernTasks = era === 'modern' ? tasks : undefined
    if (modernTasks !== undefined) onTasks(mcp, TASKS_EXTENSION, supportsTasks, modernTasks)
    const run: Context['run'] = (code, extra) => {
      const forms = inputServer !== undefined && canAsk(extra)
      if (modernTasks === undefined || !supportsTasks(extra.capabilities) || (!forms && !followable))
        return runInline(code, extra)
      return modernTasks.run((ask: AskForm, signal, background) =>
        runInline(
          code,
          extra,
          forms ? { server: inputServer, ask } : undefined,
          signal,
          followable ? background : undefined,
        ),
      )
    }

    // Skills (S2) are for a modern connection only: a legacy instance has no `resources` and no extension, as 1.0.5.
    if (era === 'modern') hooks.skills?.()?.attach(mcp)
    // add_hint is for a modern connection of a process with Skills on: an approved hint reaches a model only as a skill.
    const proposing = era === 'modern' && hooks.proposals === true
    // Only a client that takes tasks can have a call moved to the background. Another gets the receipt and must not wait for a result.
    // The Workspace of a modern connection binds at the first call, after its roots, so the list goes by the config. The roots
    // of the client do not count: with none, the Workspace takes the bound root.
    const follows = (capabilities: unknown): boolean =>
      modernTasks !== undefined &&
      supportsTasks(capabilities) &&
      (hooks.backgroundServer !== undefined || hooks.workspaceFollow === true)
    onListTools(mcp, (capabilities, client) => {
      const tools = [
        ...listedFor(proposing).map(name => registration(name, follows(capabilities))),
        ...[...(hooks.viewTools?.tools.values() ?? [])].map(t => t.listed),
      ]
      if (gated(client) !== 'description') return { tools }
      const asked = era === 'legacy' ? mcp.getClientCapabilities() : capabilities
      return inlineText('description', view, asked, instructions).then(found => ({
        tools: tools.map(t =>
          t.name === 'run_code' ? { ...t, description: inlineDescription(t.description, found) } : t,
        ),
      }))
    })
    onCallTool(mcp, async (req, call): Promise<CallToolResult | InputRequiredResult | CreateTaskResult> => {
      const { name, arguments: args = {} } = req.params
      const hash = argsHash(sha, name, args)
      const native: NativeTool | undefined = hooks.viewTools?.tools.get(name)
      // A tool of a view is one run, as run_code is: the roots round, the approval and the progress are the same.
      const isRun = name === 'run_code' || native !== undefined
      // The state that a 2026-07-28 retry carries, and its kind in the sealer (a peek: nothing is used up yet). A state that is not a
      // whole sealed state of this process is refused whatever the call is: the same -32602 for every reason, one fixed word in the log.
      const presented = call.requestState
      const seen = presented === undefined ? undefined : sealer.peek(presented)
      if (era === 'modern' && presented !== undefined && seen === undefined) {
        log('a request state was refused: invalid')
        throw invalidState()
      }
      // The roots round comes before everything else of the call: no plan, no prompt, no sandbox, no run-log line. It uses a state of
      // its own kind. A state of the approval is not its own: it goes on once the roots are settled (the retry that comes after a
      // roots round), and it is refused, not used up, while they are not.
      if (era === 'modern' && rootsRound !== undefined && (isServed(name) || native !== undefined)) {
        const step = rootsRound.round(name, args, call)
        if (step.kind === 'refused') throw invalidState()
        if (step.kind === 'ask')
          return inputRequired({ inputRequests: { roots: inputRequired.listRoots() }, requestState: step.state })
      } else if (era === 'modern' && seen !== undefined && seen.kind !== APPROVAL) {
        // A state of the roots round on a connection that has no roots round.
        log('a request state was refused: kind')
        throw invalidState()
      }
      // The approval state: opened here, one time, and bound to this call to the byte (its tool name and its arguments). A state of
      // the approval is for a call that runs a program only.
      let payload: StatePayload | undefined
      if (era === 'modern' && seen?.kind === APPROVAL) {
        const opened = sealer.open(APPROVAL, presented!)
        payload = opened.ok ? parseFields(opened.fields) : undefined
        if (!opened.ok || payload === undefined || payload.a !== hash || !isRun) {
          log(
            `an approval state was refused: ${opened.ok ? (payload === undefined ? 'malformed' : 'program') : opened.reason}`,
          )
          throw invalidState()
        }
      }
      const round: Round = {
        args: hash,
        payload,
        base: seen !== undefined && seen.kind !== APPROVAL ? 2 : 1,
        used: false,
        policySeen: false,
      }
      const progress = isRun && call.sendProgress ? createProgress(call.sendProgress, call.signal) : undefined
      const extra: Extra = { ...call, round, ...(progress !== undefined && { progress }) }
      try {
        if (isServed(name))
          return await HANDLERS[name](args, {
            downstream: view,
            aliases: config.searchAliases,
            shapes: shownNow,
            functions: functionsText,
            hints: hintFiles,
            canAsk: () => canAsk(extra),
            run,
            extra,
            ...(era === 'modern' && rootsRound !== undefined && { workspaceWait: waitWorkspace }),
          })
        if (native !== undefined) {
          const made = await native.program(args)
          if (!made.ok) return text(made.reason, true)
          return await run(made.code, { ...extra, onlyFunctions: hooks.viewTools!.functions, checked: made.checked })
        }
        // A proposal writes one file under hints/pending/ and nothing else: no approval round, no roots round, no policy check,
        // and no server is started, woken or waited for.
        if (proposing && name === PROPOSING) {
          const r = await proposeHint(args, {
            home,
            keys: new Set(config.servers.keys()),
            states: view.states(),
            ...(config.virtual !== undefined && { view: config.virtual }),
            ...(downstream.unnarrowed !== undefined && { every: downstream.unnarrowed() }),
          })
          return text(r.text, r.isError)
        }
        return text(`Unknown tool: ${name}`, true)
      } catch (err) {
        if (!(err instanceof NeedsInput)) throw err
        // Nothing ran: no sandbox, no nested call and no run-log line came from this round.
        const fields = { s: err.kind, r: err.round, a: hash, t: err.tools, p: err.policy }
        return approvalRequest(err.prompt, sealer.seal(APPROVAL, fields))
      } finally {
        // A task can outlive the tools/call request that created it.
        progress?.close()
      }
    })
    return mcp
  }

  return {
    make,
    filesDir,
    stopRuns: async () => {
      tasks?.stop()
      stopping.abort()
      await Promise.allSettled(runs)
    },
  }
}

/** One instance of the legacy era, for a caller that connects it to a transport at once. */
export const createServer = (...args: Parameters<typeof createHost>): Served => {
  const host = createHost(...args)
  return { server: host.make('legacy'), stopRuns: host.stopRuns }
}
