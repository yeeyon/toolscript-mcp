// run_code: checks a program before it runs, asks the person for the tools
// that no policy rule allows, runs the program in the sandbox and answers its
// nested calls through the downstream clients. The exchange dir goes in every case.

import { callClientTool, isInputRequired, protocolOfClient } from './sdk/client.ts'
import { beginTiming } from './telemetry.ts'
import {
  acceptsReceipt,
  backgroundReport,
  hasReceiptKey,
  notFollowedLine,
  programNote,
  receiptOf,
  waitForExit,
  type NotFollowed,
  type Pair,
  type Status,
  type Waited,
} from '../core/background.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { formOf, type AskForm } from './mcptasks.ts'
import type { RunProgress } from './progress.ts'
import { PROTOCOL_CODES, protocolFailure, sdkErrorText } from './sdk/errors.ts'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { writeConfig } from './configfile.ts'
import fs from 'node:fs'
import { sameId } from './fileid.ts'
import path from 'node:path'
import {
  argSpec,
  catalogOf,
  interactiveTools,
  learnShape,
  listedNames,
  notConnected,
  toolLines,
  type DownstreamTool,
  type ServerState,
  type ToolHint,
} from '../core/catalog.ts'
import type { Config, ServerKey } from '../core/config.ts'
import {
  MAX_LIB_CHARS,
  failedFunctions,
  functionFixNudge,
  libTooLong,
  mentionsLib,
  reachesLib,
  unloadedStub,
  usedFunctions,
  type SavedFunction,
} from '../core/functions.ts'
import { guardFind, guardedList, resolveGuarded, type GuardForm } from '../core/guard.ts'
import { MAX_ROUNDS } from '../core/state.ts'
import {
  approvalNote,
  checkCall,
  deniedReport,
  guardedText,
  interactiveNote,
  planRun,
  refusedReport,
  samePolicy,
  type Asks,
  type UsedLib,
  type Guards,
  type Policy,
} from '../core/policy.ts'
import {
  MAX_FILE_SIZE,
  MAX_IMAGE_BYTES,
  MAX_SEEN,
  MAX_SHOWN_IMAGES,
  MAX_SHOWN_IMAGE_BYTES,
  SHOWN_IMAGE_TYPES,
  callKey,
  checkCalls,
  errorText,
  INPUT_REQUIRED_TEXT,
  fileNameError,
  fileText,
  formatOutcome,
  hiddenImagesNote,
  holdsImage,
  isCallable,
  isEmpty,
  learnedShape,
  keep,
  limiter,
  literalCalls,
  mcpReply,
  mentionedTools,
  missingGlobalNote,
  newKept,
  notListedText,
  problemReport,
  recallReply,
  recordWritten,
  returnedImages,
  runFiles,
  reserveSave,
  savedLine,
  shapeOf,
  shownText,
  renameTool,
  splitToolName,
  takeMessages,
  type CallRecord,
  type HiddenWhy,
  type Kept,
  type PendingFile,
  type Reply,
  type SavedFiles,
  type StoredShape,
  type RunnerDone,
  type RunnerError,
  type RunnerMessage,
  type Written,
  type WrittenFile,
} from '../core/protocol.ts'
import { failedCallHints, reachedFailure, type SkillHintFile } from '../core/skills.ts'
import {
  callDecision,
  changesText,
  classifyCallError,
  runLine,
  markView,
  runRecord,
  type CallClass,
  type CallDecision,
  type CallError,
  type BackgroundRecord,
  type CallLog,
  type FailedChange,
  type RunEnding,
} from '../core/runlog.ts'
import {
  mayFollow,
  serialStreak,
  usesResult,
  type SentCall,
  type SerialLimits,
  type TimedCall,
} from '../core/serial.ts'
import { SERVER_NAME } from '../core/tools.ts'
import { appliedChange, WORKSPACE_KEY, WORKSPACE_TOOLS, type AppliedChange } from '../core/workspace.ts'
import type { Downstream } from './downstream.ts'
import { RUNNER, launch, makeExchangeDir, removeExchangeDir, type Ending } from './launch.ts'
import { appendRunLog } from './runlog.ts'
import { hasMarker } from '../core/onboard.ts'
import { saveShapes, schemaHash } from './shapes.ts'
import { noteDropped, readFunctions } from './skills.ts'
import { functionsInView, inViewTool, realShapes } from '../core/virtual.ts'

// A random 9-digit start: above old one-based handles, and after a restart a stale
// handle rarely names a kept result. Each footer line prints it, so keep it short.
export const sessionKept = (): Kept => newKept(randomInt(100_000_000, 1_000_000_000))

const MAX_RESULT_CHARS = 20_000
// Nested calls of one run that wait for a reply at one time: a program that
// maps over hundreds of ids must not hit a server's rate limit at once.
const MAX_PARALLEL_CALLS = 8
// How long a run waits for calls still running after the sandbox ends. Then
// they are cancelled, so a call that hangs does not hold the result.
const SETTLE_MS = 1000
const MAX_READ_BYTES = 4 * 1024 * 1024
const MAX_STDERR_CHARS = 8000

// Observe an SDK exchange, not the time that a person spends answering an input request.
const callWithTiming = (...args: Parameters<typeof callClientTool>): ReturnType<typeof callClientTool> => {
  const finish = beginTiming('toolscript.tool.call')
  if (finish === undefined) return callClientTool(...args)
  try {
    const result = callClientTool(...args)
    void result.then(
      r => finish(isInputRequired(r) ? 'input_required' : r.isError === true ? 'error' : 'ok'),
      () => finish(args[2]?.signal?.aborted ? 'cancelled' : 'error'),
    )
    return result
  } catch (error) {
    finish('error')
    throw error
  }
}

/** What the person said to the tools that need approval before a run. */
export type Approval = 'accept' | 'decline' | 'unsupported'

/** What one run needs from the server around it. */
export type RunContext = {
  readonly downstream: Downstream
  readonly config: Config
  /** Only active while the original tools/call request with a progress token is open. */
  readonly progress?: RunProgress
  /** The results kept for recall(n), for the whole session. */
  readonly kept: Kept
  /** The attachment files that the calls of this session wrote. */
  readonly written: Written
  /**
   * The names, in lower case, of the files in `filesDir` that can hold
   * untrusted content: the attachments of an untrusted result, and each file
   * that saveFile wrote after its run read untrusted content.
   */
  readonly untrustedFiles: Set<string>
  /** The names and sizes of the files that saveFile wrote in the session, with its caps. */
  readonly saved: SavedFiles
  /** The shape of each tool's result, by tool name, for search_tools. */
  readonly shapes: Map<string, string>
  /** The folder of saveFile in this session, as an absolute path. */
  readonly filesDir: string
  /**
   * The note about the policy that the server read for this run, or ''. It
   * holds no text of the config, so it comes last, after the wrapper of an
   * untrusted run: what it asks for, only the person can do.
   */
  readonly policyNote: string
  /**
   * The hint files, read only after a run with a call that reached its server and failed (issue #367): `failedCallHints` puts the
   * hints of that server after the footer. Absent in `functions try`, which shows no hint.
   */
  readonly hintFiles?: () => readonly SkillHintFile[]
  /** Asks the person to approve the tools for one run. `libs`: the saved functions that the program uses, with their code. */
  readonly ask: (needed: Asks, code: string, libs: readonly UsedLib[]) => Promise<Approval>
  /**
   * The policy that stands now, read after the person accepted a prompt: a run whose policy is another one is checked again
   * under it. Set where the prompt is answered within the call, on a legacy connection.
   */
  readonly reread?: () => Promise<{ readonly policy: Policy; readonly note: string }>
  /** True when the client can show an approval prompt. */
  readonly canAsk: () => boolean
  /** The opt-in follow of a background command (issue #91): only on a run that a modern client with Tasks made. */
  readonly background?: {
    readonly auto?: boolean
    readonly server: string
    /** The start and the reader of the owner, and the shape of its receipt. */
    readonly pair: Pair
    /**
     * The owner is the built-in Workspace, whose receipt and status the host makes itself. Each of its results is untrusted
     * content, so only content of another source stops the follow.
     */
    readonly builtIn?: boolean
    /** Ends the command of a receipt when the client cancels its task. Absent: a cancel ends only the follow. */
    readonly end?: (receipt: string) => void
    /** Turns the run into a task. False when no task can be made. */
    readonly promote: () => boolean
    readonly currentPolicy: () => Promise<boolean>
    /** A slot of the process-wide cap of follows, or undefined at the cap. The caller of `take` releases it. */
    readonly take: () => (() => void) | undefined
    /** Why the task's signal aborted, when the client cancelled it or its time to live ran out (not a shutdown or a policy change). */
    readonly why: () => 'cancelled' | 'expired' | undefined
    /** The longest wait from the receipt, in ms. */
    readonly capMs: number
    /** The age of the receipt, in ms, before a working command can become a task. */
    readonly promoteAfterMs: number
  }
  /** Opt-in form relay for one trusted downstream server. */
  readonly taskInput?: {
    readonly server: string
    readonly ask: AskForm
    readonly currentPolicy: () => Promise<boolean>
  }
  /** Aborts when the server shuts down or the client cancels the call: the sandbox is killed. */
  readonly signal: AbortSignal
  readonly log: (line: string) => void
  /** HOME, where the run log and the learned shapes file go. */
  readonly home: string
  /** The project root, for the project hint folder and relative paths: the cwd of the server. Tests set it. */
  readonly project?: string
  /** The session root of the built-in Workspace: the guard reads each path of a Workspace call from it. */
  readonly workspaceRoot?: string
  /** The id of the pending onboarding attempt (issue #216): a program that holds its marker line gets it on its log line. */
  readonly attempt?: string
  /**
   * Functions that a program can call as `lib.<name>` besides the ones in the function folder, and over them by name: a draft that
   * `toolscript-mcp functions try` runs from a file. They are checked and run as any saved function and grant nothing.
   */
  readonly functions?: readonly SavedFunction[]
  /** The only saved functions of this run, when set: the ones that a tool of a view listed. No folder is read. */
  readonly onlyFunctions?: readonly SavedFunction[]
  /**
   * The program with no data in it, for a tool of a view: every check that reads code reads this text, and the sandbox runs
   * the whole program. Absent: the checks read the program.
   */
  readonly checked?: string
  /**
   * Limits the tools that the run may call: gives the reason that a call of `tool` is refused, or undefined to let the checks go on. It is
   * checked at each nested call, before the link and the policy, so it holds whatever built the name. Absent: no limit.
   */
  readonly approvedTool?: (tool: string) => string | undefined
  /**
   * Limits the tools of the run by what their server marks now: gives the reason that a call of `tool` is refused, or undefined. It is
   * checked at each nested call, after the link settled and the list was read again for a miss, with the mark of the tool in that same
   * list, so a tool that a relist added, or that lost its read-only mark, is judged as the dispatch sees it. Absent: no limit.
   */
  readonly approvedLive?: (tool: string, hint: ToolHint) => string | undefined
  /** False: the run saves no learned shape, as `run` of the command line, which changes no learned file. */
  readonly keepShapes?: boolean
  /** Called once per run with the nested calls, how the run ended and what the sandbox sent, for `functions try` and `run`. */
  readonly onRan?: (ran: {
    readonly calls: readonly CallLog[]
    readonly ending: RunEnding
    readonly outcome?: RunnerDone | RunnerError
  }) => void
  /** Tests only: lower limits of the note on calls that ran one after another, so a test stays short. */
  readonly serialLimits?: SerialLimits
}

