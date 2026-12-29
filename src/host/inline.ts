// The tools shown up front (1.1.7): what the server and `doctor` both give the pure decision (`inlineCatalog`).

import {
  inlineCatalog,
  shownShapes,
  shownStates,
  type Inline,
  type InlineClient,
  type ServerState,
} from '../core/catalog.ts'
import type { Config } from '../core/config.ts'
import { decide, type Policy } from '../core/policy.ts'
import { INSTRUCTIONS_MAX, type Shapes } from '../core/protocol.ts'
import type { SkillHintFile } from '../core/skills.ts'
import { inViewTool } from '../core/virtual.ts'
import { WORKSPACE_KEY, workspaceNames } from '../core/workspace.ts'
import { schemaHash } from './shapes.ts'

/** The longest wait of the first `tools/list` or instructions of a gated client for the servers and the stored shapes. */
export const INLINE_WAIT_MS = 1000

export type InlineSources = {
  readonly config: Config
  readonly states: readonly ServerState[]
  /** The policy in force at this moment. */
  readonly policy: Policy
  /** The shapes of this session, and the ones of the shapes file. */
  readonly learned: ReadonlyMap<string, string>
  readonly stored: Shapes
  readonly canAsk: boolean
  readonly hints: () => readonly SkillHintFile[]
  /** The saved functions of the process, those with `skill: off` too. */
  readonly functions: () => readonly unknown[]
}

const untrusted = (config: Config, key: string): boolean => {
  const entry = [...config.servers].find(([k]) => k === key)?.[1]
  return entry !== undefined && entry.kind !== 'invalid' && entry.untrusted === true
}

/**
 * The Workspace binds after the first call of a modern connection, so its tools are counted from the config. It is
 * untrusted: they count in "k of n" and never show.
 */
const statesOf = ({ config, states }: InlineSources): readonly ServerState[] =>
  states.map(s => {
    if (s.key !== WORKSPACE_KEY || config.workspace === undefined || s.status === 'failed') return s
    const tools = workspaceNames(config.workspace)
      .map(toolOf)
      .filter(t => inViewTool(config.virtual, WORKSPACE_KEY, t.name))
    return { key: s.key, status: 'connected', tools }
  })
const toolOf = (full: string) => ({ name: full.slice(`mcp__${WORKSPACE_KEY}__`.length), inputSchema: {} })

/** The text for one client. In the instructions it also fits what Claude Code reads after `base`, the server's own text. */
export const inlineFor = (from: InlineSources, client: InlineClient, base: string): Inline => {
  const states = statesOf(from)
  return inlineCatalog({
    states,
    shapes: shownShapes(shownStates(states), from.learned, from.stored, schemaHash),
    // The shapes file holds the newest change last.
    recent: Object.keys(from.stored).reverse(),
    untrusted: key => untrusted(from.config, key),
    denied: name => decide(from.policy, from.config.guards, name).action === 'deny',
    canAsk: from.canAsk,
    hints: from.hints,
    functions: from.functions().length > 0,
    ...(client === 'instructions' && { room: INSTRUCTIONS_MAX - base.length - 2 }),
  })
}
