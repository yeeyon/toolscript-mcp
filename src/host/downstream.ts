// The connections to the downstream MCP servers of the config. All connect in
// parallel. A server that fails, whose connection closes, or whose HTTP
// session ends, is logged to stderr and kept as failed, and the others still
// work. A failed server connects again on next use (a search or a call), at
// most MAX_ATTEMPTS times in ATTEMPT_WINDOW_MS, and never after close. Every wait
// for a connect or a list ends at RETRY_WAIT_MS or at the abort of the caller's signal.
// A lazy server (issue #63, slice 5) with a cached tool list starts asleep, with no process. A nested call wakes it,
// and it sleeps again after the idle time with no open request. A wake waits up to CONNECT_TIMEOUT_MS.

import fs from 'node:fs'
import os from 'node:os'
import { IssuerMismatchError } from './sdk/auth.ts'
import {
  listenToolsChanged,
  listToolsPage,
  newClient,
  PROBE_MS,
  onToolListChanged,
  protocolOfClient,
  type HostClient,
} from './sdk/client.ts'
import { StreamableHTTPClientTransport } from './sdk/transport.ts'
import type { FetchLike, Transport } from './sdk/transport.ts'
import { notConnected, type DownstreamTool, type ServerState } from '../core/catalog.ts'
import { cachedTools, isLazy, sameTools, type ToolsCache } from '../core/lazy.ts'
import {
  childEnv,
  invalidReason,
  loginCommand,
  loginReason,
  NPX_LAUNCH,
  redact,
  type HttpServer,
  type InvalidServer,
  type Protocol,
  type ServerConfig,
  type ServerEntry,
  type ServerKey,
  type StdioServer,
} from '../core/config.ts'
import type { Bridges } from '../core/policy.ts'
import { inViewKey, viewKey, type ViewKey, type Virtual } from '../core/virtual.ts'
import { errorText } from '../core/protocol.ts'
import { httpStatus, isBoundElsewhere, probeCause, sdkErrorText, type ProbeCause } from './sdk/errors.ts'
import { metadataIssuerText } from '../core/issuer.ts'
import { classify, idleStateWord } from '../core/share.ts'
import { supportsTasks } from './mcptasks.ts'
import { BrokerError, BrokerTransport, entryOf } from './brokerlink.ts'
import { beginTiming } from './telemetry.ts'
import type { Guard } from './childguard.ts'
import { ChildTransport } from './childtransport.ts'
import {
  IssuerRefused,
  LoginNeeded,
  oauthProvider,
  REFRESH_TIMEOUT_MS,
  RefreshFailed,
  storeFile,
  type Provider,
} from './oauth.ts'
import { AwsCredentialsError, sigv4Fetch, stopCredentialReads } from './sigv4.ts'
import type { WorkspaceLink } from './workspace/bind.ts'

/** A server entry that starts: any entry but an invalid one. */
type Live = Exclude<ServerEntry, InvalidServer>

/** A `ttlMs` under this counts as this (decision 061). */
const MIN_TTL_MS = 5_000

/** The least time between two opens of the `subscriptions/listen` stream of a link. */
const STREAM_RETRY_MS = 60_000

/** The time that one server gets for its connect, and for its whole tool list. */
export const CONNECT_TIMEOUT_MS = 30_000

/** A tool list longer than this many pages is cut, so a server cannot page forever. */
const MAX_PAGES = 100

/**
 * The longest time after the start that a search, or a run that does not name
 * its servers, waits for servers still connecting. A run that names only some
 * servers waits for those only, with the same cap. Later waits end at once, so
 * a server that hangs costs this wait one time.
 */
export const FIRST_WAIT_MS = 10_000

/** The connect attempts of one server in any window of ATTEMPT_WINDOW_MS, the first connect included. */
const MAX_ATTEMPTS = 3
const ATTEMPT_WINDOW_MS = 60_000

/** A name that the list of a connected server lacks lists its tools again at most once in this time. */
const MISS_WAIT_MS = 10_000

/** The longest time that a search, a run or a call waits for a connect or a list. */
const RETRY_WAIT_MS = 5_000

/**
 * The least time from the start of one list of a server to the start of its next. So a server that says that its
 * tools change costs one list a second at most, and a call waits about one second for the list after a change.
 */
const LIST_FLOOR_MS = 1_000

/**
 * A server whose tools change more than MAX_CHANGES times in CHANGE_WINDOW_MS fails, and the cap of MAX_ATTEMPTS
 * takes over. Tools change at a deploy, a login or a config change, not ten times a minute.
 */
const MAX_CHANGES = 10
const CHANGE_WINDOW_MS = 60_000

/** Hides the secrets of one server, its OAuth tokens too, in the text of one of its errors. */
type Hide = (text: string) => string

/**
 * Ends the reason of a server whose text is untrusted, in place of the error text that the server or its child wrote.
 * The running server logs that text to its stderr.
 */
const UNSHOWN = 'Its error text is in the toolscript-mcp log only, because the text of this server is untrusted'

/** Ends the reason of a failed stdio child that wrote to stderr, in place of that text. */
const STDERR_UNSHOWN =
  'Its stderr is not shown here. To read it, run the command of the server in a terminal. When the client starts toolscript-mcp, its log also holds it'

/** The most characters of a line of other text on stdout that the log shows. */
const NOISE_SHOWN = 200

/** Ends the reason of a connect that ran out of time, for a child that wrote other text on stdout. */
const NOISY_HINT = '. It writes text on stdout that is no MCP message, and a server must write only MCP messages there'

/** An error whose text toolscript-mcp wrote: it holds no text of the server. */
class OwnError extends Error {}

/** The end of a wait: RETRY_WAIT_MS after its start, or the abort of the caller's signal, whichever comes first. */
type Deadline = { readonly at: number; readonly signal: AbortSignal | undefined }

const deadline = (signal?: AbortSignal, ms = RETRY_WAIT_MS): Deadline => ({ at: performance.now() + ms, signal })

const isPast = ({ at, signal }: Deadline): boolean => signal?.aborted === true || performance.now() >= at

/** Waits for `wait` until `end`. Never rejects. It removes its timer and its abort listener at the end. */
const within = async (wait: Promise<unknown>, end: Deadline): Promise<void> => {
  if (isPast(end)) return
  let stop = () => {}
  let timer: NodeJS.Timeout | undefined
  const out = new Promise<void>(resolve => {
    stop = resolve
    timer = setTimeout(resolve, end.at - performance.now())
  })
  end.signal?.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([wait.catch(() => {}), out])
  } finally {
    clearTimeout(timer)
    end.signal?.removeEventListener('abort', stop)
  }
}

/** The tool lists of one connected client. */
type Lists = {
  /** The newest list that ended. */
  readonly tools: () => readonly DownstreamTool[]
  /** The server says that its tools changed: list again, and each call waits for that list. */
  readonly changed: () => void
  /**
   * The list is stale (past its `ttlMs`): starts one list when none is in flight or waits for its floor, and returns at
   * once. No call waits for it. A list that fails and covers only staleness keeps the link and the held list.
   */
  readonly refresh: () => void
  /** A call names a tool that the list lacks: list again, and return the number of that list for `until`. */
  readonly miss: () => number
  /**
   * Waits until a list that covers ask `n` ends, the lists stop, or `end` comes. Without `n`, it waits for the
   * list after the last change. True when that list ended.
   */
  readonly until: (end: Deadline, n?: number) => Promise<boolean>
}