/** An MCP image block: `data` is base64. */
export type ShownImage = { readonly data: string; readonly mimeType: string }

/** `images`: the image attachments that the program returned, read from their files. */
export type RunResult = { readonly text: string; readonly isError: boolean; readonly images: readonly ShownImage[] }

/** What the wait for a background command found. `refusal`: the first reader call that did not work, for the run log. */
type Followed = {
  readonly waited: Waited
  readonly reader: string
  readonly path: string
  readonly refusal?: CallLog
}

/** Set by `execute` when it holds a slot of the cap of follows: `attempt` releases it if the run throws. */
type Slot = { release?: () => void }

/** A result with what the run log needs to know about it. */
type Ran = {
  /** What the sandbox sent: the value or the error. */
  readonly outcome?: RunnerDone | RunnerError
  /** Present when the program started a background command that the host follows: the wait, run after the sandbox is gone. */
  readonly follow?: {
    readonly reader: string
    readonly key: string
    readonly path: string
    readonly run: () => Promise<Followed>
  }
  readonly downstreamBytes?: number
  readonly result: RunResult
  readonly ending: RunEnding
  readonly calls: readonly CallLog[]
  /** The Workspace changes that the run applied, for the run log. */
  readonly changes?: readonly AppliedChange[]
  /** The names of the saved functions that the run gave to the sandbox, for the run log. */
  readonly functions?: readonly string[]
}

/** `known`: the tool names of the catalog before the run. A server that closes during the run has none at its end. */
type Attempt = Ran & {
  readonly known: ReadonlySet<string>
  /** The policy of the run, when it is not the one that the run started with. */
  readonly policy?: Policy
}

const refused = (text: string, known: ReadonlySet<string>, calls: readonly CallLog[]): Attempt => ({
  result: { text, isError: true, images: [] },
  ending: 'refused',
  calls,
  known,
})

/** A call that a refused program names. It never started; `error` says why the policy or its server stops it. */
const notMade = ({ policy, guards, virtual }: Config, states: readonly ServerState[], tool: string): CallLog => {
  const target = splitToolName(tool)
  // A name outside the view is "no tool" to the model (issue #203): no rule speaks of it, in the log as in the answer.
  if (target !== undefined && !inViewTool(virtual, target.server, target.name))
    return { tool, decision: 'invalid', ms: 0, ok: false, error: 'invalid' }
  const server = target?.server
  const names = server === undefined ? undefined : listedNames(states, server)
  const checked = callDecision(policy, guards, new Set(), tool, interactiveTools(states))
  const decision = checked !== 'denied' && names !== undefined && !names.includes(tool) ? 'invalid' : checked
  return { tool, decision, ms: 0, ok: false, ...(decision === 'allow' ? {} : { error: decision }) }
}

/** The servers of `calls`, each one time. */
const serversOf = (calls: readonly { readonly tool: string }[]): ServerKey[] =>
  [...new Set(calls.flatMap(c => splitToolName(c.tool)?.server ?? []))] as ServerKey[]

/** One run_code call, and one line in the run log unless the config turns it off. */
export const runCode = async (ctx: RunContext, code: string): Promise<RunResult> => {
  const startedAt = performance.now()
  const {
    result: ordinary,
    ending,
    calls: ran,
    changes,
    functions,
    downstreamBytes,
    outcome,
    known: before,
    follow,
    policy: ranPolicy = ctx.config.policy,
  } = await attempt(ctx, code)
  let result = ordinary
  let calls = ran
  let background: BackgroundRecord | undefined
  if (follow !== undefined) {
    // A wait that threw is no verified exit. The reader and the path are those of the receipt, known before the wait.
    const followed = await follow.run().catch((): undefined => undefined)
    const shown: Waited = followed?.waited ?? { kind: 'stopped', reason: 'refused', ms: 0, reads: 0 }
    const report = backgroundReport({
      waited: shown,
      reader: follow.reader,
      key: follow.key,
      path: follow.path,
      nonce: randomBytes(16).toString('hex'),
    })
    // A verified exit is the answer, 0 or not, so it is no error: Claude Code shows an error result as "start_command failed",
    // and the model then starts the command again or re-reads the log. The result is an error only when no exit was verified.
    // The exit is the command's result whatever the program did after the receipt: a program that ended badly while it waited
    // gets a note and its own text, and the task is no error. Only an exit that was not verified is.
    // A task that its own time limit ended is a verified end too: it failed, as a command with a non-zero exit code did.
    const verified = shown.kind === 'exit' || shown.kind === 'timedOut'
    const note = verified && result.isError ? programNote(ending === 'timeout') : ''
    result = { ...result, text: [report, note, result.text].filter(t => t !== '').join('\n\n'), isError: !verified }
    if (followed?.refusal !== undefined) calls = [...calls, followed.refusal]
    background = {
      outcome: verified
        ? 'exit'
        : shown.kind === 'limit'
          ? 'limit'
          : shown.kind === 'aborted' && ctx.background?.why() !== undefined
            ? ctx.background.why()!
            : 'stopped',
      waitMs: shown.ms,
      reads: shown.reads,
    }
  }
  ctx.onRan?.({ calls, ending, ...(outcome !== undefined && { outcome }) })
  if (ctx.config.log) {
    const known = new Set([...before, ...catalogOf(ctx.downstream.states()).map(t => t.name)])
    const record = runRecord({
      now: new Date(),
      id: randomUUID(),
      ms: performance.now() - startedAt,
      ending,
      chars: result.text.length,
      // A follow adds a host report and private status reads. It has no comparable direct tool result.
      ...(follow === undefined &&
        downstreamBytes !== undefined &&
        ending === 'done' &&
        result.images.length === 0 && {
          gain: { downstreamBytes, returnedBytes: Buffer.byteLength(result.text) },
        }),
      // The log is the person's: it names each tool by the key of its server. A name that no server lists stays unwritten.
      calls: calls.map(c => ({
        ...markView(c, ranPolicy, ctx.config.guards),
        tool: known.has(c.tool) ? renameTool(ctx.config.guards.renamed, c.tool) : 'unknown',
      })),
      known: new Set([...known].map(t => renameTool(ctx.config.guards.renamed, t))),
      ...(changes !== undefined && { changes }),
      ...(functions !== undefined && { functions }),
      ...(background !== undefined && { background }),
      ...(ctx.attempt !== undefined && hasMarker(code, ctx.attempt) && { attempt: ctx.attempt }),
      ...(ctx.config.virtual !== undefined && { virtual: ctx.config.virtual.name }),
    })
    await appendRunLog(ctx.home, runLine(record), ctx.log)
  }
  return result
}

/**
 * The run itself. The check of names and the policy come first: a program
 * with a wrong name or a denied tool never starts a sandbox, and the approval
 * prompt comes before the run's timer starts.
 */
