// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md): a named, smaller view of the one config, picked at the start of a
// process. `inView` is the one decision of what a view holds. The servers of the config pass it one time, in `narrowConfig`, so the
// links, the catalog, the search, the instructions, Skills, hints and the check of each call see no other server: a hidden name is a
// name that no server lists. The saved functions are not in the config, so their readers pass them through `functionsInView`.

import type { Config, ServerKey } from './config.ts'
import { usedFunctions, type SavedFunction } from './functions.ts'
import type { ViewTool } from './viewtools.ts'
import { printable } from './policy.ts'
import { WORKSPACE_KEY } from './workspace.ts'

/**
 * A view: its name, the keys of the servers that it holds, and every other key of the config, `workspace` among them when the
 * config has the section. Read one time, at the start.
 */
export type Virtual = {
  readonly name: string
  readonly description?: string
  /** The saved functions that are tools of their own, by tool name. */
  readonly tools?: ReadonlyMap<string, ViewTool>
  readonly servers: ReadonlySet<ServerKey>
  readonly hidden: ReadonlySet<ServerKey>
}

const NAME = /^[a-z0-9-]{1,32}$/

export const isVirtualName = (name: unknown): name is string => typeof name === 'string' && NAME.test(name)

/** True when the server `key` is in the view. No view is the flat config, which holds every server. */
export const inView = (view: Virtual | undefined, key: string): boolean =>
  view === undefined || (view.servers as ReadonlySet<string>).has(key)

/** The view that a process asks for: `--virtual`, else `TOOLSCRIPT_VIRTUAL`. A variable that is set but empty asks too. */
export const askedVirtual = (
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { readonly name: string; readonly from: '--virtual' | 'TOOLSCRIPT_VIRTUAL' } | undefined => {
  if (flag !== undefined) return { name: flag, from: '--virtual' }
  const name = env.TOOLSCRIPT_VIRTUAL
  return name === undefined ? undefined : { name, from: 'TOOLSCRIPT_VIRTUAL' }
}

const SHOWN_VIEWS = 10

/** Why no view can be served, for the person on stderr. `names` are the views of the config: names only, and at most 10. */
export const unknownViewText = (
  asked: NonNullable<ReturnType<typeof askedVirtual>>,
  file: string,
  names: readonly string[],
): string => {
  if (asked.name === '' && asked.from === 'TOOLSCRIPT_VIRTUAL')
    return 'TOOLSCRIPT_VIRTUAL is set but empty: unset it, or name a virtual server'
  const more = names.length - SHOWN_VIEWS
  const listed = names.length === 0 ? 'It has none' : `Its virtual servers: ${names.slice(0, SHOWN_VIEWS).join(', ')}`
  return `${asked.from}: the config ${file} has no virtual server ${printable(JSON.stringify(asked.name))}. ${listed}${more > 0 ? `, and ${more} more` : ''}`
}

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
    guards: { bridges, workspace: section !== undefined },
    ...(section !== undefined && { workspace: section }),
    ...(searchAliases && {
      searchAliases: new Map([...searchAliases].filter(([, target]) => inView(view, target.server))),
    }),
    virtual: view,
  }
}

// The server of each tool name that a description writes. Its plain words are the person's own prose, and stay.
const FULL_NAME = /mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__/g

// The code is served as it is, in a skill and in the sandbox, so it is read as text, comments too: the key of a hidden server as a
// whole word, in the characters of a key, also joined to `mcp__` or `__` as in a tool name or a part of one. So it covers each way to
// reach the key: `tools[k]` through another name, a default of a parameter, a template. Only the server part of a name counts, so a
// tool may be called as a hidden key is. The runner and the host take a key in no other spelling.
const keyIn = (code: string, keys: ReadonlySet<string>): string | undefined => {
  for (const [word] of code.matchAll(/[A-Za-z0-9_-]+/g)) {
    const key = word.replace(/^(?:mcp)?__/, '').split('__')[0]!
    if (keys.has(key)) return key
  }
  return undefined
}

/** The server outside the view of a full tool name that a text writes. */
export const namedOutside = (view: Virtual, text: string): string | undefined =>
  [...text.matchAll(FULL_NAME)].find(m => !inView(view, m[1]!))?.[1]

// The server outside the view that a function shows: in its code, or in a tool name of its description.
const hiddenIn = (view: Virtual, f: SavedFunction): string | undefined =>
  keyIn(f.code, view.hidden) ?? namedOutside(view, f.description)

/** What `functionsInView` says of each function that it leaves out. */
export type Dropped = (name: string, key: string, holder: string) => void

/**
 * The saved functions that a view has: those where neither the function nor one that it takes from `lib` holds the key of a hidden
 * server in its code, or a tool of one in its description. `dropped` gets each other one: its name, the key that hid it and the
 * function that holds that key. A key that the code builds from parts is not seen here: the call itself is then refused.
 */
export const functionsInView = (
  functions: SavedFunction[],
  view: Virtual | undefined,
  dropped: Dropped = () => {},
): SavedFunction[] => {
  if (view === undefined) return functions
  const all = new Map(functions.map(f => [f.name, f]))
  return functions.filter(f => {
    for (const holder of [f.name, ...usedFunctions(f.code, all)]) {
      const key = hiddenIn(view, all.get(holder)!)
      if (key === undefined) continue
      dropped(f.name, key, holder)
      return false
    }
    return true
  })
}