/**
 * The lists after the list at connect, which gave `first`. Each ask (a change, a miss or a stale refresh) takes the next number, and
 * a list covers each ask before its start. One list runs at a time, `floorMs` after the start of the one before. So a
 * storm or an endless stream of changes costs one list per `floorMs`. A list that fails, or more than MAX_CHANGES
 * lists for a change in CHANGE_WINDOW_MS, stops the lists and gives `stop` the reason, and the start of the reason
 * without the error text of the server when the reason holds such text. The exception is a list that covers only
 * `refresh` asks (staleness): when it fails, `soft` gets the error, the lists go on, and no call is touched.
 */
export const startLists = (
  first: readonly DownstreamTool[],
  list: () => Promise<DownstreamTool[]>,
  stop: (reason: string, hidden?: string) => void,
  floorMs: number,
  soft: (err: unknown) => void,
): Lists => {
  let tools = first
  let asked = 0
  let covered = 0
  let lastChange = 0
  // The newest ask of a change or a miss. A failed list fails the link while one is not covered by a list that ended;
  // otherwise it covered only staleness.
  let hard = 0
  let lastStart = performance.now()
  const changeStarts: number[] = []
  let running = false
  let stopped = false
  // The ask that the list in flight covers.
  let inFlight: number | undefined
  // Settles at the end of each list and when the lists stop, so each `until` looks again.
  let wake = () => {}
  let ended = new Promise<void>(resolve => (wake = resolve))
  const endList = () => {
    wake()
    ended = new Promise<void>(resolve => (wake = resolve))
  }
  const halt = (reason: string, hidden?: string) => {
    stopped = true
    stop(reason, hidden)
  }
  const run = async () => {
    running = true
    try {
      while (covered < asked && !stopped) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, lastStart + floorMs - performance.now())))
        const ask = asked
        lastStart = performance.now()
        inFlight = ask
        if (lastChange > covered) {
          while (changeStarts.length > 0 && lastStart - changeStarts[0]! >= CHANGE_WINDOW_MS) changeStarts.shift()
          if (changeStarts.length === MAX_CHANGES)
            return halt(`its tools changed more than ${MAX_CHANGES} times in ${CHANGE_WINDOW_MS / 1000} s`)
          changeStarts.push(lastStart)
        }
        tools = await list()
        covered = ask
        inFlight = undefined
        endList()
      }
    } catch (err) {
      if (hard > covered) halt(`could not list the tools again: ${sdkErrorText(err)}`, 'could not list the tools again')
      else {
        // Only staleness asked: the held list stays, and `soft` makes it count as fresh, so the next list comes later.
        covered = asked
        soft(err)
      }
    } finally {
      running = false
      inFlight = undefined
      endList()
    }
  }
  const ask = (isHard = true): number => {
    asked++
    if (isHard) hard = asked
    if (!running && !stopped) void run()
    return asked
  }
  const pending = (): number | undefined =>
    stopped ? undefined : (inFlight ?? (running && covered < asked ? asked : undefined))
  return {
    tools: () => tools,
    changed: () => void (lastChange = ask()),
    miss: ask,
    refresh: () => void (pending() ?? ask(false)),
    // The target is read at each look: a change that comes during the wait must be covered too.
    until: async (end, n) => {
      const target = () => n ?? lastChange
      while (covered < target() && !stopped && !isPast(end)) await within(ended, end)
      return covered >= target()
    },
  }
}

/**
 * One server: an attempt in progress, the client to call, or why it failed. `sealed` is the reason without the error
 * text of the server or its child, for a server whose text is untrusted.
 */
type Link =
  | { readonly status: 'connecting'; readonly done: Promise<void>; readonly since: number }
  | {
      readonly status: 'connected'
      readonly client: HostClient
      readonly hide: Hide
      readonly lists: Lists
      /** The protocol of the link, and the cause in fixed words when it ended on the old protocol after a probe (#154, PR 10). */
      readonly protocol: 'modern' | 'legacy'
      /** True when this link probed, or ended on the old protocol after a probe: only then do `doctor` and `tools` name its protocol. */
      readonly probed: boolean
      readonly fell?: ProbeCause
      /** The time after which a modern list is stale (its `ttlMs`, at least 5 s), or undefined for none. A call past it starts a refresh and does not wait. */
      readonly staleAt?: () => number | undefined
      /** Opens the `subscriptions/listen` stream of a modern link again, once a minute at most. */
      readonly ensureStream?: () => void
      /** Sets the idle clock of a lazy server back: a call that reaches the link is activity. */
      readonly touch?: () => void
    }
  /** A lazy server with no process. `stopping`: its last child is still ending, and a wake waits for that. */
  | { readonly status: 'asleep'; readonly tools: readonly DownstreamTool[]; readonly stopping?: Promise<void> }
  /** `final`: the bind of the built-in Workspace failed. It settles once at the start and never heals: no retry, no note. */
  | { readonly status: 'failed'; readonly reason: string; readonly sealed: string; readonly final?: true }

/** `tools`: the list after the last change of the server. */
export type Linked =
  | { readonly ok: true; readonly client: HostClient; readonly hide: Hide; readonly tools: readonly DownstreamTool[] }
  | { readonly ok: false; readonly reason: string }

export type Downstream = {
  /**
   * Settles when every server connected or failed, or FIRST_WAIT_MS after the
   * start, whichever comes first. Never rejects.
   */
  readonly settled: Promise<void>
  /**
   * Like `settled`, but for the servers in `keys` only: settles when the first connect attempt of each ended, or
   * FIRST_WAIT_MS after the start, the same cap. A key that is not a valid entry of the config (unknown, or with
   * config errors) makes it the full `settled`. After `settled`, it returns at once. Never rejects. With `waitMs`, the cap is a
   * timer of `waitMs` that starts now, so it still waits after the first wait of the process (the Workspace, which binds late).
   */
  settledFor(keys: readonly ServerKey[], waitMs?: number): Promise<void>
  /** The state of each server now, in config order. */
  states(): readonly ServerState[]
  /**
   * Connects again each failed server of `keys` (all when undefined) that the
   * cap allows, and waits up to RETRY_WAIT_MS or until `signal` aborts. With `keys` (a run), it also waits
   * for an attempt that another caller started, and for the list after the last change, so the run can use the
   * server. In search mode it skips lazy servers and waits only for attempts it started,
   * so a server that hangs in its connect does not slow each search. Never rejects.
   */
  retry(keys?: readonly ServerKey[], signal?: AbortSignal, mode?: 'search'): Promise<void>
  /**
   * The client of a server, for a nested call. A failed server connects again
   * first when the cap allows, and every caller waits for the same attempt. Then the call waits for the list after
   * the last change of the server. A list that does not come up to RETRY_WAIT_MS, or before `signal` aborts, fails
   * the call: an older list can lack a new mark. A list that is only stale (past its `ttlMs`) does not make the call
   * wait: the call gets the held list and starts one refresh in the background.
   */
  client(key: ServerKey, signal?: AbortSignal): Promise<Linked>
  /**
   * Lists the tools of a connected server again, for a name that its list lacks: at most once in MISS_WAIT_MS per
   * server. Waits for that list up to RETRY_WAIT_MS, or until `signal` aborts. Never rejects.
   */
  relist(key: ServerKey, signal?: AbortSignal): Promise<void>
  /**
   * True when the text of `key` is untrusted: its entry has `"untrusted": true`, or it returned a result in an
   * untrusted wrapper in this session. Each result of such a server counts as untrusted, also an error, and the
   * reason of its failed link holds no error text that the server or its child wrote. The log has that text.
   */
  untrusted(key: ServerKey): boolean
  /** Makes the text of `key` untrusted for the rest of the session. */
  distrust(key: ServerKey): void
  /** Closes every client, connected or still connecting, and so ends every stdio child. */
  close(): Promise<void>
}

