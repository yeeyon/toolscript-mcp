// The roots of the MCP client (issue #150). The server sends `roots/list` one time, after `notifications/initialized`,
// and only when the client declared the `roots` capability. The answer, an error or `ROOTS_WAIT_MS` settles the list
// one time: a late answer changes nothing, and `notifications/roots/list_changed` has no handler. The list only
// narrows the root of the session (`bindWorkspace`): the provider is bound after the settle, so no call runs on a
// wider root. The entries are untrusted text: `bindWorkspace` proves each one.

import type { Server } from '../sdk/server.ts'
import { LIMITS } from '../../core/workspace.ts'

/** The longest wait for the answer to `roots/list`, counted from `notifications/initialized`. */
export const ROOTS_WAIT_MS = 2_000

/** The longest wait for `notifications/initialized` itself, so a client that never sends it holds no run. */
export const INITIALIZED_WAIT_MS = 10_000

export type Roots = {
  /** The `uri` of at most `LIMITS.roots` client roots, as the client sent them. Empty for no capability, an error or a timeout. */
  readonly read: () => Promise<readonly string[] | 'modern'>
  /**
   * Settles the list as `'modern'`: a client of the 2026-07-28 era, which has no `roots/list`, declared roots and gave none, so
   * the bind gives no Workspace and never the bound root that no root of it narrowed. Does nothing after the list settled.
   */
  readonly modern: () => void
  /**
   * Settles the list with the roots that a 2026-07-28 client answered to the roots request of a call (`inputResponses.roots`), at
   * most `LIMITS.roots` of them. Does nothing after the list settled: the first answer of the process stays.
   */
  readonly answer: (uris: readonly string[]) => void
  /** True once the list settled, by an answer, a failure, a timeout, `modern` or `close`. */
  readonly isSettled: () => boolean
  /** Starts the request when the client has initialized. Call it before `connect`. */
  readonly attach: (server: Server) => void
  /** Settles the list with no root, so a waiting bind ends. */
  readonly close: () => void
}

export const createRoots = ({
  log,
  waitMs = ROOTS_WAIT_MS,
  initializedWaitMs = INITIALIZED_WAIT_MS,
}: {
  readonly log: (line: string) => void
  readonly waitMs?: number
  readonly initializedWaitMs?: number
}): Roots => {
  let resolveList!: (uris: readonly string[] | 'modern') => void
  let never: ReturnType<typeof setTimeout> | undefined
  let done = false
  const settled = new Promise<readonly string[] | 'modern'>(resolve => (resolveList = resolve))
  const settle = (uris: readonly string[] | 'modern'): void => {
    done = true
    resolveList(uris)
  }
  return {
    read: () => settled,
    isSettled: () => done,
    answer: uris => {
      if (done) return
      clearTimeout(never)
      settle(uris.slice(0, LIMITS.roots))
    },
    modern: () => {
      clearTimeout(never)
      settle('modern')
    },
    close: () => {
      clearTimeout(never)
      settle([])
    },
    attach: server => {
      const closed = server.onclose
      // A client that closes before it answers settles the list, so nothing waits for it.
      server.onclose = () => {
        clearTimeout(never)
        settle([])
        closed?.()
      }
      // A client that never sends `initialized` settles the list too: the wait is bounded whatever the client does.
      let asked = false
      never = setTimeout(() => {
        asked = true
        log('Workspace: the client did not initialize in time, so its roots narrow nothing')
        settle([])
      }, initializedWaitMs)
      never.unref()
      server.oninitialized = () => {
        clearTimeout(never)
        if (asked) return
        asked = true
        if (server.getClientCapabilities()?.roots === undefined) return settle([])
        const ask = new AbortController()
        const timer = setTimeout(() => {
          log('Workspace: the client did not answer roots/list in time, so its roots narrow nothing')
          ask.abort()
          settle([])
        }, waitMs)
        timer.unref()
        server.listRoots(undefined, { signal: ask.signal }).then(
          result => {
            clearTimeout(timer)
            settle(result.roots.slice(0, LIMITS.roots).map(root => root.uri))
          },
          () => {
            clearTimeout(timer)
            if (!ask.signal.aborted) log('Workspace: roots/list failed, so the client roots narrow nothing')
            settle([])
          },
        )
      }
    },
  }
}
