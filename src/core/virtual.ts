// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md): a named, smaller view of the one config, picked at the start of a
// process. `inView` is the one decision of what a view holds. The servers of the config pass it one time, in `narrowConfig`, so the
// links, the catalog, the search, the instructions, Skills, hints and the check of each call see no other server: a hidden name is a
// name that no server lists. The saved functions are not in the config, so their readers pass them through `functionsInView`.

import type { Config, ServerKey } from './config.ts'
import { usedFunctions, type SavedFunction } from './functions.ts'
import { matches, type Policy } from './policy.ts'
import { splitToolName } from './protocol.ts'
import { WORKSPACE_KEY } from './workspace.ts'

/** A view: its name, its servers and its rules. Read one time, at the start. */
export type Virtual = {
  readonly name: string
  /** Each server of the view, with the globs over its tool names, or undefined for all of its tools. */
  readonly servers: ReadonlyMap<ServerKey, readonly string[] | undefined>
  /** The rules of the view: `deny` and `ask` only (`parseVirtual`). */
  readonly policy: Policy
}

const NAME = /^[a-z0-9-]{1,32}$/

export const isVirtualName = (name: unknown): name is string => typeof name === 'string' && NAME.test(name)

/** True when the server `key` is in the view. No view is the flat config, which holds every server. */
export const inView = (view: Virtual | undefined, key: string): boolean =>
  view === undefined || (view.servers as ReadonlyMap<string, unknown>).has(key)

/** True when the view holds the tool `tool` of the server `key`: a glob of the server matches the name, by its exact case. */
export const inViewTool = (view: Virtual | undefined, key: string, tool: string): boolean => {
  if (view === undefined) return true
  if (!inView(view, key)) return false
  const globs = view.servers.get(key as ServerKey)
  return globs === undefined || globs.some(glob => matches(glob, tool))
}

/** The view that a process asks for: `--virtual`, else `TOOLSCRIPT_VIRTUAL`. An empty variable asks for none. */
export const askedVirtual = (
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { readonly name: string; readonly from: '--virtual' | 'TOOLSCRIPT_VIRTUAL' } | undefined => {
  if (flag !== undefined) return { name: flag, from: '--virtual' }
  const name = env.TOOLSCRIPT_VIRTUAL
  return name ? { name, from: 'TOOLSCRIPT_VIRTUAL' } : undefined
}

/** Why a command that runs a program without the server refuses while the environment asks for a view: it would run wider. */
export const noViewText = (command: string): string =>
  `${command} does not take a virtual server yet, and TOOLSCRIPT_VIRTUAL is set: unset it to run on the whole config`

/**
 * The config as the view `name` has it, or undefined when the config has no such view. Only the servers of the view stay, so
 * nothing downstream can start, list or call another. The rules of the policy stay as they are: a view only narrows.
 */
export const narrowConfig = (config: Config, name: string): Config | undefined => {
  const view = config.virtuals?.get(name)
  if (view === undefined) return undefined
  const { workspace, searchAliases, servers, bridges: all, ...rest } = config
  const bridges = new Set([...all].filter(key => inView(view, key)))
  const section = inView(view, WORKSPACE_KEY) ? workspace : undefined
  return {
    ...rest,
    servers: new Map([...servers].filter(([key]) => inView(view, key))),
    bridges,
    guards: { bridges, workspace: section !== undefined, ...(view.policy.length > 0 && { view: view.policy }) },
    ...(section !== undefined && { workspace: section }),
    ...(searchAliases && {
      searchAliases: new Map(
        [...searchAliases].filter(([, t]) => inViewTool(view, t.server, splitToolName(t.tool)?.name ?? '')),
      ),
    }),
    virtual: view,
  }
}

// Each tool name that a text writes: `mcp__<key>__<tool>`, and `tools.<key>.<tool>` or `tools["<key>"]["<tool>"]` of the
// runner. A tool part that is not whole (`*`, `${`, or a string that the code adds to) says nothing about the tool.
const FULL_NAME = /mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__([^\s"'`()[\]{},;]*)(["'`]\s*\+)?/g
const TOOLS_OBJECT =
  /(?<![\w$.])tools(?:\??\.([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`\]]+)["'`]\s*\])\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`\]$]+)["'`]\s*\]|(?:\??\.)?\[)/g

const writes = (view: Virtual, server: string, tool: string | undefined): boolean =>
  tool === undefined || tool === '' || /[*$]/.test(tool) ? inView(view, server) : inViewTool(view, server, tool)

const writesOnly = (view: Virtual, f: SavedFunction): boolean =>
  [...`${f.description}\n${f.code}`.matchAll(FULL_NAME)].every(m =>
    // A full stop or a colon at the end is of the sentence, not of the name.
    writes(view, m[1]!, m[3] === undefined ? m[2]!.replace(/[.:]+$/, '') : undefined),
  ) && [...f.code.matchAll(TOOLS_OBJECT)].every(m => writes(view, m[1] ?? m[2]!, m[3] ?? m[4]))

/**
 * The saved functions that a view has: those whose description and code, and those of each function that they take from `lib`,
 * write tools of its servers only. A name that the code builds at run time is not seen here: the call itself is then refused.
 */
export const functionsInView = (functions: SavedFunction[], view: Virtual | undefined): SavedFunction[] => {
  if (view === undefined) return functions
  const all = new Map(functions.map(f => [f.name, f]))
  return functions.filter(f => [f.name, ...usedFunctions(f.code, all)].every(name => writesOnly(view, all.get(name)!)))
}