/** The 400 texts of SDK servers, and of the SDK examples, for a session that the server does not know. */
const UNKNOWN_SESSION =
  /Server not initialized|Mcp-Session-Id header is required|No valid session ID|Session not found/i

/**
 * True for an error of an HTTP request that shows the session is gone: a
 * person must log in again, the
 * server cannot be reached, it answers 404 to a request with a session id, as
 * the spec says, or 400 with an SDK text for an unknown session. Any other 400
 * is an error of that request only, as from a gateway that rejects a payload.
 */
const endsSession = (err: unknown, hadSession: boolean): err is Error =>
  isOAuthStop(err) ||
  (err instanceof TypeError && err.message === 'fetch failed') ||
  (httpStatus(err) === 404 && hadSession) ||
  (httpStatus(err) === 400 && err instanceof Error && UNKNOWN_SESSION.test(err.message))

/**
 * True for an error of the SDK's OAuth flow that only a new login fixes. With OAuth, the SDK answers a 401 itself:
 * it refreshes the token and sends again, so a 401 that comes through is a server that still refuses the token. A
 * stored client of another authorization server needs a new registration, and only login registers.
 */
const needsLogin = (err: unknown): boolean => httpStatus(err) === 401 || isBoundElsewhere(err)

/** An error of the provider whose message is the reason to show: a login is needed, a refresh failed, or an issuer is refused. */
const isOAuthStop = (err: unknown): err is Error =>
  err instanceof LoginNeeded || err instanceof RefreshFailed || err instanceof IssuerRefused

/** The OAuth provider of an HTTP server, and the reason that its link shows when a person must log in. */
type Auth = { readonly provider: Provider; readonly reason: string }

/** The error of a call whose answer stream ended before the answer. */
const STREAM_CUT =
  'the connection ended before the answer. The call may have run, so toolscript-mcp did not send it again'

/**
 * The SDK HTTP client transport, which calls `onSessionEnd` before a request
 * that finds the session gone rejects. An error of the optional GET stream
 * rejects no request, so it never ends the session. A request whose answer
 * stream ends with no answer, and that the SDK does not resume, fails at once
 * and not at its time limit.
 */
class HttpTransport extends StreamableHTTPClientTransport {
  readonly #onSessionEnd: (err: Error) => void
  readonly #loginReason: string | undefined
  /** The AWS credentials of a SigV4 entry, to hide from the texts that reach the model and the log. */
  readonly secrets: () => readonly string[]

  constructor(
    server: HttpServer,
    onSessionEnd: (err: Error) => void,
    auth: Auth | undefined,
    signed = server.sigv4 && !auth
      ? sigv4Fetch({ url: server.url, sigv4: server.sigv4, headers: server.headers }, serverFetch(server))
      : undefined,
  ) {
    super(new URL(server.url), {
      fetch: auth ? auth.provider.fetch(serverFetch(server)) : (signed ?? serverFetch(server)),
      ...(auth && { authProvider: auth.provider }),
    })
    this.#onSessionEnd = onSessionEnd
    this.#loginReason = auth?.reason
    this.secrets = signed?.secrets ?? (() => [])
  }

