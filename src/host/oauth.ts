// The OAuth login of HTTP servers. The SDK does the discovery, the client
// registration, PKCE and the token refresh: this file gives it a provider over
// the store, one JSON file per server under ~/.toolscript-mcp/oauth/ that only
// the user reads. `toolscript-mcp login` fills the store. The running server
// only reads it and saves refreshed tokens: it never opens a browser,
// registers a client or starts a login, because stdio carries JSON-RPC and no
// person watches it. No function here logs a token, code, verifier or secret.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthError,
  OAuthErrorCode,
  OAuthTokensSchema,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  // What the store holds is what the SDK stamped: the client and the tokens, each with the `issuer` of its authorization server.
  type StoredOAuthClientInformation as OAuthClientInformationMixed,
  type StoredOAuthTokens as OAuthTokens,
} from './sdk/auth.ts'
import type { FetchLike } from './sdk/transport.ts'
import {
  basicCredentials,
  parseJson,
  refreshReason,
  type ClientSecret,
  type OAuth,
  type ServerKey,
} from '../core/config.ts'
import { oauthFile } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { silentReason } from '../core/lock.ts'
import {
  HANDOVER_HOPS,
  HANDOVER_MAX_BYTES,
  followChain,
  handoverName,
  isHandoverName,
  isTempName,
} from '../core/handover.ts'
import { writeConfig } from './configfile.ts'
import { readRegular } from './regularfile.ts'
import { dropLock, takeLock, type LockFs } from './oauthlock.ts'

// All three are OAuthErrors: the SDK passes on an OAuthError from a refresh, and starts a login after any other error.
// Their code is one that makes the SDK neither retry nor start a login (it does that for `invalid_client`,
// `unauthorized_client`, `invalid_grant`, `invalid_dpop_proof` and `server_error`), so the message is the whole reason.
/** The provider of the running server throws this where a person must log in. Its message is the reason. */
export class LoginNeeded extends OAuthError {
  constructor(reason: string) {
    super(OAuthErrorCode.InvalidRequest, reason)
  }
}
/**
 * The provider of the running server throws this when a refresh failed but was not refused, as when the
 * authorization server is down: the tokens can still work, so the next use tries again. Its message is the reason.
 */
export class RefreshFailed extends OAuthError {
  constructor(reason: string) {
    super(OAuthErrorCode.InvalidRequest, reason)
  }
}
/** The link throws this when the metadata of the authorization server names another issuer. Its message is the reason. */
export class IssuerRefused extends OAuthError {
  constructor(reason: string) {
    super(OAuthErrorCode.InvalidRequest, reason)
  }
}

/** The text that the SDK prints after `Cause:`, which is the error text of the authorization server. */
const SDK_CAUSE = /^(\[mcp-sdk\][\s\S]*? Cause: )[\s\S]*$/u
/** The code in a line that names one, `[mcp-sdk] OAuth "<code>" ...`: the `error` field of the server, which can be any text. */
const SDK_CODE = /^(\[mcp-sdk\] OAuth )("(?:[^"\\]|\\.)*")/u
const KNOWN_CODES: ReadonlySet<string> = new Set<string>(Object.values(OAuthErrorCode))
/**
 * The line of the SDK that a 1.0.x store causes: its tokens have no `issuer` stamp, the SDK stamps them and asks the
 * provider to save them, and the running server saves nothing of that. The advice in the line does not fit a user.
 */
const SDK_UNSTAMPED = /^\[mcp-sdk\] SEP-2352: stored OAuth credential has no 'issuer' stamp/u
let guarded = false

/** `text` as the log may show it, or undefined when the line is dropped. */
const scrubSdkWarning = (text: string): string | undefined => {
  if (SDK_UNSTAMPED.test(text)) return undefined
  return text
    .replace(SDK_CODE, (whole, head: string, quoted: string) => {
      try {
        return KNOWN_CODES.has(JSON.parse(quoted) as string)
          ? whole
          : `${head}"(a code that is not an OAuth error code)"`
      } catch {
        return `${head}"(a code that is not an OAuth error code)"`
      }
    })
    .replace(SDK_CAUSE, '$1(its text is not shown)')
}