const attempt = async (ctx: RunContext, code: string, round = 1): Promise<Attempt> => {
  let note = ctx.policyNote
  const withNote = (text: string) => (note === '' ? text : `${text}\n\n${note}`)
  if (code.trim() === '') return refused(withNote('Error: code is empty.'), new Set(), [])
  // The folder of saved functions is read only for a program that names lib.<name>. Every check below reads the program and the
  // code of each function that it uses (and those use) alike: a function grants nothing, and a call in it is checked as one of the program.
  const checked = ctx.checked ?? code
  const lib = mentionsLib(checked) ? libOf(ctx, checked) : []
  // The prompt shows all the code that runs, so too much of it is refused before anything is asked.
  const libChars = lib.reduce((n, f) => n + f.code.length, 0)
  if (libChars > MAX_LIB_CHARS)
    return refused(
      withNote(
        libTooLong(
          lib.map(f => f.name),
          libChars,
        ),
      ),
      new Set(),
      [],
    )
  const sources: Source[] = [{ text: checked }, ...lib.map(f => ({ text: f.code, lib: f.name }))]
  const named = sources.flatMap(s => literalCalls(s.text).map(c => (s.lib === undefined ? c : { ...c, lib: s.lib })))
  const literal = named.filter(c => isCallable(c.tool, SERVER_NAME))
  // A program whose every `call` token is a call with a literal name of a server waits for those servers only. A
  // program with any other use of `call` or of `tools`, a name built at run time or no literal name waits for all of
  // them. The count reads the raw code, so a word in a string or comment costs only the fast path.
  const callCount = sources.reduce((n, s) => n + (s.text.match(/(?<![\w$.])call(?![\w$])/g) ?? []).length, 0)
  const usesTools = sources.some(s => /(?<![\w$.])tools(?![\w$])/.test(s.text))
  const fast =
    !usesTools &&
    literal.length > 0 &&
    literal.length === callCount &&
    literal.every(c => splitToolName(c.tool) !== undefined)
  await (fast ? ctx.downstream.settledFor(serversOf(literal)) : ctx.downstream.settled)
  const { policy, guards } = ctx.config
  const refuse = (text: string) => {
    const states = ctx.downstream.states()
    const known = new Set(catalogOf(states).map(t => t.name))
    return refused(
      withNote(text),
      known,
      named.map(c => notMade(ctx.config, states, c.tool)),
    )
  }
  // A name outside the view is not denied or asked: the check of names below calls it a name that no server lists.
  const seen = literal.filter(c => {
    const target = splitToolName(c.tool)
    return target === undefined || inViewTool(ctx.config.virtual, target.server, target.name)
  })
  // A denied name refuses the program before any traffic to its server.
  const denied = planRun(policy, guards, seen, new Set())
  if (denied.kind === 'refused') return refuse(deniedReport(denied.denied))
  // A failed server that the program names connects again before the check.
  await ctx.downstream.retry(serversOf(literal), ctx.signal)
  // A connected server can add a tool with no notification: a name that its list lacks lists it again.
  const missed = seen.filter(c => {
    const names = listedNames(ctx.downstream.states(), splitToolName(c.tool)?.server ?? '')
    return names !== undefined && !names.includes(c.tool)
  })
  await Promise.all(serversOf(missed).map(key => ctx.downstream.relist(key, ctx.signal)))
  const states = ctx.downstream.states()
  const specs = new Map(catalogOf(states).map(t => [t.name, argSpec(t.inputSchema)]))
  const known = new Set(specs.keys())
  const down = new Map<string, string>()
  for (const s of states) {
    const reason = notConnected(s)
    if (reason !== undefined) down.set(s.key, reason)
  }
  // Only the names of the program are checked for a wrong tool or argument. A function that names a removed tool must still be
  // read (`return lib.<name>.toString()`), which is how a failure is fixed: it fails when it runs, at the call, and the result
  // names it. A deny rule, an ask and the guard still apply to what a function names.
  const problems = checkCalls(
    literal.filter(c => c.lib === undefined),
    known,
    tool => specs.get(tool),
    {},
    down,
  )
  if (problems.length > 0) return refuse(problemReport(problems))

  // A name in a plain string that the program may pass to `call` by a variable is asked too, when a person can answer.
  const mentions = ctx.canAsk()
    ? [...new Set(sources.flatMap(s => mentionedTools(s.text, known)))].filter(t => isCallable(t, SERVER_NAME))
    : []
  const plan = planRun(policy, guards, seen, interactiveTools(states), mentions)
  if (plan.kind === 'refused') return refuse(deniedReport(plan.denied))
  if (plan.ask.length + plan.interactive.length > 0) {
    const answer = ctx.canAsk() ? await ctx.ask(plan, code, lib) : 'unsupported'
    if (answer !== 'accept') return refuse(refusedReport(plan, answer, guards))
    const fresh = await ctx.reread?.()
    // The reread speaks for the config as it stands now, also when the policy of the run is the same.
    note = fresh?.note || note
    if (fresh !== undefined && !samePolicy(policy, fresh.policy)) {
      if (round >= MAX_ROUNDS)
        return refuse(
          'Error: the program did not run, because the policy changed after each approval. No call was made. Run it again when the config stays as it is.',
        )
      const next = { ...ctx, config: { ...ctx.config, policy: fresh.policy }, policyNote: fresh.note }
      const ran = await attempt(next, code, round + 1)
      return { ...ran, policy: ran.policy ?? fresh.policy }
    }
  }
  if (ctx.signal.aborted) return refuse('Error: the server is shutting down. The program did not run.')
  const approved = new Set([...plan.ask, ...plan.interactive])
  const slot: Slot = {}
  let ran: Ran
  try {
    ran = await execute(ctx, code, approved, new Set([...literal.map(c => c.tool), ...mentions]), known, lib, slot)
  } catch (err) {
    slot.release?.()
    throw err
  }
  return { ...ran, result: { ...ran.result, text: withNote(ran.result.text) }, known }
}

/**
 * The saved functions that a failed run came from. A frame in the file of a function says so. An error that a call raised has no
 * frame of its own, so a function that names a tool whose call failed, when the program itself does not name it, counts too.
 */
const failedLibNames = (
  message: string,
  lib: readonly SavedFunction[],
  program: string,
  calls: readonly CallLog[],
): string[] => {
  const byFrame = failedFunctions(
    message,
    lib.map(f => f.name),
  )
  if (byFrame.length > 0) return byFrame
  const own = new Set(literalCalls(program).map(c => c.tool))
  const failed = new Set(calls.filter(c => !c.ok).map(c => c.tool))
  return lib.filter(f => literalCalls(f.code).some(c => failed.has(c.tool) && !own.has(c.tool))).map(f => f.name)
}

/** A text that the check of a run reads: the program, or the code of a saved function that it uses. */
type Source = { readonly text: string; readonly lib?: string }

const savedFunctions = (ctx: RunContext): Map<string, SavedFunction> => {
  const saved = ctx.onlyFunctions ?? functionsInView(readFunctions(ctx.home, ctx.log), ctx.config.virtual, noteDropped)
  const all = new Map(saved.map(f => [f.name, f]))
  for (const f of ctx.functions ?? []) all.set(f.name, f)
  return all
}

/** The saved functions that a program uses, and those that these use, by name: only they go to the sandbox. */
const libOf = (ctx: RunContext, code: string): SavedFunction[] => {
  const all = savedFunctions(ctx)
  return usedFunctions(code, all)
    .sort()
    .map(name => all.get(name)!)
}