  override async send(...[message, options]: Parameters<StreamableHTTPClientTransport['send']>): Promise<void> {
    const hadSession = this.sessionId !== undefined
    // The SDK calls this at the end of the stream, after it gave on each message of it, also when the answer was one of
    // them: the client drops a second answer. A caller with its own (`subscriptions/listen`) keeps it.
    const streamEnded = () => {
      for (const sent of [message].flat())
        if ('method' in sent && 'id' in sent)
          this.onmessage?.({ jsonrpc: '2.0', id: sent.id, error: { code: -32000, message: STREAM_CUT } })
    }
    try {
      await super.send(message, { onRequestStreamEnd: streamEnded, ...options })
    } catch (raw) {
      // The metadata of an authorization server that names another issuer: the SDK sends it no login and no token.
      const err =
        raw instanceof IssuerMismatchError && raw.kind === 'metadata'
          ? new IssuerRefused(metadataIssuerText(raw.expected ?? '', raw.received))
          : this.#loginReason !== undefined && needsLogin(raw)
            ? new LoginNeeded(this.#loginReason)
            : raw
      if (endsSession(err, hadSession)) this.#onSessionEnd(err)
      throw err
    }
  }
}

/**
 * fetch with the config headers on each request to the origin of the server only. The SDK sends its OAuth requests
 * through it too, and a header for the MCP server must never reach an authorization server. A request that `keeps`
 * names runs on the pool with the long idle time (`keptPool`): an `https:` one. A test names others.
 */
export const serverFetch = (server: HttpServer, keeps = isHttps): FetchLike => {
  const origin = new URL(server.url).origin
  return (url, init) => {
    const headers = new Headers(init?.headers)
    if (new URL(url).origin === origin)
      for (const [name, value] of Object.entries(server.headers)) headers.set(name, value)
    // The SDK gives one signal to every request of a transport, and fetch keeps a listener on it until the request is
    // garbage collected. A signal that follows it takes that listener, so many requests add no listener to it.
    const signal = init?.signal ? AbortSignal.any([init.signal]) : init?.signal
    const dispatcher = keeps(new URL(url)) ? keptPool() : undefined
    return fetch(url, { ...init, headers, signal, ...(dispatcher && { dispatcher }) })
  }
}

/**
 * An `http:` server is local or near, so a new connection costs it next to nothing, and it often closes an idle socket
 * after a few seconds with no `Keep-Alive` header (the race below). It stays on fetch's own pool.
 */
const isHttps = (url: URL): boolean => url.protocol === 'https:'

/**
 * How long a socket to an HTTPS server stays open with no request. fetch's own pool has 4 s, so most runs paid a new TCP
 * and TLS connection. Not longer: a proxy or a NAT that drops an idle socket with no word does so after 60 s or more.
 * A request that goes out in the same instant as the server closes the socket fails, and is never sent again. A server
 * that says `Keep-Alive: timeout=<s>` still sets its own time.
 */
const KEPT_IDLE_MS = 30_000

/** `dispatcher` of `fetch`, an option that Node adds to `RequestInit`. */
type Dispatcher = NonNullable<RequestInit['dispatcher']>

let kept: Dispatcher | undefined

/**
 * The pool of fetch with a longer idle time, one for the process. It is made of the class of fetch's own pool, so it
 * always matches the Node version. Undefined, so fetch runs on its own pool, when that class is not there or is not the
 * plain `Agent`: the pool of `NODE_USE_ENV_PROXY` has another class, and it keeps its own settings.
 */
const keptPool = (): Dispatcher | undefined => {
  if (kept) return kept
  // undici sets it when it loads, which `new Headers()` has done.
  const own = (globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')]
  const Pool = (own as { constructor?: new (options: object) => Dispatcher } | undefined)?.constructor
  if (Pool?.name !== 'Agent') return undefined
  try {
    kept = new Pool({ keepAliveTimeout: KEPT_IDLE_MS })
  } catch {
    // fetch runs on its own pool.
  }
  return kept
}

/**
 * The transport of one server, and the end of what its stdio child wrote to
 * stderr, as one line. The child's stderr also goes to `stderr`.
 */
const transportOf = (
  key: ServerKey,
  server: ServerConfig,
  onSessionEnd: (err: Error) => void,
  auth: Auth | undefined,
  stderr: (chunk: Buffer) => void,
  share: ShareOptions | undefined,
  guard: Guard | undefined,
): { transport: Transport; lastError: () => string; child?: ChildTransport } => {
  if (server.kind === 'http') return { transport: new HttpTransport(server, onSessionEnd, auth), lastError: () => '' }
  // With sharing on, a shared or per-folder server has one child in the broker and never a child of this process.
  const class_ = share === undefined ? undefined : classify(key, server, share.bridges)
  if (share !== undefined && class_ !== undefined && class_.class !== 'session') {
    // The stderr text of the shared child reaches the same `stderr` as that of a direct child, and nothing else.
    let tail = ''
    return {
      transport: new BrokerTransport({
        home: share.home,
        brokerFile: share.brokerFile,
        entry: entryOf(server, class_, { home: share.home, folder: share.folder }, share.protocol?.(key)),
        onStderr: chunk => {
          stderr(chunk)
          tail = (tail + chunk.toString('utf8')).slice(-2000)
        },
      }),
      lastError: () => tail.replace(/\s+/g, ' ').trim().slice(-300),
    }
  }
  // Every stdio child has the transport that stops its whole tree, so a wrapper (`cmd /c`, `sh -c`) never leaves a server
  // that ignores EOF. The SDK transport ends only the wrapper. A lazy child also counts its open requests.
  const transport = new ChildTransport({
    command: server.command,
    args: server.args,
    env: childEnv(server),
    ...(server.cwd !== undefined && { cwd: server.cwd }),
    ...(guard !== undefined && { guard }),
  })
  let tail = ''
  transport.stderr.on('data', (chunk: Buffer) => {
    stderr(chunk)
    tail = (tail + chunk.toString('utf8')).slice(-2000)
  })
  const lastError = () => tail.replace(/\s+/g, ' ').trim().slice(-300)
  return { transport, lastError, child: transport }
}

/**
 * Why the cwd of a stdio server cannot be its folder, or undefined when it can. Without this check, the spawn of a
 * child in a missing folder fails with "spawn <command> ENOENT", which blames the command.
 */
const cwdProblem = async (server: Live): Promise<string | undefined> => {
  if (server.kind !== 'stdio' || server.cwd === undefined) return undefined
  try {
    return (await fs.promises.stat(server.cwd)).isDirectory() ? undefined : `its cwd is not a folder: ${server.cwd}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return `its cwd folder does not exist: ${server.cwd}`
    return `cannot read its cwd folder: ${errorText(err)}`
  }
}

/** The in-memory link to the built-in Workspace, or the reason that it is not there. Each attempt makes a new link. */
const workspaceTransport = async (
  pending: WorkspaceLink | Promise<WorkspaceLink> | undefined,
): Promise<{ transport: Transport; lastError: () => string; child?: ChildTransport }> => {
  // The link can wait for the roots of the client (issue #150): no call runs before the root is settled.
  const link = await pending
  if (link === undefined) throw new OwnError('the built-in Workspace is not available in this process')
  if (!link.ok) throw new OwnError(link.reason)
  return { transport: await link.serve(), lastError: () => '' }
}

/**
 * `cut` runs when the list has more than MAX_PAGES pages. The whole list has CONNECT_TIMEOUT_MS. `ttl` gets the `ttlMs` of the
 * first page, which only a server of the 2026-07-28 protocol gives.
 */
export const listAll = async (
  client: HostClient,
  cut = () => {},
  ttl: (ms: number | undefined) => void = () => {},
): Promise<DownstreamTool[]> => {
  const tools: DownstreamTool[] = []
  const end = performance.now() + CONNECT_TIMEOUT_MS
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const timeout = Math.max(0, end - performance.now())
    const result = await listToolsPage(client, cursor, { timeout })
    if (page === 0) ttl(typeof result.ttlMs === 'number' ? result.ttlMs : undefined)
    tools.push(...result.tools)
    cursor = result.nextCursor
    if (!cursor) break
  }
  if (cursor) cut()
  return tools
}

export type ConnectOptions = {
  /** The HOME of the OAuth store. */
  readonly home?: string
  /** The command that the reason of a server that needs an OAuth login names. */
  readonly login?: (key: ServerKey) => string
  /** The time in ms for the attempt cap: a test sets it. */
  readonly now?: () => number
  /** The longest wait in ms for the answer to an OAuth refresh: a test sets it. */
  readonly refreshTimeoutMs?: number
  /** The least time in ms from the start of one list of a server to the start of its next: a test sets it. */
  readonly listFloorMs?: number
  /** The longest wait in ms of `settled` and `settledFor` after the start: a test sets it. */
  readonly firstWaitMs?: number
  /** The longest time in ms of the whole connect of one server: CONNECT_TIMEOUT_MS unless a test sets it. */
  readonly connectTimeoutMs?: number
  /** The longest wait in ms for the answer to `server/discover`: PROBE_MS unless a test sets it. */
  readonly probeMs?: number
  /** The longest wait in ms of a caller for a connect that is not a wake: RETRY_WAIT_MS unless a test sets it. */
  readonly retryWaitMs?: number
  /**
   * Gets what each stdio child writes to stderr. The running server passes it on to its own stderr, the log of the
   * client. `toolscript-mcp tools` drops it, so it prints only its own lines. No reason holds that text: `redact` hides
   * only the values of the config, and a child can print a secret from anywhere.
   */
  readonly childStderr?: (chunk: Buffer) => void
  /** The sentence that ends the reason of an untrusted server in place of its error text. */
  readonly unshown?: string
  /** Sharing is on (issue #63): a shared or per-folder stdio server links to the broker. Absent: every child is this process's. */
  readonly share?: ShareOptions
  /** Lazy start is on (decision 028, `TOOLSCRIPT_LAZY` not 0). Absent: every child starts at the session start, as before. */
  readonly lazy?: LazyOptions
  /**
   * The protocol of the link of a server (#154, PR 10). `auto` makes a direct or lazy stdio link and an HTTP link probe with
   * `server/discover`. Absent: every link is `legacy`, with the bytes of 1.0.5. A shared link and the Workspace never probe.
   */
  readonly protocol?: (key: ServerKey) => Protocol
  /** The built-in Workspace (issue #144): the link of the entry of kind `workspace`. Absent: that entry fails to connect. */
  readonly workspace?: WorkspaceLink | Promise<WorkspaceLink>
  /** The child guard: each direct stdio child is listed in it, so a host killed with no cleanup does not leave it. Absent: none. */
  readonly guard?: Guard
  /** Called with the key each time a direct stdio child is about to be launched, before its start can block: a test records launches. */
  readonly onLaunch?: (key: ServerKey) => void
}

/** The tool lists of lazy servers on disk. The host reads and writes the file; a test gives a fake. */
export type ToolsStore = {
  /** The key of a launch in the cache: a hash, so no argument, env value or path is on disk. */
  readonly key: (server: StdioServer) => string
  /** The cache as it is on disk. Never rejects: a file that cannot be read gives an empty cache. */
  readonly load: () => Promise<ToolsCache>
  /** Merges one entry into the file. Never rejects. */
  readonly save: (id: string, tools: readonly DownstreamTool[]) => Promise<void>
}

export type LazyOptions = {
  readonly bridges: Bridges
  /** The idle time in ms: a server with no open request for this long stops. */
  readonly idleMs: number
  /** When set, even a lazy child must be in this set to stop on idle. */
  readonly idleOnly?: ReadonlySet<ServerKey>
  readonly cache: ToolsStore
}

/** What a link needs to use the broker. `brokerFile` is undefined for a run from source: each shared link then fails. */
export type ShareOptions = {
  readonly bridges: Bridges
  readonly home: string
  /** The folder of this session: where a per-folder server runs. */
  readonly folder: string
  readonly brokerFile: string | undefined
  /** The protocol of the link of a server (#154). It only keys the shared child: no byte of a message depends on it yet. */
  readonly protocol?: (key: ServerKey) => Protocol
}

const shownTools = (view: Virtual | undefined, key: string, tools: readonly DownstreamTool[]) =>
  tools.filter(t => inViewKey(view, key, t.name))

/** The states, by their server keys, with the tools of the view only. */
export const narrowStates = <S extends ServerState>(states: readonly S[], view: Virtual | undefined): S[] =>
  states.map(s => ('tools' in s ? { ...s, tools: shownTools(view, s.key, s.tools) } : s))

/** The states of the links as the model reads them: the tools of the view, under the names of the view. */
export const seenStates = <S extends ServerState>(states: readonly S[], view: Virtual | undefined): S[] =>
  narrowStates(states, view).map(s => ({ ...s, key: viewKey(view, s.key) as ServerKey }))

/**
 * The downstream of a virtual server (issue #203), the one boundary of its two names: it answers to the view names, asks each
 * link by the server key, and each list of tools holds the tools of the view only. So the catalog, the search, the
 * suggestions, the check before a run, hints, Skills and each call see no other name. A name that the view does not have
 * reaches no link, also when it is the key of a server that the view renames.
 */
export const narrowDownstream = (downstream: Downstream, view: Virtual | undefined): Downstream => {
  if (
    view === undefined ||
    [...view.servers].every(([name, s]) => s.tools === undefined && name === (s.from as string))
  )
    return downstream
  const keyOf = (name: ServerKey): ServerKey | undefined => view.servers.get(name as string as ViewKey)?.from
  // No server has the empty key, so a wait for it is the wait for all, as for any unknown name.
  const NONE = '' as ServerKey
  return {
    ...downstream,
    settledFor: (keys, waitMs) =>
      downstream.settledFor(
        keys.map(name => keyOf(name) ?? NONE),
        waitMs,
      ),
    states: () => seenStates(downstream.states(), view),
    retry: (names, signal, mode) =>
      downstream.retry(
        names?.flatMap(name => keyOf(name) ?? []),
        signal,
        mode,
      ),
    client: async (name, signal) => {
      const key = keyOf(name)
      if (key === undefined) return { ok: false, reason: `no MCP server "${name}" is connected` }
      const link = await downstream.client(key, signal)
      return link.ok ? { ...link, tools: shownTools(view, key, link.tools) } : link
    },
    relist: async (name, signal) => {
      const key = keyOf(name)
      if (key !== undefined) await downstream.relist(key, signal)
    },
    untrusted: name => {
      const key = keyOf(name)
      return key !== undefined && downstream.untrusted(key)
    },
    distrust: name => {
      const key = keyOf(name)
      if (key !== undefined) downstream.distrust(key)
    },
  }
}

export const connectAll = (
  servers: ReadonlyMap<ServerKey, ServerEntry>,
  version: string,
  log: (line: string) => void,
  {
    home = os.homedir(),
    login = key => loginCommand(NPX_LAUNCH, process.platform, key),
    now = Date.now,
    refreshTimeoutMs = REFRESH_TIMEOUT_MS,
    listFloorMs = LIST_FLOOR_MS,
    firstWaitMs = FIRST_WAIT_MS,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    probeMs = PROBE_MS,
    retryWaitMs = RETRY_WAIT_MS,
    childStderr = chunk => void process.stderr.write(chunk),
    unshown = UNSHOWN,
    share,
    lazy,
    workspace,
    guard,
    protocol,
    onLaunch,
  }: ConnectOptions = {},
): Downstream => {
  let closing: Promise<void> | undefined
  const links = new Map<ServerKey, Link>()
  // The start times of the attempts of each server in the last window.
  const attempts = new Map<ServerKey, number[]>()
  const opened = new Set<HostClient>()
  // The time of the last list of each server for a name that its list lacked.
  // The last miss of each server: when, on which lists, and the ask of its list (a second caller waits for that ask).
  const missed = new Map<ServerKey, { at: number; lists: Lists; n: number }>()

  // The cache on disk, read once at the start, and the lists that this process remembered since.
  const lazyServer = (key: ServerKey, server: ServerEntry): server is StdioServer =>
    lazy !== undefined && isLazy(key, server, lazy.bridges, true)
  // Idle shutdown and lazy startup are separate. An ordinary stateless server starts with the
  // session, retains only its last live list in memory, and never consults the lazy disk cache.
  const canSleep = (key: ServerKey, server: ServerEntry): boolean =>
    lazy !== undefined && server.kind === 'stdio' && (lazy.idleOnly?.has(key) ?? lazyServer(key, server))
  const onDemand = (key: ServerKey, server: ServerEntry): boolean => lazyServer(key, server) || canSleep(key, server)
  // The file is read only when a lazy server exists.
  const cache = [...servers].some(([key, server]) => server.kind !== 'invalid' && lazyServer(key, server))
    ? lazy!.cache.load().then(loaded => new Map(loaded))
    : undefined
  // The keys whose current attempt is a wake: a caller waits up to CONNECT_TIMEOUT_MS for it.
  const waking = new Set<ServerKey>()
  // The children of lazy servers: a shutdown hurries their stop.
  const children = new Set<ChildTransport>()
  // The stdio servers that ended on the old protocol after a probe: their reconnects and wakes skip the probe, for the life
  // of this process. Nothing of it is stored on disk.
  const legacyOnly = new Set<ServerKey>()
  // The servers whose first line of other text on stdout was logged: one note for each, for the life of this process.
  const noisy = new Set<ServerKey>()
  /** True for a link that probes: an `auto` direct or lazy stdio link, or an HTTP link. A shared link and the Workspace never do. */
  const probes = (key: ServerKey, server: Live): boolean => {
    if (protocol?.(key) !== 'auto' || legacyOnly.has(key)) return false
    if (server.kind === 'http') return true
    if (server.kind !== 'stdio') return false
    if (share === undefined) return true
    const class_ = classify(key, server, share.bridges)
    return class_ === undefined || class_.class === 'session'
  }

  /**
   * `probing`: the client asks `server/discover` first. `budget`: what is left of CONNECT_TIMEOUT_MS for this attempt. `fell`:
   * the cause that made this attempt the second one, on the old protocol.
   */
  const connect = async (
    key: ServerKey,
    server: Live,
    woke = false,
    probing = probes(key, server),
    budget = connectTimeoutMs,
    fell?: ProbeCause,
  ): Promise<void> => {
    const began = performance.now()
    // Made after the transport: a shared link learns the era of its child from the attach, and its client is made for it.
    let client!: HostClient
    let secrets = (): readonly string[] => []
    // The built-in Workspace holds no secret of a config, and its reasons are our own text.
    const hide: Hide = text => (server.kind === 'workspace' ? text : redact(text, server, secrets()))
    const lazily = lazy !== undefined && lazyServer(key, server)
    let idleStop = canSleep(key, server)
    // `hidden`: the start of the reason without the error text of the server or its child, when it holds such text.
    const fail = (reason: string, hidden?: string, final?: true) => {
      const safe = hide(reason)
      log(`${key}: failed: ${safe}`)
      links.set(key, {
        status: 'failed',
        reason: safe,
        sealed: hidden === undefined ? safe : `${hidden}. ${unshown}`,
        ...(final && { final }),
      })
    }
    let unbound = false
    // Only while this client is still the link of `key`: a late event of an old client changes nothing.
    const lost = (reason: string, hidden?: string): boolean => {
      const link = links.get(key)
      if (closing || link?.status !== 'connected' || link.client !== client) return false
      // A lazy server that is lost is asleep again with its last live list: a search does not start it, and the next
      // call wakes it (the cap of attempts applies). A server that fails to wake stays failed, with its reason.
      if (lazily || idleStop) {
        const stopping = client.close().catch(() => {})
        links.set(key, { status: 'asleep', tools: link.lists.tools(), stopping })
        log(`${key}: lost: ${hide(reason)}. It is asleep and starts on the next call that names it`)
        return true
      }
      fail(reason, hidden)
      return true
    }
    // The SDK HTTP transport fires onclose only from close(), so a server that
    // restarted shows only as an error of a request. The link fails before
    // that request rejects, and the next use connects again.
    const sessionEnded = (err: Error) => {
      const ended = isOAuthStop(err)
        ? lost(err.message)
        : lost(`the HTTP session ended: ${sdkErrorText(err)}`, 'the HTTP session ended')
      if (!ended) return
      // Later, so the failed request rejects with its own error first: close()
      // rejects each open request with "Connection closed".
      setImmediate(() => void client.close().catch(() => {}))
    }
    const cacheId = lazily ? lazy.cache.key(server) : undefined
    // Each list that differs from the cached one goes to the cache. The cache is for display only.
    const remember = async (tools: readonly DownstreamTool[]): Promise<void> => {
      const known = await cache
      if (known === undefined || cacheId === undefined) return
      const old = known.get(cacheId)
      if (old !== undefined && sameTools(old.tools, tools)) return
      const kept = cachedTools(tools)
      known.set(cacheId, { at: Date.now(), tools: kept })
      await lazy!.cache.save(cacheId, kept)
    }
    // A list of a modern server can say how long it holds (`ttlMs`): after it, the next call starts a list that it does
    // not wait for, never a timer.
    let staleAt: number | undefined
    const list = async () => {
      const tools = await listAll(
        client,
        () =>
          log(`${key}: the tool list has more than ${MAX_PAGES} pages, so toolscript-mcp uses the first ${MAX_PAGES}`),
        ms => void (staleAt = ms === undefined ? undefined : now() + Math.max(MIN_TTL_MS, ms)),
      )
      // A newly listed tool or advertised task support can veto an idle stop, never authorize one.
      // Keep this child pinned even if a later list removes the tool.
      if (idleStop && lazy?.idleOnly) {
        const caps = client.getServerCapabilities()
        if (supportsTasks(caps) || (caps && 'tasks' in caps) || tools.some(t => idleStateWord(t.name))) {
          idleStop = false
          log(`${key}: idle stop disabled (possible session state in live server)`)
        }
      }
      remember(tools).catch(() => {})
      return tools
    }
    // A server whose tools change, also in their marks, says so: list again, so the checks of a call see the new list.
    // A change before the lists start, in the connect or in its list, lists once more after it.
    let lists: Lists | undefined
    let early = false
    const watchChanges = (): void =>
      onToolListChanged(client, () => (lists === undefined ? void (early = true) : lists.changed()))
    let lastError = () => ''
    let started: ChildTransport | undefined
    let connected = false
    try {
      // Inside the try: a transport that cannot be made fails this server only.
      const reason = loginReason(login(key))
      const auth: Auth | undefined =
        server.kind === 'http' && server.oauth
          ? {
              provider: oauthProvider(storeFile(home, key, server.url), server.oauth, {
                kind: 'serve',
                reason,
                refreshTimeoutMs,
              }),
              reason,
            }
          : undefined
      if (auth) secrets = auth.provider.secrets
      const problem = await cwdProblem(server)
      if (problem !== undefined) throw new OwnError(problem)
      // close() closes only the clients that it sees: a shutdown during the check must not start a process after it.
      if (closing) throw new OwnError('toolscript-mcp is shutting down')
      const made =
        server.kind === 'workspace'
          ? await workspaceTransport(workspace).catch(err => {
              unbound = true
              throw err
            })
          : transportOf(key, server, sessionEnded, auth, childStderr, share, guard)
      lastError = made.lastError
      if (made.child !== undefined) {
        onLaunch?.(key)
        made.child.onnoise = line => {
          if (noisy.has(key)) return
          noisy.add(key)
          log(`${key}: a line on its stdout is no MCP message, so it is ignored. A server must log to stderr`)
          // The text of the line takes the way of the child's stderr: never into a reason.
          childStderr(Buffer.from(`${key}: stdout: ${JSON.stringify(hide(line).slice(0, NOISE_SHOWN))}\n`))
        }
      }
      // A shared link on `auto` (#154, PR 12): the broker probed the child, and its answer to the attach is the era. A legacy
      // child gets a client of the legacy mode (no host ever probes a shared child), a modern child one that negotiates. The
      // host never guesses the era and never starts a direct child in place of the shared one (decision 024). A `legacy`
      // host has no era and makes the client of 1.0.5.
      let era: 'legacy' | 'modern' | undefined
      if (made.transport instanceof BrokerTransport && protocol?.(key) === 'auto') {
        await made.transport.attach()
        // A shutdown during the attach: no client holds this transport yet, so close() cannot reach it. Close its socket here.
        if (closing) {
          await made.transport.close()
          throw new OwnError('toolscript-mcp is shutting down')
        }
        era = made.transport.era
      }
      client = newClient({ name: 'toolscript-mcp', version }, probing || era === 'modern', probeMs)
      opened.add(client)
      watchChanges()
      if (made.transport instanceof HttpTransport && !auth) secrets = made.transport.secrets
      if (made.child !== undefined) {
        children.add(made.child)
        started = made.child
        // A shutdown that began before this child started hurries it at once.
        if (closing) made.child.hurry()
      }
      // The SDK limits only the initialize request, so a server that never answers the next step stays connecting.
      // The limit starts when `start()` ends: a shared server has its own limits for the broker and the child in it.
      let timer: NodeJS.Timeout | undefined
      let arm!: () => void
      const expired = new Promise<never>((_, reject) => {
        arm = () => {
          timer = setTimeout(
            () =>
              reject(
                new OwnError(
                  `the connect did not finish within ${connectTimeoutMs / 1000} s${started?.noisy ? NOISY_HINT : ''}`,
                ),
              ),
            budget,
          )
        }
      })
      const start = made.transport.start.bind(made.transport)
      made.transport.start = async () => {
        await start()
        arm()
      }
      const connecting = client.connect(made.transport, { timeout: budget })
      try {
        await Promise.race([connecting, expired])
      } finally {
        clearTimeout(timer)
        connecting.catch(() => {})
      }
      connected = true
      const modern = protocolOfClient(client) === 'modern'
      const first = await list()
      // The old list can lack a new mark, so lists that stop fail the link, and the next use connects and lists anew.
      lists = startLists(
        first,
        list,
        (reason, sealed) => lost(reason, sealed) && void client.close().catch(() => {}),
        listFloorMs,
        err => {
          // A client that is no longer the link (shutdown, an ended session, a lazy sleep) has nothing to hold.
          const current = links.get(key)
          if (closing || current?.status !== 'connected' || current.client !== client) return
          staleAt = now() + MIN_TTL_MS
          log(
            `${key}: ${hide(`could not refresh the tool list: ${sdkErrorText(err)}`)}. Calls go on with the held list`,
          )
        },
      )
      if (early) lists.changed()
      // The idle clock of a lazy server runs while it is connected with no open request, and each message sets it back.
      let last = performance.now()
      let idle: NodeJS.Timeout | undefined
      const check = () => {
        const link = links.get(key)
        if (!idleStop || closing || link?.status !== 'connected' || link.client !== client) return
        // A short test timeout can hit the retry cap. Keep a healthy child until a new start is possible.
        const wait =
          made.child!.open > 0
            ? lazy!.idleMs
            : Math.max(last + lazy!.idleMs - performance.now(), lazy!.idleOnly ? capWait(key) : 0)
        if (wait > 0) return void (idle = setTimeout(check, wait).unref())
        // The client closes first, and the link is asleep in the same tick: no late event of this client changes it.
        const stopping = client.close().catch(() => {})
        links.set(key, { status: 'asleep', tools: lists!.tools(), stopping })
        log(`${key}: stopped after ${Math.round(lazy!.idleMs / 1000)} s idle`)
      }
      const touch = () => void (last = performance.now())
      if (idleStop && made.child !== undefined) {
        made.child.onactivity = touch
        idle = setTimeout(check, lazy!.idleMs).unref()
      }
      // A modern server tells of a change on one `subscriptions/listen` stream, when it offers that. A stream that ended is
      // opened again at the next use, once a minute at most.
      let streamAt = -Infinity
      let streaming = false
      // The stream ends with the sleep of a lazy link, and the wake opens it again: it is not counted as an open request.
      const ensureStream = () => {
        if (!modern || streaming || closing || now() - streamAt < STREAM_RETRY_MS) return
        streamAt = now()
        streaming = true
        listenToolsChanged(client).then(
          sub =>
            sub === undefined ? void (streamAt = Infinity) : void sub.closed.then(() => void (streaming = false)),
          () => void (streaming = false),
        )
      }
      ensureStream()
      links.set(key, {
        status: 'connected',
        client,
        hide,
        lists,
        protocol: modern ? 'modern' : 'legacy',
        probed: probing || era !== undefined || fell !== undefined,
        ...(fell !== undefined && { fell }),
        ...(modern && { staleAt: () => staleAt, ensureStream }),
        ...(idleStop && { touch }),
      })
      if (woke) log(`${key}: started on first use, ${Math.round(performance.now() - began)} ms, ${first.length} tools`)
      else log(`${key}: connected, ${first.length} tools`)
      client.onclose = () => {
        clearTimeout(idle)
        if (made.child !== undefined) children.delete(made.child)
        opened.delete(client)
        const stderr = lastError()
        if (stderr === '') lost('the connection closed')
        else lost(`the connection closed. ${STDERR_UNSHOWN}`, 'the connection closed')
      }
    } catch (err) {
      // A child that exits gives only "Connection closed": its stderr says why.
      const stderr = lastError()
      // After an await: a failure that comes at once must not come before `attempt` marks the link connecting.
      await client?.close().catch(() => {})
      if (client !== undefined) opened.delete(client)
      // A closed transport of a failed connect is no child to hurry at the shutdown.
      if (started !== undefined) children.delete(started)
      // A command that could not start: the error of the spawn comes before the close of the child, so it is known here.
      // Its stderr (the text of cmd.exe on Windows) says nothing more, so the reason is the whole text.
      if (started?.spawnReason !== undefined) return fail(started.spawnReason, undefined, unbound || undefined)
      // The probe did not end in a modern session, and the SDK did not fall back by itself: the old protocol, once, on a new
      // child or a new request. A login, a shutdown, the cap of the whole connect and a failed AWS read are final.
      if (
        probing &&
        !connected &&
        !closing &&
        !isOAuthStop(err) &&
        !(err instanceof OwnError || err instanceof BrokerError || err instanceof AwsCredentialsError)
      ) {
        const cause = probeCause(err)
        log(`${key}: the probe with server/discover ended (${cause}), so it connects again with the old protocol`)
        await connect(key, server, woke, false, Math.max(1, budget - (performance.now() - began)), cause)
        // Only a server that the old protocol served is remembered: one that failed twice may be a modern one that exited once.
        if (server.kind === 'stdio' && links.get(key)?.status === 'connected') legacyOnly.add(key)
        return
      }
      // An error of the connect or the list can hold the text of the server: an HTTP body or a JSON-RPC message.
      // An AwsCredentialsError holds the text of the AWS CLI, not of the server, so an untrusted entry shows it too.
      if (
        isOAuthStop(err) ||
        err instanceof OwnError ||
        err instanceof BrokerError ||
        err instanceof AwsCredentialsError
      )
        fail(
          stderr === '' ? sdkErrorText(err) : `${sdkErrorText(err)}. ${STDERR_UNSHOWN}`,
          undefined,
          unbound || undefined,
        )
      else fail(stderr === '' ? sdkErrorText(err) : `${sdkErrorText(err)}. ${STDERR_UNSHOWN}`, 'the connect failed')
    }
  }

  const recent = (key: ServerKey): number[] =>
    (attempts.get(key) ?? []).filter(started => now() - started < ATTEMPT_WINDOW_MS)

  /** The ms until the cap allows the next attempt of `key`: 0 when it allows one now. */
  const capWait = (key: ServerKey): number => {
    const times = recent(key)
    return times.length < MAX_ATTEMPTS ? 0 : times[0]! + ATTEMPT_WINDOW_MS - now()
  }

  /** `after`: the end of the child that this server had, which a wake waits for before it starts a new one. */
  const attempt = (key: ServerKey, server: Live, after?: Promise<void>): Promise<void> => {
    attempts.set(key, [...recent(key), now()])
    const woke = after !== undefined
    if (woke) waking.add(key)
    const finishWake = woke ? beginTiming('toolscript.server.wake') : undefined
    const done = (async () => {
      await after
      await connect(key, server, woke)
    })().finally(() => {
      finishWake?.(closing ? 'cancelled' : links.get(key)?.status === 'connected' ? 'ok' : 'error')
      waking.delete(key)
    })
    links.set(key, { status: 'connecting', done, since: performance.now() })
    return done
  }

  /** Starts the child of a sleeping lazy server, when the cap allows an attempt, and returns the attempt. */
  const wake = (key: ServerKey): Promise<void> | undefined => {
    const server = servers.get(key)
    const link = links.get(key)
    if (closing || server === undefined || server.kind === 'invalid' || link?.status !== 'asleep' || capWait(key) > 0)
      return undefined
    return attempt(key, server, link.stopping ?? Promise.resolve())
  }

  /** Starts an attempt when `key` failed and the cap allows one, and returns it. */
  const reconnect = (key: ServerKey): Promise<void> | undefined => {
    const server = servers.get(key)
    // An entry with config errors never starts, so it never comes back either.
    if (closing || server === undefined || server.kind === 'invalid') return undefined
    const link = links.get(key)
    if (link?.status !== 'failed' || link.final || capWait(key) > 0) return undefined
    // A lazy server that failed starts again as a wake: a failed link has no child, because `connect` closes its client
    // before it fails the link, so nothing is left to wait for.
    if (onDemand(key, server)) return attempt(key, server, Promise.resolve())
    log(`${key}: connecting again`)
    return attempt(key, server)
  }

  /**
   * Waits until `key` is ready for a call, or until `end`: for one connect attempt at most (a new one when the cap
   * allows it, or the one in progress, whoever started it), and for the list after the last change. A list for a
   * change or a miss that fails fails the link, and then the attempt lists anew.
   */
  const settle = async (key: ServerKey, end: Deadline): Promise<void> => {
    let attempted = false
    while (!isPast(end)) {
      const link = links.get(key)
      if (link?.status === 'connected') {
        await link.lists.until(end)
        if (links.get(key) === link) return
        continue
      }
      const wait = attempted
        ? undefined
        : link?.status === 'connecting'
          ? link.done
          : link?.status === 'asleep'
            ? wake(key)
            : reconnect(key)
      if (wait === undefined) return
      attempted = true
      await within(wait, end)
    }
  }

  /** A wake waits for the start of a child: up to CONNECT_TIMEOUT_MS, not RETRY_WAIT_MS. */
  const longWait = (key: ServerKey): boolean => {
    const link = links.get(key)
    const server = servers.get(key)
    return (
      link?.status === 'asleep' ||
      waking.has(key) ||
      (link?.status === 'failed' &&
        !link.final &&
        server !== undefined &&
        server.kind !== 'invalid' &&
        onDemand(key, server))
    )
  }

  const stateOf = (key: ServerKey, link: Link): ServerState => {
    if (link.status === 'connecting')
      return { key, status: 'connecting', elapsedMs: Math.max(0, performance.now() - link.since) }
    if (link.status === 'connected')
      return {
        key,
        status: 'connected',
        tools: link.lists.tools(),
        ...(link.probed && { protocol: link.protocol }),
        ...(link.fell !== undefined && { fell: link.fell }),
      }
    if (link.status === 'asleep') return { key, status: 'asleep', tools: link.tools }
    const wait = closing || link.final ? 0 : capWait(key)
    const note = wait > 0 ? `. toolscript-mcp tries again on next use after ${Math.ceil(wait / 1000)} s` : ''
    // Read at each look: a server can return its first untrusted wrapper after its link failed.
    return { key, status: 'failed', reason: `${untrusted(key) ? link.sealed : link.reason}${note}` }
  }

  const distrusted = new Set<ServerKey>()
  const untrusted = (key: ServerKey): boolean => {
    const server = servers.get(key)
    return distrusted.has(key) || (server !== undefined && server.kind !== 'invalid' && server.untrusted === true)
  }

  // Its errors name keys and variables, never values.
  // The first attempt of each valid server, kept so that `settledFor` can wait for some of them.
  const first = new Map<ServerKey, Promise<void>>()
  const starts = [...servers].map(async ([key, server]) => {
    if (server.kind !== 'invalid') {
      // A lazy server with a cached list starts asleep, with no process. With none, it connects, writes the cache, and
      // sleeps after the idle time.
      const done =
        cache !== undefined && lazyServer(key, server)
          ? cache.then(known => {
              const hit = known.get(lazy!.cache.key(server))
              if (closing) return
              if (hit === undefined) return attempt(key, server)
              links.set(key, { status: 'asleep', tools: hit.tools })
            })
          : attempt(key, server)
      first.set(key, done)
      if (!links.has(key)) links.set(key, { status: 'connecting', done, since: performance.now() })
      return done
    }
    const reason = invalidReason(server.errors)
    log(`${key}: failed: ${reason}`)
    links.set(key, { status: 'failed', reason, sealed: reason })
  })
  const ready = Promise.all(starts)
  const cap = new Promise<void>(r => setTimeout(r, firstWaitMs).unref())
  const settled = Promise.race([ready, cap]).then(() => {})
  return {
    settled,
    settledFor: (keys, waitMs) => {
      // A key that is not a valid entry of the config keeps the full wait.
      if (keys.some(key => !first.has(key))) return settled
      const all = Promise.all(keys.map(key => first.get(key)!))
      if (waitMs === undefined) return Promise.race([all, cap]).then(() => {})
      // The caller's own bound, counted from now, in place of the cap that the first wait of the process already used.
      let timer: ReturnType<typeof setTimeout> | undefined
      const own = new Promise<void>(r => (timer = setTimeout(r, waitMs).unref()))
      return Promise.race([all, own]).then(() => clearTimeout(timer))
    },
    states: () => [...links].map(([key, link]) => stateOf(key, link)),
    retry: async (keys, signal, mode) => {
      if (signal?.aborted) return
      // A search never wakes an idle or lazy server, even if it names that server explicitly.
      if (keys === undefined || mode === 'search') {
        const waits = (keys ?? [...servers.keys()]).flatMap(key => {
          const server = servers.get(key)
          if (!server || server.kind === 'invalid' || onDemand(key, server)) return []
          return reconnect(key) ?? []
        })
        return within(Promise.all(waits), deadline(signal))
      }
      // Each key has its own deadline: a wake waits longer than a reconnect, and must not give the others its time.
      await Promise.all(
        keys.map(key => {
          const end = deadline(signal, longWait(key) ? connectTimeoutMs : retryWaitMs)
          return within(settle(key, end), end)
        }),
      )
    },
    client: async (key, signal) => {
      if (closing) return { ok: false, reason: 'toolscript-mcp is shutting down' }
      if (!links.has(key)) return { ok: false, reason: `no MCP server "${key}" is connected` }
      const end = deadline(signal, longWait(key) ? connectTimeoutMs : retryWaitMs)
      await settle(key, end)
      const link = links.get(key)!
      if (link.status !== 'connected') return { ok: false, reason: notConnected(stateOf(key, link))! }
      link.ensureStream?.()
      // A list that passed its `ttlMs` serves this call, and the call starts one list that no call waits for: only a
      // change or a miss makes a call wait. Never a timer.
      const stale = link.staleAt?.()
      if (stale !== undefined && now() >= stale) link.lists.refresh()
      if (!(await link.lists.until(end)))
        return {
          ok: false,
          reason: `the MCP server "${key}" changed its tools, and its new tool list did not come in time. Run the program again`,
        }
      link.touch?.()
      return { ok: true, client: link.client, hide: link.hide, tools: link.lists.tools() }
    },
    relist: async (key, signal) => {
      const link = links.get(key)
      if (link?.status !== 'connected') return
      const last = missed.get(key)
      if (last !== undefined && now() - last.at < MISS_WAIT_MS) {
        // A second caller waits for the list of the first miss, not for any list in flight: when that list ended, it goes on at once.
        // After a new connect (new lists) the old miss does not apply, and the caller goes on at once, as before.
        if (last.lists === link.lists) await link.lists.until(deadline(signal), last.n)
        return
      }
      const n = link.lists.miss()
      missed.set(key, { at: now(), lists: link.lists, n })
      await link.lists.until(deadline(signal), n)
    },
    untrusted,
    distrust: key => void distrusted.add(key),
    close: () =>
      (closing ??= (() => {
        for (const child of children) child.hurry()
        // A hung AWS CLI is in its own process group, so it would outlive the host.
        return Promise.all([stopCredentialReads(), ...[...opened].map(c => c.close().catch(() => {}))]).then(() => {})
      })()),
  }
}