/**
 * The SDK warns on stderr through `console.warn` when it falls back or retries after an error of the authorization
 * server, and it ends the line with that error text, which can echo a code, a token or a client secret. The text is
 * left out of each such line, once for the process; any other line goes through as it is.
 */
const guardSdkWarnings = (): void => {
  if (guarded) return
  guarded = true
  const warn = console.warn.bind(console)
  console.warn = (...args: unknown[]) => {
    const first = typeof args[0] === 'string' ? scrubSdkWarning(args[0]) : args[0]
    if (first !== undefined) warn(first, ...args.slice(1))
  }
}

/** The refresh token that a refresh request of the SDK sends, or undefined for any other request. */
const refreshTokenOf = (init: RequestInit | undefined): string | undefined =>
  init?.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token'
    ? (init.body.get('refresh_token') ?? '')
    : undefined

/** True for an answer of the token endpoint that refuses the request: the same request gets it again. */
const isRefusal = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429

/** What the store keeps for one server. */
export type Stored = {
  /** The client that login registered, and the redirect URL it registered: the next login listens on its port. */
  readonly client?: { readonly info: OAuthClientInformationMixed; readonly redirectUrl: string }
  readonly tokens?: OAuthTokens
}

/** The store file of a server: its key and a hash of its URL. */
export const storeFile = (home: string, key: ServerKey, url: string): string =>
  oauthFile(home, key, createHash('sha256').update(url).digest('hex').slice(0, 16))

/** True for an http URL on this machine: 127.0.0.1, ::1 or localhost. */
export const isLoopbackHttp = (url: URL): boolean =>
  url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The `issuer` stamp of a stored value, when it is a string: the schemas of the SDK leave it out. */
const stampOf = (value: unknown): { issuer?: string } =>
  isObject(value) && typeof value.issuer === 'string' ? { issuer: value.issuer } : {}

/** The store in `text`. A part that does not parse is left out, so a broken file asks for a login again. */
const parseStored = (text: string): Stored => {
  const json = parseJson(text)
  const raw = json.ok && isObject(json.value) ? json.value : {}
  const client = isObject(raw.client) ? raw.client : {}
  const info =
    OAuthClientInformationFullSchema.safeParse(client.info).data ??
    OAuthClientInformationSchema.safeParse(client.info).data
  const tokens = OAuthTokensSchema.safeParse(raw.tokens).data
  const { redirectUrl } = client
  // Login listens on the port of this URL, on this machine.
  const loopback = typeof redirectUrl === 'string' && URL.canParse(redirectUrl) && isLoopbackHttp(new URL(redirectUrl))
  return {
    ...(info !== undefined && loopback && { client: { info: { ...info, ...stampOf(client.info) }, redirectUrl } }),
    ...(tokens !== undefined && { tokens: { ...tokens, ...stampOf(raw.tokens) } }),
  }
}

