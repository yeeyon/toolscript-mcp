// The roots round of a 2026-07-28 connection (issue #154, P3-2). That era has no `roots/list` push, so the first call that needs the
// Workspace answers `input_required` with a roots request, and the retry carries the roots. `round` decides what a call does:
// go on, be asked (a state is minted for it), or be refused (its state is not a good one). It reads no file and calls no client.
//
//  - Asked only when the request's own envelope declares `roots`. A client that declares none, when no roots request was sent, settles
//    the list as empty: the bind takes the configured root, as for a legacy client with no `roots` capability.
//  - A retry settles the list of the process, one time: the first answer stays. A retry with no usable `roots` entry (none, an error,
//    another shape) takes the Workspace off for the process, and so does a third call after two roots requests with no retry that
//    held a good state, or a call that declares no roots after a roots request was sent. Off means: the bind of the Workspace
//    refuses (never the bound root), and the call goes on without it.
//  - One fixed line on stderr says each of the two outcomes, once, and carries no text of the client.

import { LIMITS } from '../../core/workspace.ts'
import type { Roots } from './roots.ts'
import { createRootsState, type RootsState } from './rootsstate.ts'

/** The roots requests that go unanswered before the Workspace is off for the process. */
export const ROOTS_ASKS_MAX = 2

export const NO_WORKSPACE_LINE = 'Workspace: this connection has no Workspace, because the client gave no roots'

export const NO_ROOTS_DECLARED_LINE = 'Workspace: the client declared no roots, so nothing narrows the configured root'

export type Step =
  | { readonly kind: 'go' }
  | { readonly kind: 'ask'; readonly state: string }
  /** The state of the retry is not a good one: the call is refused with the fixed -32602 and nothing settles. */
  | { readonly kind: 'refused' }

/** What the round reads of a call: the client data that `CallExtra` of `sdk/server.ts` carries. All of it is untrusted. */
export type Presented = {
  readonly capabilities?: unknown
  readonly inputResponses?: Record<string, unknown>
  readonly requestState?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** True when the capabilities of the request declare `roots`. */
export const declaresRoots = (capabilities: unknown): boolean => isObj(capabilities) && isObj(capabilities['roots'])

/**
 * The `uri` of each root of an answer, or undefined when the entry is not a roots result: a list under `roots` whose every entry is an
 * object with a string `uri`. One entry of another shape makes the whole answer no roots result (no Workspace), and an empty list is
 * a roots result that names none (the bound root, as the legacy path treats it).
 */
export const urisOf = (entry: unknown): readonly string[] | undefined => {
  if (!isObj(entry) || !Object.hasOwn(entry, 'roots') || !Array.isArray(entry['roots'])) return undefined
  const uris: string[] = []
  for (const root of entry['roots']) {
    if (!isObj(root) || typeof root['uri'] !== 'string') return undefined
    uris.push(root['uri'])
  }
  return uris
}

export type RootsRound = {
  readonly round: (tool: string, args: unknown, presented: Presented) => Step
}

export const createRootsRound = ({
  roots,
  log,
  state = createRootsState(),
}: {
  readonly roots: Pick<Roots, 'isSettled' | 'answer' | 'modern'>
  readonly log: (line: string) => void
  readonly state?: RootsState
}): RootsRound => {
  let asked = 0
  let said = false
  const off = (): Step => {
    if (!said) {
      said = true
      log(NO_WORKSPACE_LINE)
    }
    roots.modern()
    return { kind: 'go' }
  }
  return {
    round: (tool, args, presented) => {
      if (presented.requestState !== undefined) {
        // A whole state of another kind (the approval) is not ours and is never used up here. Once the roots are settled the call
        // goes on to its own round, which opens it (the retry after a roots round). While they are not, it is refused and settles
        // nothing: no state of another kind can answer a roots request.
        const kind = state.kindOf(presented.requestState)
        if (kind !== undefined && kind !== 'roots') {
          if (roots.isSettled()) return { kind: 'go' }
          log('Workspace: a roots state was refused (kind)')
          return { kind: 'refused' }
        }
        const outcome = state.take(presented.requestState, tool, args)
        if (outcome !== 'ok') {
          log(`Workspace: a roots state was refused (${outcome})`)
          return { kind: 'refused' }
        }
        asked = 0
        if (roots.isSettled()) return { kind: 'go' }
        const uris = urisOf(presented.inputResponses?.['roots'])
        if (uris === undefined) return off()
        roots.answer(uris.slice(0, LIMITS.roots))
        return { kind: 'go' }
      }
      if (roots.isSettled()) return { kind: 'go' }
      // A client that says it has no roots narrows nothing. One that was already asked said it has them: that case is `off`.
      if (asked === 0 && !declaresRoots(presented.capabilities)) {
        log(NO_ROOTS_DECLARED_LINE)
        roots.answer([])
        return { kind: 'go' }
      }
      if (asked >= ROOTS_ASKS_MAX || !declaresRoots(presented.capabilities)) return off()
      asked++
      return { kind: 'ask', state: state.mint(tool, args) }
    },
  }
}