/** True when `file` is inside `dir`. Both are real paths. */
const isInside = (file: string, dir: string): boolean => {
  const rel = path.relative(dir, file)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// saveFile writes only a plain file name in the session's folder. A write waits for the earlier writes of its name, in
// any case of letters. `abandoned`: the run no longer takes writes, so one that has not started is dropped. `readable`
// gets the name of each write that readFile can load.
const saveFile = async (
  dir: string,
  saved: SavedFiles,
  abandoned: () => boolean,
  readable: Set<string>,
  name: string,
  data: unknown,
): Promise<Reply> => {
  const problem = fileNameError(name)
  if (problem !== undefined) return { ok: false, error: problem }
  const text = fileText(name, data)
  if (text.length > MAX_FILE_SIZE)
    return { ok: false, error: `saveFile: ${text.length} characters is more than ${MAX_FILE_SIZE}; save less data` }
  const end = reserveSave(saved, name, text.length)
  if (typeof end === 'string') return { ok: false, error: end }
  return inTurn(saved, name.toLowerCase(), async (): Promise<Reply> => {
    let landed = false
    try {
      if (abandoned()) return { ok: false, error: `saveFile: the run ended before ${name} was written` }
      // Only the person can read the saved data: a program can save what its calls returned.
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
      const file = path.join(dir, name)
      const old = await fs.promises.lstat(file).catch(() => undefined)
      if (old !== undefined && !old.isFile()) return { ok: false, error: `saveFile: ${name} exists and is not a file` }
      // As for config files, publish a new private file by rename. Never open the old name for writing. On Windows a
      // program that holds the name open, also a readFile of this session, can block the rename for a moment.
      await writeConfig(file, text, true, true)
      landed = true
      if (Buffer.byteLength(text) > MAX_READ_BYTES) readable.delete(name)
      else readable.add(name)
      return { ok: true, value: file }
    } finally {
      end(landed)
    }
  })
}

/** Runs `op` after the writes of the name `key` that started before it. The entry goes when its chain is empty. */
const inTurn = <T>({ turns }: SavedFiles, key: string, op: () => Promise<T>): Promise<T> => {
  const done = (turns.get(key) ?? Promise.resolve()).then(op)
  const tail: Promise<void> = done
    .catch(() => {})
    .then(() => {
      if (turns.get(key) === tail) turns.delete(key)
    })
  turns.set(key, tail)
  return done
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

// The attachments of a tool result, as saveFile writes: only the person can
// read them. The program gets all of them or an error, so a failed write
// removes the files of the result that it wrote before, and the file that it
// was writing. EEXIST: that file was there before, so it stays.
const writeAttachments = async (dir: string, files: readonly PendingFile[], written: Written): Promise<void> => {
  if (files.length === 0) return
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  const done: { file: string; record: WrittenFile }[] = []
  try {
    for (const { file, data, mimeType } of files) {
      const bytes = Buffer.from(data, 'base64')
      await fs.promises.writeFile(file, bytes, { mode: 0o600, flag: 'wx' }).catch(async (err: unknown) => {
        if ((err as { code?: unknown }).code !== 'EEXIST') await fs.promises.rm(file, { force: true }).catch(() => {})
        throw err
      })
      done.push({ file, record: { mimeType, bytes: bytes.length, sha256: sha256(bytes) } })
    }
  } catch (err) {
    await Promise.all(done.map(({ file }) => fs.promises.rm(file, { force: true }).catch(() => {})))
    throw err
  }
  for (const { file, record } of done) recordWritten(written, file, record)
}

/**
 * The image attachments that a program returned, read from their files, up
 * to the caps. Only a file that a call of this session wrote shows, with the
 * type of its block, while it holds the bytes that the call wrote. Any other
 * path is never looked up on the disk.
 */
const showImages = async (
  written: Written,
  returned: { files: readonly string[]; unsearched: boolean },
): Promise<{ images: ShownImage[]; note: string }> => {
  const images: ShownImage[] = []
  const hidden: { file: string; why: HiddenWhy }[] = []
  let total = 0
  const load = async (file: string): Promise<HiddenWhy | ShownImage> => {
    const record = written.get(file)
    if (record === undefined) return 'not-written'
    if (!SHOWN_IMAGE_TYPES.has(record.mimeType)) return 'type'
    if (record.bytes > MAX_IMAGE_BYTES) return 'size'
    if (images.length >= MAX_SHOWN_IMAGES) return 'count'
    if (total + record.bytes > MAX_SHOWN_IMAGE_BYTES) return 'total'
    const handle = await openRead(file)
    if (!handle) return 'unreadable'
    try {
      const stat = await handle.stat({ bigint: true })
      if (!stat.isFile()) return 'unreadable'
      if (fs.constants.O_NOFOLLOW === undefined) {
        const entry = await fs.promises.lstat(file, { bigint: true })
        if (!entry.isFile() || stat.ino === 0n || !sameId(stat, entry)) return 'unreadable'
      }
      if (stat.size !== BigInt(record.bytes)) return 'changed'
      const bytes = await readExactly(handle, record.bytes)
      if (!bytes || bytes.length !== record.bytes || sha256(bytes) !== record.sha256) return 'changed'
      if (!holdsImage(record.mimeType, bytes)) return 'not-image'
      total += bytes.length
      return { data: bytes.toString('base64'), mimeType: record.mimeType }
    } catch {
      return 'unreadable'
    } finally {
      await handle.close().catch(() => {})
    }
  }
  for (const file of returned.files) {
    const loaded = await load(file)
    if (typeof loaded === 'string') hidden.push({ file, why: loaded })
    else images.push(loaded)
  }
  return { images, note: hiddenImagesNote(hidden, returned.unsearched) }
}

/**
 * The bytes of an open file of `size` bytes, read in a loop until the end. Undefined when more than `size` bytes come:
 * the file grew after its stat.
 */
const readExactly = async (handle: fs.promises.FileHandle, size: number): Promise<Buffer | undefined> => {
  const buffer = Buffer.alloc(size + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return total > size ? undefined : buffer.subarray(0, total)
}

// Never wait for a FIFO writer. Refuse a link in the last component where the OS supports it.
const openRead = (file: string) =>
  fs.promises
    .open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
    .catch(() => undefined)

/** Most characters of the asked path that a refusal echoes, as the search echo of a long query. */
const ASKED_MAX = 200

// readFile reads only a file in the session's saveFile folder: a program can
// send what it reads to an MCP tool. The real paths stop a link out of the folder.
// With `encoding` 'base64' it gives the bytes of an attachment of a tool result of
// this session (a file in `written`) while the file still holds them, never a
// saveFile file. `untrusted`: the file is one of `untrustedFiles`.
const readFile = async (
  dir: string,
  asked: string,
  encoding: unknown,
  written: Written,
  untrustedFiles: ReadonlySet<string>,
  canRead: boolean,
): Promise<{ reply: Reply; untrusted: boolean }> => {
  const fail = (error: string) => ({ reply: { ok: false, error } as const, untrusted: false })
  if (encoding !== undefined && encoding !== 'base64') return fail('readFile: the encoding must be "base64" or absent')
  // One text for every refused path, so it tells a program nothing about the path. It names the next step.
  const next = canRead
    ? `, or read a file inside the Workspace root with mcp__${WORKSPACE_KEY}__${'read' satisfies keyof typeof WORKSPACE_TOOLS}`
    : ''
  const shown = asked.length > ASKED_MAX ? `${asked.slice(0, ASKED_MAX)}... (${asked.length} characters)` : asked
  const refusal = fail(
    `readFile: ${shown} is not a file from saveFile in this session. Put the text in the program as a string literal${next}`,
  )
  const [real, realDir] = await Promise.all([
    fs.promises.realpath(path.resolve(dir, asked)).catch(() => undefined),
    fs.promises.realpath(dir).catch(() => undefined),
  ])
  if (real === undefined || realDir === undefined || !isInside(real, realDir)) return refusal
  const handle = await openRead(real)
  if (handle === undefined) return refusal
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return refusal
    const name = path.relative(realDir, real)
    const untrusted = untrustedFiles.has(name.toLowerCase())
    const tooBig = fail(`readFile: ${shown} is ${stat.size} bytes, more than readFile loads`)
    if (encoding === undefined) {
      if (stat.size > MAX_READ_BYTES) return tooBig
      const text = await readExactly(handle, stat.size)
      return text === undefined ? refusal : { reply: { ok: true, value: text.toString('utf8') }, untrusted }
    }
    const record = written.get(path.join(dir, name))
    if (record === undefined)
      return fail(
        `readFile: ${shown} is not an attachment of a tool result in this session: "base64" reads only such a file`,
      )
    if (stat.size > MAX_READ_BYTES) return tooBig
    const changed = fail(`readFile: ${shown} no longer holds the bytes that the tool returned`)
    if (stat.size !== record.bytes) return changed
    // One read: the bytes that are hashed are the bytes that are encoded. saveFile can write over the file.
    const bytes = await readExactly(handle, stat.size)
    if (bytes === undefined || bytes.length !== record.bytes || sha256(bytes) !== record.sha256) return changed
    return { reply: { ok: true, value: bytes.toString('base64') }, untrusted }
  } catch {
    return refusal
  } finally {
    await handle.close().catch(() => {})
  }
}

const NO_RESOURCES: Reply = { ok: false, error: 'resources() and readResource() are not available in toolscript-mcp' }

// The runner reports its own time limit. With no message from it, a busy loop
// blocked its timer, and the CPU limit or the host kill timer ended it.
// `ulimit -t` sets the soft and the hard limit to one value, so Linux sends
// SIGKILL, not SIGXCPU. A SIGKILL that the run sent itself (an abort) is no limit.
// The CPU time of a run cannot reach the limit long before its wall time does,
// so an earlier signal came from outside (the OOM killer, kill -9).
const stoppedOutcome = (
  ending: Ending,
  limitSeconds: number,
  elapsedMs: number,
  aborted: boolean,
): RunnerError | undefined => {
  const past = `the program ran past the time limit of ${limitSeconds} s and was stopped`
  if (ending.kind === 'timeout') return { t: 'error', message: past, logs: [], timedOut: true }
  const nearLimit = elapsedMs >= CPU_LIMIT_SHARE * limitSeconds * 1000
  if (ending.kind === 'exit' && !aborted && nearLimit && (ending.signal === 'SIGXCPU' || ending.signal === 'SIGKILL'))
    return { t: 'error', message: `${past} (CPU limit)`, logs: [], timedOut: true }
  return undefined
}

const CPU_LIMIT_SHARE = 0.9

const endingText = (ending: Ending, node: string): string =>
  ending.kind === 'failed'
    ? `could not start the sandbox with Node ${node}: ${ending.error.message}`
    : ending.kind === 'exit'
      ? `the sandbox ended with ${ending.signal ?? `exit code ${ending.code}`}`
      : ''

/** `written`: the tool names that the program writes as strings. `known`: the tool names before the run. */
const execute = async (
  ctx: RunContext,
  code: string,
  approved: ReadonlySet<string>,
  written: ReadonlySet<string>,
  known: ReadonlySet<string>,
  lib: readonly SavedFunction[],
  slot: Slot,
): Promise<Ran> => {
  const { config, downstream, kept } = ctx
  // The Workspace is listed for this run, and its view has the read tool: readFile may name it.
  const canRead =
    config.servers.get(WORKSPACE_KEY as ServerKey)?.kind === 'workspace' &&
    ctx.workspaceRoot !== undefined &&
    inViewTool(config.virtual, WORKSPACE_KEY, 'read' satisfies keyof typeof WORKSPACE_TOOLS)
  const limitSeconds = config.sandbox.timeoutSeconds
  // A program that takes `lib` itself can reach a saved function that it does not name: each such one says so.
  const unloaded = [ctx.checked ?? code, ...lib.map(f => f.code)].some(reachesLib)
    ? [...savedFunctions(ctx).keys()].filter(name => !lib.some(f => f.name === name))
    : []
  const sandboxLib = [...lib.map(f => [f.name, f.code]), ...unloaded.map(name => [name, unloadedStub(name)])]
  const timeoutMs = limitSeconds * 1000
  const callSeconds = config.sandbox.callTimeoutSeconds
  const startedAt = performance.now()
  const xdir = await makeExchangeDir()

  const records = new Map<number, CallRecord>()
  const audits = new Map<number, CallLog>()
  let downstreamBytes = 0
  let measuredCalls = 0
  // Every call the program made, by id: one with no record at the end did not finish.
  const started = new Map<number, string>()
  const unapproved = new Set<string>()
  const needPerson = new Set<string>()
  // The decision of the last check of each call, by id: the run log records what let the call run or refused it.
  const decided = new Map<number, CallDecision>()
  // A server that connects again during the run lists its tools anew, maybe with a new mark.
  const interactiveNow = () => interactiveTools(downstream.states())
  // When each call was sent and answered, for the note on calls of one tool that ran one after another.
  const timed = new Map<number, TimedCall>()
  // The reply of a call that ran alone, until the next call is sent: only that call can follow it. So no call of a
  // Promise.all follows a call, and no call follows one of a Promise.all, as in a loop of batches.
  let lastReply: (SentCall & { call: TimedCall; json: string }) | undefined
  let inFlight = 0
  // The call sent when no other call was in flight, until the next call is sent.
  let alone: number | undefined
  const recalled: { ref: number; ageMs: number }[] = []
  let recalls = 0
  // The names that saveFile wrote in this run and that readFile can load, for the footer.
  const savedNames = new Set<string>()
  // Set before the program gets untrusted content, so a saveFile after it marks its file.
  let untrusted = false
  // Untrusted content of any source but a call of the built-in Workspace.
  let foreign = false
  // The shape that the session holds for each tool whose result worked in this run, for the shapes file.
  const learned = new Map<string, StoredShape>()
  const answers: Promise<void>[] = []
  // The changes of the built-in Workspace that this run applied, and the ones it asked for and did not get.
  const changes: AppliedChange[] = []
  const failedChanges: FailedChange[] = []
  const limit = limiter(MAX_PARALLEL_CALLS)
  const fileFor = runFiles(extension => path.join(ctx.filesDir, `${randomUUID()}${extension}`))
  // Cancels the nested calls still running after the settle wait.
  const cancel = new AbortController()
  // Set when the sandbox ends: a call still in the queue has no reader, so it does not start.
  let ended = false
  // The first valid receipt of a background command that the host follows, and why a later one is not (issue #91).
  let receipt: { readonly path: string; readonly at: number } | undefined
  let receiptSeen = false
  let notFollowed: NotFollowed | undefined
  // Set when the wait for running calls ends: a late reply has no reader and its folder is gone.
  let closed = false
  let outcome: RunnerDone | RunnerError | undefined
  let stderr = ''
  let ending: Ending | undefined
  // How long the sandbox ran, from its launch to its end.
  let ranMs = 0
  // Set by the run's own kill (an abort or a lost reply), so the ending is not read as the time limit.
  let killedByUs = false
  let kill = () => {}

  // A reply that cannot be written leaves the program waiting until the limit:
  // stop the sandbox at once. The catch also keeps the rejection handled.
  const answer = (task: Promise<void>, id: number): void => {
    answers.push(
      task.catch(err => {
        stderr += `\ncould not answer message ${id} of the program: ${errorText(err)}`
        kill()
      }),
    )
  }

  const reply = async (id: number, r: Reply | string): Promise<void> => {
    // A sandbox that ended or was cancelled reads no reply. Thousands of them would keep the file threads from the next run.
    if (ended || ctx.signal.aborted) return
    await fs.promises.writeFile(path.join(xdir, `r${id}.json`), typeof r === 'string' ? r : JSON.stringify(r))
  }

  // The guarded folders and their real paths, resolved at the first call with a path candidate: one time per run.
  const project = ctx.project ?? process.cwd()
  const guarded = guardedList(ctx.home, project)
  let forms: Promise<readonly GuardForm[]> | undefined
  const guardForms = () => (forms ??= resolveGuarded(guarded, fs.promises.realpath))

  // `error` is the short code for the run log: a message from a server can hold data.
  const callTool = async (
    id: number,
    tool: string,
    args: Record<string, unknown>,
    // The signal of a call that the host makes after the sandbox ended (the reader of a background command).
    after?: AbortSignal,
  ): Promise<Reply & { code?: CallError; cls?: CallClass; untrusted?: true; local?: true }> => {
    const target = isCallable(tool, SERVER_NAME) ? splitToolName(tool) : undefined
    if (target === undefined) {
      decided.set(id, 'invalid')
      return {
        ok: false,
        error: `only MCP tools (mcp__<server>__<tool>) can be called, not "${tool}"`,
        code: 'invalid',
      }
    }
    // A caller that limits the tools of a run (`functions try`) refuses any other tool here, before its server, however the name was built.
    const refusedTool = ctx.approvedTool?.(tool)
    if (refusedTool !== undefined) {
      decided.set(id, 'invalid')
      return { ok: false, error: refusedTool, code: 'invalid' }
    }
    const check = (interactive: ReadonlySet<string>): (Reply & { code: CallError }) | undefined => {
      const decision = callDecision(config.policy, config.guards, approved, tool, interactive)
      decided.set(id, decision)
      const result = checkCall(config.policy, config.guards, approved, tool, interactive)
      if (result.ok) return undefined
      if (result.needs === 'rule') unapproved.add(tool)
      if (result.needs === 'person') needPerson.add(tool)
      return { ok: false, error: result.error, code: decision }
    }
    // First the view (issue #203): a name outside it is a name that no server lists, so no rule and no guard speaks of it.
    const hidden = !inViewTool(config.virtual, target.server, target.name)
    // A denied name sends nothing to its server, not even a list for a miss.
    const denied =
      !hidden && callDecision(config.policy, config.guards, approved, tool, new Set()) === 'denied'
        ? check(new Set())
        : undefined
    if (denied !== undefined) return denied
    const server = target.server as ServerKey
    const sig = after ?? cancel.signal
    // The schema of the tool, if its server listed it: it decides which keys of the key path a refusal shows.
    const known = downstream.states().find(s => s.key === server)
    const listed = (tools: readonly DownstreamTool[]) =>
      listedNames([{ key: server, status: 'connected', tools }], server)!
    // A connected server has nothing to add to a name that the view excludes, so it gets no request for it.
    if (hidden && known?.status === 'connected') {
      decided.set(id, 'invalid')
      return { ok: false, error: notListedText(tool, server, listed(known.tools)), code: 'invalid' }
    }
    // A guarded folder in the arguments is refused under any rule or approval. The guard waits on the file system, so
    // it runs before the link and the policy check: no wait sits between that check and the call, and a mark that a
    // server adds during the wait is in the list that the check reads. The log keeps what the policy says of the tool.
    const entry = config.servers.get(server)
    const schema =
      known !== undefined && 'tools' in known ? known.tools.find(t => t.name === target.name)?.inputSchema : undefined
    const folder = hidden
      ? undefined
      : await guardFind(args, {
          home: ctx.home,
          schema,
          cwd:
            entry?.kind === 'stdio' && entry.cwd !== undefined
              ? entry.cwd
              : entry?.kind === 'workspace' && ctx.workspaceRoot !== undefined
                ? ctx.workspaceRoot
                : project,
          list: guarded,
          forms: guardForms,
          realpath: fs.promises.realpath,
          windows: process.platform === 'win32',
        })
    if (folder !== undefined) {
      decided.set(id, callDecision(config.policy, config.guards, approved, tool, interactiveNow()))
      return { ok: false, error: guardedText(tool, folder.label, folder.at, folder.lines), code: 'guarded' }
    }
    const fromUntrusted = (): { untrusted?: true } => (downstream.untrusted(server) ? { untrusted: true } : {})
    // The link comes with the list after the last change of the server, so the check sees each new mark.
    let link = await downstream.client(server, sig)
    // The server can have added the name with no notification, so a miss lists its tools again.
    if (link.ok && !hidden && !listed(link.tools).includes(tool)) {
      await downstream.relist(server, sig)
      link = await downstream.client(server, sig)
    }
    if (!link.ok) {
      decided.set(id, hidden ? 'invalid' : callDecision(config.policy, config.guards, approved, tool, interactiveNow()))
      return { ok: false, error: link.reason, code: 'no-server', ...fromUntrusted() }
    }
    // A name that the server does not list can never run: say so before the policy offers a rule for it.
    const names = listed(link.tools)
    if (hidden || !names.includes(tool)) {
      decided.set(id, 'invalid')
      return { ok: false, error: notListedText(tool, server, names), code: 'invalid' }
    }
    if (ctx.approvedLive !== undefined) {
      const live = toolLines({ key: server, status: 'connected', tools: link.tools }, config.policy, config.guards)
      const refusedLive = ctx.approvedLive(tool, live.find(l => l.name === tool)?.hint ?? '-')
      if (refusedLive !== undefined) {
        decided.set(id, 'invalid')
        return { ok: false, error: refusedLive, code: 'invalid' }
      }
    }
    const refused = check(interactiveTools([{ key: server, status: 'connected', tools: link.tools }]))
    if (refused !== undefined) return refused
    // A reconnect can outlast the sandbox: then the call has no reader and does not start.
    if (ended && after === undefined)
      return { ok: false, error: 'the program ended before the call started', code: 'cancelled' }
    // A signal that aborted during the waits above never fires its listener below: no call goes out after it.
    if (after?.aborted === true)
      return { ok: false, error: 'the wait ended before the call started', code: 'cancelled' }
    // The SDK keeps its abort listener after the answer and then sends a
    // cancel for a finished call: one signal per call, unlinked at the end.
    const own = new AbortController()
    const stop = () => own.abort()
    sig.addEventListener('abort', stop, { once: true })
    try {
      // At the timeout the SDK sends notifications/cancelled, so the server can stop the work.
      const definition = link.tools.find(t => t.name === target.name)
      const params = { name: target.name, arguments: args }
      const options = () => {
        // The SDK assigns a fresh token per exchange. No progress for a private status read or a resumed task.
        const onprogress = after === undefined ? ctx.progress?.listen(id, own.signal) : undefined
        return { timeout: callSeconds * 1000, signal: own.signal, ...(onprogress && { onprogress }) }
      }
      const relay =
        after === undefined &&
        ctx.taskInput?.server === server &&
        !fromUntrusted().untrusted &&
        !untrusted &&
        protocolOfClient(link.client) === 'modern'
          ? ctx.taskInput
          : undefined
      const scoped =
        relay === undefined
          ? params
          : { ...params, _meta: { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } } }
      let r = await callWithTiming(link.client, scoped, options(), definition)
      for (let round = 0; isInputRequired(r); round++) {
        const inputs = Object.entries(r.inputRequests ?? {})
        const entry = inputs[0]
        // The person reads the server key, as in the approval prompt: with twins, the view name does not say which one.
        const form = entry === undefined ? undefined : formOf(entry[1], config.guards.renamed?.get(server) ?? server)
        if (
          relay === undefined ||
          round >= 4 ||
          inputs.length !== 1 ||
          entry === undefined ||
          form === undefined ||
          typeof r.requestState !== 'string' ||
          r.requestState.length > 65_536
        )
          return { ok: false, error: INPUT_REQUIRED_TEXT, code: 'input-refused', ...fromUntrusted() }
        const requestState = r.requestState
        const response = await relay.ask(form, own.signal)
        if (response === undefined || own.signal.aborted || ended)
          return { ok: false, error: INPUT_REQUIRED_TEXT, code: 'input-refused', ...fromUntrusted() }
        const live = await downstream.client(server, own.signal)
        if (
          !live.ok ||
          live.client !== link.client ||
          !listed(live.tools).includes(tool) ||
          fromUntrusted().untrusted ||
          untrusted ||
          !(await relay.currentPolicy()) ||
          own.signal.aborted ||
          ended
        )
          return { ok: false, error: INPUT_REQUIRED_TEXT, code: 'input-refused', ...fromUntrusted() }
        const refusedAgain = check(interactiveTools([{ key: server, status: 'connected', tools: live.tools }]))
        if (refusedAgain !== undefined) return refusedAgain
        // Resume only the outstanding nested exchange. No preceding call or sandbox code is replayed.
        r = await callWithTiming(
          link.client,
          { ...scoped, requestState, inputResponses: { [entry[0]]: response } },
          options(),
          live.tools.find(t => t.name === target.name),
        )
      }
      // Count the text a direct client could display, before JSON parsing or removal of an untrusted wrapper.
      // A structured mirror adds no text. A non-text block leaves the whole run out of the comparison.
      if (config.log && after === undefined && Array.isArray(r.content) && r.content.length > 0) {
        let bytes = 0
        for (const block of r.content) {
          if (block?.type !== 'text' || typeof block.text !== 'string') {
            bytes = -1
            break
          }
          bytes += Buffer.byteLength(block.text)
        }
        if (bytes >= 0) {
          downstreamBytes += bytes
          measuredCalls++
        }
      }
      const { reply, files, ...mark } = mcpReply(
        {
          content: Array.isArray(r.content) ? r.content : [],
          isError: r.isError === true,
          structuredContent: r.structuredContent,
        },
        fileFor,
      )
      if (mark.untrusted === true) downstream.distrust(server)
      const fromServer = fromUntrusted()
      if (!reply.ok) {
        // A server can echo a token of its own in the text of a failed result too.
        const error = link.hide(reply.error)
        return { ...reply, error, code: 'tool-error', cls: classifyCallError(error), ...fromServer }
      }
      // After untrusted content, the program can have sent it to this tool, and the tool can send it back.
      if (fromServer.untrusted === true || untrusted)
        for (const { file } of files) ctx.untrustedFiles.add(path.basename(file).toLowerCase())
      const unwritten = await writeAttachments(ctx.filesDir, files, ctx.written).then(
        () => undefined,
        (err: unknown) => `could not write an attachment of ${tool}: ${errorText(err)}`,
      )
      return unwritten === undefined
        ? { ...reply, ...fromServer }
        : { ok: false, error: unwritten, code: 'failed', local: true }
    } catch (err) {
      // An abort at the end of the run is also a RequestTimeout to the SDK. The SDK's own timer puts the limit in
      // `data`. A server can send the same code for its own error (mcp-remote does, for a failed login): its text stays.
      const failure = protocolFailure(err)
      if (
        !own.signal.aborted &&
        failure?.code === PROTOCOL_CODES.RequestTimeout &&
        (failure.data as { timeout?: unknown } | undefined)?.timeout === callSeconds * 1000
      )
        return {
          ok: false,
          error: `${tool} did not answer within the call limit of ${callSeconds} s and was cancelled`,
          code: 'timeout',
        }
      // A server can echo a token of its own in an error, as an HTTP error body.
      const error = link.hide(sdkErrorText(err))
      return {
        ok: false,
        error,
        code: own.signal.aborted ? 'cancelled' : 'failed',
        ...(own.signal.aborted ? {} : { cls: classifyCallError(error, failure?.code) }),
        ...fromUntrusted(),
      }
    } finally {
      sig.removeEventListener('abort', stop)
    }
  }

  // A change of the built-in Workspace shows in the result and in the run log, also when the program returns nothing.
  // `failure`: the code of a call that failed. Only a reply of the provider counts, not a refusal of the policy.
  const inWorkspace = (tool: string): boolean => {
    const target = splitToolName(tool)
    return target !== undefined && config.servers.get(target.server as ServerKey)?.kind === 'workspace'
  }

  const noteChange = (tool: string, args: Record<string, unknown>, r: Reply, failure: CallError | undefined): void => {
    const target = splitToolName(tool)
    if (target === undefined || !inWorkspace(tool)) return
    if (target.name !== 'edit' && target.name !== 'write') return
    if (r.ok) {
      const change = appliedChange(r.value)
      if (change !== undefined) changes.push(change)
    } else if (failure === 'tool-error') {
      const code = /^([a-z-]+):/.exec(r.error)?.[1] ?? 'error'
      failedChanges.push({ tool: target.name, path: typeof args.path === 'string' ? args.path : '', code })
    }
  }

  // Calls of the built-in Workspace `list` and `search` that stopped early, for the footer. Only the provider of the
  // config counts, and only the boolean `true`: the footer is outside the wrapper of untrusted content.
  const cutCounts = {
    list: { cut: 0, total: 0, notStarted: 0, unreachable: 0 },
    search: { cut: 0, total: 0, notStarted: 0, unreachable: 0 },
  }
  const noteCut = (tool: string, r: Reply): void => {
    const target = splitToolName(tool)
    if (target === undefined || config.servers.get(target.server as ServerKey)?.kind !== 'workspace') return
    if (!r.ok || (target.name !== 'list' && target.name !== 'search')) return
    const count = cutCounts[target.name]
    count.total++
    if (typeof r.value !== 'object' || r.value === null) return
    const shown = r.value as { truncated?: unknown; notStarted?: unknown; includeUnreachable?: unknown }
    if (shown.includeUnreachable === true) count.unreachable++
    else if (shown.notStarted === true) count.notStarted++
    else if (shown.truncated === true) count.cut++
  }

  /** True when the run holds content that stops the follow of this owner. */
  const tainted = (adapter: NonNullable<RunContext['background']>): boolean => (adapter.builtIn ? foreign : untrusted)

  // Note the first valid receipt of the command owner (issue #91).
  // The program gets an ordinary reply. The host follows after the sandbox ends and promotes only if a slow command is still working.
  const noteReceipt = (tool: string, r: Reply): void => {
    const adapter = ctx.background
    if (adapter === undefined || tool !== `mcp__${adapter.server}__${adapter.pair.start}` || !r.ok) return
    // A view with no reader (issue #203): no follow, and no line that names the reader.
    if (!inViewTool(config.virtual, adapter.server, adapter.pair.read)) return
    if (adapter.auto) {
      // Never select a server by tool name or use the display-only list of a sleeping server.
      // Each actual read still goes through callTool with fresh permissions and path checks.
      const owner = downstream.states().find(s => s.key === adapter.server)
      if (owner?.status !== 'connected' || tainted(adapter)) return
      const reader = owner.tools.find(t => t.name === adapter.pair.read)
      if (!acceptsReceipt(reader?.inputSchema, adapter.pair.key)) return
      const name = `mcp__${adapter.server}__${adapter.pair.read}`
      if (!checkCall(config.policy, config.guards, approved, name, interactiveTools([owner])).ok) return
    }
    const path = receiptOf(r.value, adapter.pair.key)
    if (path === undefined) {
      if (hasReceiptKey(r.value, adapter.pair.key)) notFollowed ??= 'receipt'
      return
    }
    if (receiptSeen) {
      notFollowed ??= 'second'
      return
    }
    receiptSeen = true
    if (tainted(adapter)) {
      notFollowed = 'untrusted'
      return
    }
    const release = adapter.take()
    if (release === undefined) {
      notFollowed = 'busy'
      return
    }
    slot.release = release
    receipt = { path, at: performance.now() }
  }

  // The wait for the exit, after the sandbox is gone. Each reader call goes through the policy, the tool list and the path
  // guard like a sandbox call, with the one path of the receipt. One reused id keeps the host's reads out of the audit
  // (the run log counts them), and its negative number keeps them apart from the runner's ids.
  const FOLLOW_READ = -1
  const makeFollow = (): Ran['follow'] => {
    const adapter = ctx.background
    if (adapter === undefined || receipt === undefined) return undefined
    const { path: outputPath, at } = receipt
    const reader = `mcp__${adapter.server}__${adapter.pair.read}`
    const { key } = adapter.pair
    let refusal: CallLog | undefined
    // One timer for the whole wait: it aborts every read that is out at the cap. It is cleared when the wait ends.
    const cap = new AbortController()
    const read = async (): Promise<Status> => {
      if (!(await adapter.currentPolicy())) return { ok: false, reason: 'policy' }
      // The policy read is a wait: a cancel or the cap can come during it, and no call goes out after either.
      if (ctx.signal.aborted) return { ok: false, end: 'aborted' }
      const left = adapter.capMs - (performance.now() - at)
      if (left <= 0) return { ok: false, end: 'limit' }
      if (tainted(adapter)) return { ok: false, reason: 'content' }
      // One read cannot outlast the wait: the call limit can be longer than what is left of the cap.
      const readSignal = AbortSignal.any([ctx.signal, cap.signal])
      const began = performance.now()
      const r = await callTool(FOLLOW_READ, reader, { [key]: outputPath }, readSignal)
      if (!r.ok) {
        if (ctx.signal.aborted) return { ok: false, end: 'aborted' }
        if (readSignal.aborted) return { ok: false, end: 'limit' }
        refusal ??= {
          tool: reader,
          decision: decided.get(FOLLOW_READ) ?? 'invalid',
          ms: performance.now() - began,
          ok: false,
          error: r.code ?? 'failed',
        }
        return { ok: false, reason: 'refused' }
      }
      // A Workspace status is always untrusted text: the report puts its output in the wrapper, as for each owner.
      return r.untrusted === true && !adapter.builtIn
        ? { ok: false, reason: 'untrusted' }
        : { ok: true, value: r.value }
    }
    const run = async (): Promise<Followed> => {
      // The sandbox has exited. Keep the wait alive even when a pending reader has no event-loop handle.
      const timer = setTimeout(() => cap.abort(), Math.max(0, Math.ceil(adapter.capMs - (performance.now() - at))))
      try {
        const waited = await waitForExit({
          read,
          sleep: (ms, signal) =>
            delay(ms, undefined, { signal }).then(
              () => {},
              () => {},
            ),
          now: () => performance.now(),
          signal: ctx.signal,
          capMs: adapter.capMs,
          since: at,
          ownLimit: adapter.builtIn,
          promotion: { afterMs: adapter.promoteAfterMs, promote: adapter.promote },
        })
        return { waited, reader, path: outputPath, ...(refusal !== undefined && { refusal }) }
      } finally {
        // A cancel of the task ends the command too. The cap, an expiry and a shutdown end only the follow.
        if (adapter.why() === 'cancelled') adapter.end?.(outputPath)
        clearTimeout(timer)
        slot.release?.()
      }
    }
    return { reader, key, path: outputPath, run }
  }

  const unreached = new Set<number>()
  const answerCall = async (
    id: number,
    tool: string,
    args: Record<string, unknown>,
    sentKey: string | undefined,
  ): Promise<void> => {
    if (ended) return
    const began = performance.now()
    const { code: failure, cls, untrusted: fromTool, local, ...r } = await callTool(id, tool, args)
    // A failure to write an attachment is of this machine, not of the server: no hint helps with it.
    if (local === true) unreached.add(id)
    if (closed) return
    if (fromTool === true) {
      untrusted = true
      if (!inWorkspace(tool)) foreign = true
    }
    noteReceipt(tool, r)
    // A call that returns after untrusted content can hold it: the program can have sent it to the tool.
    const held = untrusted
    audits.set(id, {
      tool,
      decision: decided.get(id)!,
      ms: performance.now() - began,
      ok: r.ok,
      ...(r.ok ? {} : { error: failure ?? 'failed' }),
      ...(r.ok || cls === undefined ? {} : { class: cls }),
    })
    noteChange(tool, args, r, failure)
    noteCut(tool, r)
    // The call counts as finished before its reply is written: the runner can read the reply and send its next call
    // at once, and that call must find this one done. A throw here ends only this run, through `answer`.
    const key = sentKey ?? callKey(tool, args)
    const json = r.ok ? (JSON.stringify(r.value) ?? 'null') : ''
    const done = { ...timed.get(id)!, repliedAt: performance.now(), ok: r.ok, plain: decided.get(id) === 'allow' }
    inFlight--
    timed.set(id, done)
    lastReply = alone === id ? { call: done, args, key, json } : undefined
    await reply(id, r)
    // A repeat is a call equal to an earlier one that worked. A failed call is
    // not kept: a new call is the only way to retry it.
    const repeatOf = kept.seen.get(key)
    const ref = r.ok ? keep(kept, json, Date.now(), held) : undefined
    if (r.ok && repeatOf === undefined && kept.seen.size < MAX_SEEN) kept.seen.set(key, ref ?? 0)
    // The key names of untrusted content are its text: the footer and search_tools are outside the wrapper.
    if (r.ok && !held) {
      learnShape(ctx.shapes, tool, r.value)
      // The file gets the shape of this result alone, with the hash of the schema listed now. The session's own
      // shape can be an older one that an empty array kept, from before the schema changed.
      const shape = learnedShape(r.value)
      if (shape !== undefined && learned.get(tool)?.shape !== shape) {
        const listed = catalogOf(downstream.states()).find(t => t.name === tool)
        if (listed !== undefined) learned.set(tool, { shape, schema: schemaHash(listed.inputSchema) })
      }
    }
    records.set(id, {
      ref,
      tool,
      status: r.ok ? 'ok' : 'failed',
      chars: json.length,
      data: r.ok && !isEmpty(r.value),
      shape: r.ok ? shapeOf(r.value, !held) : undefined,
      repeatOf,
    })
  }

  // recall(n): a result this session kept, with no new call and no new check:
  // the policy allowed it when the call ran.
  const answerRecall = async (id: number, ref: number): Promise<void> => {
    recalls++
    const found = kept.results.get(ref)
    if (found?.untrusted === true) untrusted = foreign = true
    await reply(id, recallReply(kept, ref))
    if (found !== undefined) recalled.push({ ref, ageMs: Date.now() - found.at })
  }

  const answerLocal = async (id: number, op: () => Promise<Reply>): Promise<void> =>
    reply(id, await op().catch((err): Reply => ({ ok: false, error: errorText(err) })))

  // A write of saveFile that has not started is dropped once the run was cancelled, timed out or ended. After a normal
  // end of the program, the writes that it did not await still land within the settle time.
  const abandoned = (): boolean =>
    closed || ctx.signal.aborted || ending?.kind === 'timeout' || (outcome?.t === 'error' && outcome.timedOut === true)

  const dispatch = (m: RunnerMessage): void => {
    switch (m.t) {
      case 'call': {
        started.set(m.id, m.tool)
        // This runs in the stdout handler, where a throw stops the server. The stack of the runner gives out
        // before callKey's on deep arguments, but if callKey throws, answerCall builds the key where a throw
        // ends only this run, and the call gets no link.
        let key: string | undefined
        try {
          key = callKey(m.tool, m.args)
        } catch {
          key = undefined
        }
        const sent: TimedCall = { id: m.id, tool: m.tool, sentAt: performance.now(), ok: false, plain: false }
        const prev = lastReply
        lastReply = undefined
        alone = inFlight === 0 ? m.id : undefined
        inFlight++
        let follower = sent
        if (key !== undefined && prev !== undefined && mayFollow(prev.call, sent, ctx.serialLimits?.gapMs)) {
          ctx.serialLimits?.onScan?.(m.id, prev.json.length)
          follower = { ...sent, previous: { id: prev.call.id, usesResult: usesResult({ args: m.args, key }, prev) } }
        }
        timed.set(m.id, follower)
        const finishQueue = beginTiming('toolscript.call.queue')
        answer(
          limit(() => {
            finishQueue?.(ended ? 'cancelled' : 'ok')
            return answerCall(m.id, m.tool, m.args, key)
          }),
          m.id,
        )
        break
      }
      case 'recall':
        answer(answerRecall(m.id, m.ref), m.id)
        break
      case 'save':
        answer(
          answerLocal(m.id, async () => {
            // Marked before the write: the program can read the file as soon as it is there.
            if (untrusted) ctx.untrustedFiles.add(m.name.toLowerCase())
            return saveFile(ctx.filesDir, ctx.saved, abandoned, savedNames, m.name, m.data)
          }),
          m.id,
        )
        break
      case 'read':
        answer(
          answerLocal(m.id, async () => {
            const read = await readFile(ctx.filesDir, m.path, m.encoding, ctx.written, ctx.untrustedFiles, canRead)
            if (read.untrusted) untrusted = foreign = true
            return read.reply
          }),
          m.id,
        )
        break
      case 'resources':
      case 'resource':
        answer(
          answerLocal(m.id, async () => NO_RESOURCES),
          m.id,
        )
        break
      case 'done':
      case 'error':
        outcome = m
        break
      default:
        m satisfies never // a new kind needs a case here
    }
  }

  try {
    const launchedAt = performance.now()
    const sandbox = launch({
      node: config.sandbox.node,
      runner: RUNNER,
      xdir,
      timeoutMs,
      code,
      ...(sandboxLib.length > 0 && { lib: Object.fromEntries(sandboxLib) }),
    })
    kill = () => {
      killedByUs = true
      sandbox.child.kill('SIGKILL')
    }
    ctx.signal.addEventListener('abort', kill, { once: true })
    if (ctx.signal.aborted) kill()
    let buffer = ''
    sandbox.child.stdout.setEncoding('utf8')
    sandbox.child.stdout.on('data', (piece: string) => {
      const taken = takeMessages(buffer + piece)
      buffer = taken.rest
      for (const m of taken.messages) dispatch(m)
    })
    sandbox.child.stderr.setEncoding('utf8')
    sandbox.child.stderr.on('data', (piece: string) => (stderr = (stderr + piece).slice(-MAX_STDERR_CHARS)))
    ending = await sandbox.ended
    ranMs = performance.now() - launchedAt
    ctx.signal.removeEventListener('abort', kill)
    ended = true
    let timer: NodeJS.Timeout | undefined
    await Promise.race([Promise.allSettled(answers), new Promise(r => (timer = setTimeout(r, SETTLE_MS)))])
    clearTimeout(timer)
  } catch (err) {
    stderr += `\n${errorText(err)}`
  } finally {
    ended = true
    closed = true
    cancel.abort()
    await removeExchangeDir(xdir).catch(err => ctx.log(`cannot remove ${xdir}: ${errorText(err)}`))
  }

  // Trust the runner's own message: a run that ends at the limit can still have sent its result.
  if (outcome === undefined && ending !== undefined) {
    outcome = stoppedOutcome(ending, limitSeconds, ranMs, killedByUs)
    if (outcome === undefined) stderr = `${stderr}\n${endingText(ending, config.sandbox.node)}`
  }
  // A call can have its audit entry and no record: its reply was still being written at the end.
  for (const [id, tool] of started) {
    if (!records.has(id)) records.set(id, { tool, status: 'unfinished', chars: 0 })
    if (audits.has(id)) continue
    // A call still in the queue at the end was never checked.
    audits.set(id, {
      tool,
      decision: decided.get(id) ?? callDecision(config.policy, config.guards, approved, tool, interactiveNow()),
      ms: 0,
      ok: false,
      error: 'unfinished',
    })
  }
  // A program can build a tool name from untrusted text, and the footer is outside the wrapper. A server that closes
  // during the run lists no tools at its end, so the names before the run count too.
  const listed = untrusted ? new Set([...known, ...catalogOf(downstream.states()).map(t => t.name)]) : undefined
  const calls = [...records]
    .sort((a, b) => a[0] - b[0])
    .map(([, r]) => (listed === undefined || listed.has(r.tool) ? r : { ...r, tool: '(a name that no server lists)' }))
  // The walks of Workspace share the host's file threads (4 by default), so parallel calls do not take as long as
  // the slowest one: the note would send a program to Promise.all, and 8 searches each ran to the 10 s time limit.
  const streak = serialStreak(
    [...timed.values()].filter(c => !inWorkspace(c.tool)),
    ctx.serialLimits,
  )
  const serial =
    streak === undefined || listed === undefined || listed.has(streak.tool)
      ? streak
      : { calls: streak.calls, ms: streak.ms }

  // A result too large to show is kept whole, so the next program can page it.
  const returned = outcome?.t === 'done' ? outcome.value : undefined
  const isCut = returned !== undefined && shownText(returned).length > MAX_RESULT_CHARS
  const wholeRef = isCut ? keep(kept, returned, Date.now(), untrusted) : undefined
  // Image tokens are paid only for the images that the program returns.
  const shown = await showImages(
    ctx.written,
    returned === undefined ? { files: [], unsearched: false } : returnedImages(returned),
  )
  const notes = [
    approvalNote([...unapproved], ctx.canAsk(), false, ctx.config.guards, ctx.onlyFunctions !== undefined),
    interactiveNote([...needPerson], ctx.canAsk() ? { written, fixed: ctx.onlyFunctions !== undefined } : 'cannot-ask'),
    outcome?.t === 'error'
      ? functionFixNudge(
          failedLibNames(outcome.message, lib, ctx.checked ?? code, [...audits.values()]),
          ctx.onlyFunctions !== undefined,
        )
      : '',
    outcome?.t === 'error' ? missingGlobalNote(outcome.message) : '',
    notFollowed === undefined ? '' : notFollowedLine(notFollowed),
  ]
    .filter(n => n !== '')
    .join('\n\n')
  // The hint files are read only for a failed call that reached its server; a reader that throws costs the run no hint.
  const hints = (() => {
    const logged = [...audits].filter(([id]) => !unreached.has(id)).map(([, call]) => call)
    if (ctx.hintFiles === undefined || !logged.some(reachedFailure)) return ''
    try {
      return failedCallHints(ctx.hintFiles(), logged, catalogOf(downstream.states()))
    } catch (err) {
      ctx.log(`cannot read the hint files: ${errorText(err)}`)
      return ''
    }
  })()
  const text = formatOutcome(
    outcome,
    calls.length,
    stderr,
    MAX_RESULT_CHARS,
    {
      calls,
      recalls,
      recalled,
      wholeRef,
      serial,
      saved: savedLine([...savedNames], untrusted),
      ...(Object.values(cutCounts).some(c => c.cut + c.notStarted + c.unreachable > 0) && {
        cut: { list: cutCounts.list, search: cutCounts.search },
      }),
    },
    untrusted ? randomBytes(16).toString('hex') : undefined,
    shown.note,
    notes,
    changesText(changes, failedChanges),
    hints,
  )
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1)
  ctx.log(`run_code: ${calls.length} calls, ${seconds} s, ${outcome?.t ?? (ending?.kind || 'no ending')}`)
  // A run that read untrusted content at any point saves no shape, also from its calls before that content.
  if (!untrusted && learned.size > 0 && ctx.keepShapes !== false)
    await saveShapes(ctx.home, realShapes(learned, ctx.config.virtual), ctx.log)
  const result = { text, isError: outcome?.t !== 'done', images: shown.images }
  const follow = makeFollow()
  return {
    result,
    ...(follow !== undefined && { follow }),
    ending: endingOf(outcome, ctx.signal.aborted),
    ...(outcome !== undefined && { outcome }),
    ...(measuredCalls > 0 &&
      measuredCalls === calls.length &&
      recalls === 0 &&
      calls.every(c => c.status === 'ok') && { downstreamBytes }),
    calls: [...audits].sort((a, b) => a[0] - b[0]).map(([, c]) => c),
    changes,
    ...(lib.length > 0 && { functions: lib.map(f => f.name) }),
  }
}

const endingOf = (outcome: RunnerDone | RunnerError | undefined, aborted: boolean): RunEnding => {
  if (outcome?.t === 'done') return 'done'
  if (aborted) return 'cancelled'
  if (outcome === undefined) return 'failed'
  return outcome.timedOut === true ? 'timeout' : 'error'
}