export const readStore = async (file: string): Promise<Stored> => {
  try {
    return parseStored(await fs.promises.readFile(file, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

const handoverPath = (file: string, refresh: string): string =>
  path.join(path.dirname(file), handoverName(path.basename(file), createHash('sha256').update(refresh).digest('hex')))

/**
 * The tokens in the handover file of `file` for the used refresh token `refresh`, or undefined. The file is read as
 * untrusted: a regular file, no link, at most HANDOVER_MAX_BYTES, the token schema of the store. A file that fails any
 * of it, a read that fails and a file that is not there are all the same: no handover.
 */
const readHandover = async (file: string, refresh: string): Promise<OAuthTokens | undefined> => {
  const read = readRegular(handoverPath(file, refresh), HANDOVER_MAX_BYTES)
  if (!read.ok) return undefined
  const json = parseJson(read.text)
  if (!json.ok) return undefined
  const tokens = OAuthTokensSchema.safeParse(json.value).data
  return tokens && { ...tokens, ...stampOf(json.value) }
}

/** The tokens of the store and then each handover after them: the last one counts. */
const chainOf = (file: string, tokens: OAuthTokens): Promise<OAuthTokens[]> =>
  followChain(tokens, refresh => readHandover(file, refresh))

/** The tokens that count for the tokens `stored` of the store file `file`: the end of their handover chain. */
const counting = async (file: string, stored: OAuthTokens | undefined): Promise<OAuthTokens | undefined> =>
  stored && (await chainOf(file, stored)).at(-1)

/**
 * The tokens that count in the store file `file`. A save that folds the chain renames the store first and then removes
 * the handover files, so a read that follows the chain of the old store tokens can find the files gone and stop at a used
 * up token. The store is read again after the chain: tokens that changed meanwhile start the read over.
 */
const readCounting = async (file: string): Promise<OAuthTokens | undefined> => {
  for (let tries = 1; ; tries++) {
    const stored = (await readStore(file)).tokens
    const end = await counting(file, stored)
    const after = (await readStore(file)).tokens
    if (after?.refresh_token === stored?.refresh_token && after?.access_token === stored?.access_token) return end
    // A store that still changes after the last try has no end that is safe to send: fail closed.
    if (tries >= READ_TRIES) throw new Error(`the token store changed during ${READ_TRIES} reads`)
  }
}
const READ_TRIES = 5

/**
 * Keeps the tokens that a refresh got when the store would not take them, in a new file beside it: creating a file is
 * not blocked by a program that has the store open. Gives true when the file is there.
 */
const writeHandover = async (file: string, used: string, tokens: OAuthTokens): Promise<boolean> => {
  try {
    await writeConfig(handoverPath(file, used), JSON.stringify(tokens), false)
    return true
  } catch {
    return false
  }
}

/** A temp file of a store write that is older than this belongs to a writer that died: a live write takes milliseconds. */
const ORPHAN_AGE_MS = 10_000

/**
 * Removes the handover files of `file`, and the old temp files of its writes, after the store took tokens that are
 * newer than all of them. The handover file named for `holds`, the refresh token that the store now holds, stays: a
 * refresh in another process can have written it just now, while a login (which takes no lock) saved. A file that
 * Windows refuses stays for the next save. Only files of this store file are touched.
 */
export const sweepHandovers = async (file: string, holds: string | undefined): Promise<void> => {
  const dir = path.dirname(file)
  const base = path.basename(file)
  const keep = holds === undefined ? undefined : path.basename(handoverPath(file, holds))
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  const remove = async (name: string, orphan: boolean) => {
    const target = path.join(dir, name)
    if (orphan) {
      const info = await fs.promises.lstat(target).catch(() => undefined)
      if (info?.isFile() !== true || Date.now() - info.mtimeMs < ORPHAN_AGE_MS) return
    }
    await fs.promises.rm(target, { force: true }).catch(() => {})
  }
  await Promise.all(
    names.flatMap(name =>
      isHandoverName(base, name) && name !== keep
        ? [remove(name, false)]
        : isTempName(base, name)
          ? [remove(name, true)]
          : [],
    ),
  )
}

/**
 * Renames `from` over `to`. Windows refuses it while another reader or writer has `to` open, so it tries again for up
 * to RENAME_WAIT_MS.
 */
const renameOver = async (from: string, to: string): Promise<void> => {
  const start = Date.now()
  for (;;) {
    try {
      return await fs.promises.rename(from, to)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || Date.now() - start >= RENAME_WAIT_MS) throw err
      await new Promise(resolve => setTimeout(resolve, RENAME_POLL_MS))
    }
  }
}
const RENAME_WAIT_MS = 1000
const RENAME_POLL_MS = 10
// A lock is stale after one refresh with the longest save, and this margin for a slow disk.
const LOCK_MARGIN_MS = 10_000

/**
 * Changes the store: a new 0600 file in a 0700 folder, then a rename, so a reader in another process never sees a
 * part of a file. Windows does not apply the modes. A change that gives undefined leaves the store.
 */
const updateStore = async (
  file: string,
  change: (stored: Stored) => Stored | undefined | Promise<Stored | undefined>,
  fold = false,
): Promise<void> => {
  const dir = path.dirname(file)
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  // mkdir does not change a folder that exists.
  if (process.platform !== 'win32') await fs.promises.chmod(dir, 0o700)
  const next = await change(await readStore(file))
  if (next === undefined) return
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.promises.writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
    await renameOver(temp, file)
    // The store now holds tokens that are newer than every handover file, so none counts any more.
    if (fold) await sweepHandovers(file, next.tokens?.refresh_token)
  } finally {
    await fs.promises.rm(temp, { force: true })
  }
}

/**
 * The tokens of the store once it gets a refresh token other than `old`, within ROTATE_WAIT_MS: the process that won
 * a race for a rotating refresh token saves the next one just after the authorization server refused it to this one.
 */
const rotated = async (file: string, old: string): Promise<OAuthTokens | undefined> => {
  for (let waited = 0; ; waited += ROTATE_POLL_MS) {
    const tokens = await readCounting(file)
    if (tokens?.refresh_token !== undefined && tokens.refresh_token !== old) return tokens
    if (waited >= ROTATE_WAIT_MS) return undefined
    await new Promise(resolve => setTimeout(resolve, ROTATE_POLL_MS))
  }
}
/** The reason of a refresh that waits for the store: HANDOVER_HOPS refreshes are in files beside it, and it still refuses. */
const CHAIN_FULL = `the OAuth token store is blocked by another program and already has ${HANDOVER_HOPS} refreshes waiting to be saved`
const ROTATE_WAIT_MS = 1000
const ROTATE_POLL_MS = 100

/**
 * The refresh of each store file that is in flight in this process. All calls and links of a server wait for one
 * refresh: a rotating refresh token works once, so a second refresh with it is refused.
 */
const refreshes = new Map<string, Promise<OAuthTokens>>()

/**
 * The tokens of the last refresh of each store file that the store did not take, and the refresh token that the store
 * held then, which the refresh used up. This process uses them until the store holds another one, as after a login.
 */
const unsaved = new Map<string, { readonly tokens: OAuthTokens; readonly storeHad: string }>()

/** The provider of `login`: it opens the browser, and keeps the verifier and the state in memory. */
export type LoginMode = {
  readonly kind: 'login'
  readonly redirectUrl: string
  readonly state: string
  readonly open: (url: URL) => void
}
/**
 * The provider of the running server: where a person must log in, it throws LoginNeeded with `reason`. A refresh
 * without an answer in `refreshTimeoutMs` throws RefreshFailed.
 */
export type ServeMode = { readonly kind: 'serve'; readonly reason: string; readonly refreshTimeoutMs: number }

/** Under CONNECT_TIMEOUT_MS of downstream.ts, so a new link fails with the reason of the refresh. */
export const REFRESH_TIMEOUT_MS = 20_000

/**
 * The SDK's provider, the secrets that it handed out so far, for `redact`: a server can echo one in an error, the
 * last client with a secret, for `hideClientSecret`, and `fetch`, which gives the fetch of the transport. The running
 * server answers each refresh in it.
 */
export type Provider = OAuthClientProvider & {
  readonly secrets: () => readonly string[]
  readonly clientSecret: () => ClientSecret | undefined
  readonly fetch: (base: FetchLike) => FetchLike
  /** The discovery of the authorization server that this login did. Only the provider of `login` keeps it. */
  readonly discovery: () => OAuthDiscoveryState | undefined
}

/**
 * The SDK's OAuth provider for one server over its store `file`. In login mode, `tokens` gives only the tokens of
 * this login, so the old tokens stay in the store until the new ones come, and a person can switch accounts.
 */
export const oauthProvider = (file: string, oauth: OAuth, mode: LoginMode | ServeMode, lockFs?: LockFs): Provider => {
  guardSdkWarnings()
  const login = mode.kind === 'login' ? mode : undefined
  const needLogin = (): never => {
    throw new LoginNeeded(mode.kind === 'serve' ? mode.reason : 'no login in progress')
  }
  // The running server never sends a person to this URL.
  const redirectUrl = login?.redirectUrl ?? 'http://127.0.0.1/callback'
  const fixed = oauth.client && {
    client_id: oauth.client.id,
    ...(oauth.client.secret !== undefined && { client_secret: oauth.client.secret }),
  }
  let verifier: string | undefined
  // The discovery of this login, kept in memory so the callback leg is bound to the authorization server that the
  // first leg used (SEP-2352). The running server starts no login, so it keeps none.
  let discovered: OAuthDiscoveryState | undefined
  let fresh: OAuthTokens | undefined
  // The client that this login registered. It goes into the store only with the tokens: the old tokens refresh only
  // with the old client, so a login that ends early leaves both.
  let own: OAuthClientInformationMixed | undefined
  const known = new Set<string>(login ? [login.state] : [])
  const add = (...values: (string | undefined)[]) => {
    for (const value of values) if (value !== undefined) known.add(value)
  }
  const keepTokens = (tokens: OAuthTokens | undefined) => (add(tokens?.access_token, tokens?.refresh_token), tokens)
  let secretClient: ClientSecret | undefined
  const keepClient = (info: OAuthClientInformationMixed | undefined) => {
    if (info?.client_secret) {
      add(info.client_secret, basicCredentials(info.client_id, info.client_secret))
      secretClient = { id: info.client_id, secret: info.client_secret, registered: !fixed }
    }
    return info
  }
  const client = async (): Promise<OAuthClientInformationMixed | undefined> => {
    if (fixed) return fixed
    if (own) return own
    const { client } = await readStore(file)
    // A client with another redirect URL cannot finish this login, so login registers a new one.
    if (login) return client?.redirectUrl === redirectUrl ? client.info : undefined
    return client?.info ?? needLogin()
  }
  // The access tokens that a server refused: a refresh answers one of them.
  const rejected = new Set<string>()
  // True when the store holds tokens that a refresh with `sent` need not replace: another refresh token, which another
  // process saved, or an access token that no server refused yet. A call in this process can fail with the access token
  // before another process saves, and then ask for a refresh with the refresh token that the other process saved.
  const newer = (stored: OAuthTokens | undefined, sent: string): stored is OAuthTokens =>
    stored?.refresh_token !== undefined && (stored.refresh_token !== sent || !rejected.has(stored.access_token))
  // The readers follow at most HANDOVER_HOPS handover files, so a refresh whose tokens would sit past the last one must
  // not start: its tokens could not be found, and the refresh token that it used up would be sent again. First the store
  // is tried: tokens that it takes empty the chain. True when the chain is full and the store still refuses.
  const chainFull = async (): Promise<boolean> => {
    const stored = (await readStore(file)).tokens
    if (stored === undefined) return false
    const chain = await chainOf(file, stored)
    const tail = chain[chain.length - 1]
    if (chain.length <= HANDOVER_HOPS || tail === undefined) return false
    try {
      await updateStore(
        file,
        s => (s.tokens?.refresh_token === stored.refresh_token ? { ...s, tokens: tail } : undefined),
        true,
      )
      // The store holds the end of the chain now. The memory of this process was made against the old store token, which
      // the save predicate of the next refresh would not find in the emptied chain.
      const kept = unsaved.get(file)
      if (kept !== undefined && (await readStore(file)).tokens?.refresh_token === tail.refresh_token) {
        if (kept.tokens.refresh_token === tail.refresh_token) unsaved.delete(file)
        else unsaved.set(file, { ...kept, storeHad: tail.refresh_token ?? kept.storeHad })
      }
      return false
    } catch {
      return true
    }
  }
  // A refresh of the running server with the refresh token `sent`, one process at a time (the lock of the store), which
  // saves the new tokens. The lock wait and the request take `timeoutMs` together.
  const renew = async (
    send: (signal: AbortSignal) => Promise<Response>,
    sent: string,
    timeoutMs: number,
  ): Promise<OAuthTokens> => {
    const deadline = Date.now() + timeoutMs
    // A call that read the tokens before the last refresh saved them sends a refresh token that is used up.
    const early = await current()
    if (newer(early, sent)) return early
    const busy = () =>
      new RefreshFailed(
        refreshReason(
          `another toolscript-mcp process is refreshing the tokens and did not finish in ${timeoutMs / 1000} s`,
        ),
      )
    const waitStart = Date.now()
    const staleAfter = timeoutMs + RENAME_WAIT_MS + LOCK_MARGIN_MS
    const lock = await takeLock(file, deadline, staleAfter, lockFs)
    // Only a wait behind another holder counts as a wait: a slow take of a free lock is the load of this machine.
    const contended = typeof lock === 'object' && lock.contended
    const waited = contended ? Date.now() - waitStart : 0
    if (lock === 'busy') throw busy()
    try {
      // The process that held the lock before this one saved the tokens that this refresh needs.
      const now = await current()
      if (newer(now, sent)) return now
      // A holder that kept the lock for half of the time and saved nothing met a slow or silent endpoint. Each process
      // counts its time from its own start, so waiters that each sent with the rest would fail one after another.
      const left = deadline - Date.now()
      if (contended && left < timeoutMs / 2) throw busy()
      if (await chainFull()) throw new RefreshFailed(refreshReason(CHAIN_FULL))
      // A stall between the take and the send can push the end of the request past the age at which a peer takes the lock
      // over and sends the same unsaved refresh token. waitStart is a lower bound of the mtime of the lock.
      if (
        typeof lock === 'object' &&
        Date.now() + Math.max(left, timeoutMs / 2) > waitStart + staleAfter - RENAME_WAIT_MS
      )
        throw new RefreshFailed(
          refreshReason(
            'this machine was too slow to start the refresh before its lock could be taken over; try again',
          ),
        )
      // Every start keeps at least half of the time for the request: a refresh token that the endpoint rotated must not
      // be dropped by an abort that this machine's own slowness brought near.
      return await exchange(send, sent, now, Math.max(left, timeoutMs / 2), timeoutMs, waited)
    } finally {
      if (typeof lock === 'object') await dropLock(lock, lockFs)
    }
  }
  // The request of a refresh, and the save of its tokens. The SDK reads a refusal without an OAuth error code as a
  // server error and starts a login after it, so this decides on each answer.
  const exchange = async (
    send: (signal: AbortSignal) => Promise<Response>,
    sent: string,
    now: OAuthTokens | undefined,
    left: number,
    timeoutMs: number,
    waited: number,
  ): Promise<OAuthTokens> => {
    // The refresh token that the store must still hold for this refresh to save. A login in another process can save
    // other tokens before the answer comes.
    const storeHad = unsaved.get(file)?.storeHad ?? sent
    // Every call and link of the server waits for this refresh, so a token endpoint that never answers must not hold it.
    const signal = AbortSignal.timeout(left)
    const silent = () => new RefreshFailed(refreshReason(silentReason(timeoutMs, left, waited)))
    let response: Response
    try {
      response = await send(signal)
    } catch (err) {
      if (signal.aborted) throw silent()
      // fetch fails with "fetch failed": its cause says why, as "connect ECONNREFUSED".
      throw new RefreshFailed(
        refreshReason(errorText(err instanceof Error && err.cause !== undefined ? err.cause : err)),
      )
    }
    if (response.ok) {
      const answer = OAuthTokensSchema.safeParse(await response.json().catch(() => undefined)).data
      if (answer === undefined && signal.aborted) throw silent()
      // The refresh token in memory was not used up: the next use refreshes with it again.
      if (answer === undefined) return needLogin()
      // The SDK keeps the refresh token when the answer has none, and stamps the authorization server.
      const tokens = { refresh_token: sent, ...answer, ...(now?.issuer !== undefined && { issuer: now.issuer }) }
      try {
        // A login in another process can save during the refresh: its client and tokens stay. The SDK reads the
        // tokens of the next request from the store, not from this answer.
        // The store can hold an older refresh token than `sent`, with the later ones in handover files.
        await updateStore(
          file,
          async stored =>
            stored.tokens !== undefined &&
            (await chainOf(file, stored.tokens)).some(step => step.refresh_token === storeHad)
              ? { ...stored, tokens }
              : undefined,
          true,
        )
        unsaved.delete(file)
      } catch (err) {
        const cause = (err as NodeJS.ErrnoException).code ?? errorText(err)
        // A rotated refresh token is used up: the next process must get the new one, whatever blocks the store.
        const handed = tokens.refresh_token !== sent && (await writeHandover(file, sent, tokens))
        // The memory of this process is the last resort when the store cannot be read at all.
        unsaved.set(file, { tokens, storeHad })
        console.error(
          `toolscript-mcp: could not save the refreshed OAuth tokens in ${file} (${cause}). ${
            handed
              ? 'The tokens are kept in a file beside it until the store takes them.'
              : 'They work until toolscript-mcp stops or the store gets other tokens, as from a login.'
          }`,
        )
      }
      return tokens
    }
    if (!isRefusal(response.status)) throw new RefreshFailed(refreshReason(`HTTP ${response.status}`))
    // The tokens in memory are refused too, so the store decides from now on.
    unsaved.delete(file)
    // Another process can have refreshed `sent` first: then the SDK gets the tokens it saved.
    return (await rotated(file, sent)) ?? needLogin()
  }
  const current = async (): Promise<OAuthTokens | undefined> => {
    const kept = unsaved.get(file)
    let tokens: OAuthTokens | undefined
    try {
      tokens = await readCounting(file)
    } catch (err) {
      // A store that another program holds open still leaves this process the tokens in memory.
      if (kept !== undefined) return kept.tokens
      throw err
    }
    // The handover chain can end at the tokens in memory: they are the same tokens.
    if (kept !== undefined && [kept.storeHad, kept.tokens.refresh_token].includes(tokens?.refresh_token))
      return kept.tokens
    unsaved.delete(file)
    return tokens
  }
  const refresh = async (
    send: (signal: AbortSignal) => Promise<Response>,
    sent: string,
    timeoutMs: number,
  ): Promise<Response> => {
    let flight = refreshes.get(file)
    if (flight === undefined) {
      flight = renew(send, sent, timeoutMs).finally(() => refreshes.delete(file))
      refreshes.set(file, flight)
    }
    return Response.json(keepTokens(await flight))
  }
  return {
    secrets: () => [...known],
    clientSecret: () => secretClient,
    discovery: () => discovered,
    ...(login && {
      discoveryState: () => discovered,
      saveDiscoveryState: (state: OAuthDiscoveryState) => void (discovered = state),
    }),
    fetch: base =>
      mode.kind === 'login'
        ? base
        : async (url, init) => {
            const sent = refreshTokenOf(init)
            if (sent !== undefined)
              return refresh(signal => base(url, { ...init, signal }), sent, mode.refreshTimeoutMs)
            const response = await base(url, init)
            const bearer = /^Bearer (.+)$/i.exec(new Headers(init?.headers).get('authorization') ?? '')?.[1]
            if (bearer !== undefined && (response.status === 401 || response.status === 403)) {
              if (rejected.size >= 16) rejected.clear()
              rejected.add(bearer)
            }
            return response
          },
    redirectUrl,
    clientMetadata: {
      client_name: 'toolscript-mcp',
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(oauth.scopes.length > 0 && { scope: oauth.scopes.join(' ') }),
    },
    // The SDK asks for the state only to start a new authorization: the running server found no refresh token for
    // this authorization server.
    state: () => login?.state ?? needLogin(),
    clientInformation: async () => keepClient(await client()),
    // Only login registers. Without this method, the SDK never registers a client for the running server.
    ...(login &&
      !fixed && {
        saveClientInformation: (info: OAuthClientInformationMixed) => void (own = keepClient(info)),
      }),
    tokens: async () => {
      return keepTokens(login ? fresh : await current())
    },
    saveTokens: async tokens => {
      // The refresh of the running server saved them.
      if (!login) return
      fresh = keepTokens(tokens)
      const client = own && { info: own, redirectUrl }
      await updateStore(file, stored => ({ ...stored, ...(client && { client }), tokens }), true)
    },
    redirectToAuthorization: url => (login ? login.open(url) : needLogin()),
    saveCodeVerifier: code => {
      if (!login) needLogin()
      verifier = code
      add(code)
    },
    codeVerifier: () => verifier ?? needLogin(),
    // The SDK calls this when the server refused the client or the code. The running server keeps the store: its
    // refusals of a refresh never reach the SDK.
    invalidateCredentials: async scope => {
      if (!login) needLogin()
      // The SDK calls `client` and then `tokens`, where the first one called `all`, and the `client` branch ends the login.
      if (scope === 'all' || scope === 'tokens' || scope === 'client') fresh = undefined
      if (scope === 'all' || scope === 'client') {
        if (fixed) throw new Error('the authorization server refused the OAuth client ID and secret of the config')
        // The code works only with the client it was issued to. A stored client goes, so the next login registers.
        if (own === undefined) await updateStore(file, ({ tokens }) => (tokens ? { tokens } : {}))
        throw new Error(
          'the authorization server refused the OAuth client of this login. Run login again: it registers a new one.',
        )
      }
    },
  }
}
