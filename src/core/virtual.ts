// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md): a named, smaller view of the one config, picked at the start of a
// process. `inView` is the one decision of what a view holds. The servers of the config pass it one time, in `narrowConfig`, so the
// links, the catalog, the search, the instructions, Skills, hints and the check of each call see no other server: a hidden name is a
// name that no server lists. The saved functions are not in the config, so their readers pass them through `functionsInView`.

import type { DownstreamTool, ServerState } from './catalog.ts'
import type { Config, ServerKey } from './config.ts'
import { usedFunctions, type SavedFunction } from './functions.ts'
import type { ViewTool } from './viewtools.ts'
import { parseHint } from './hints.ts'
import type { SkillHintFile } from './skills.ts'
import { matches, printable, type Policy } from './policy.ts'
import { renameTool, splitToolName, type StoredShape } from './protocol.ts'
import { WORKSPACE_KEY } from './workspace.ts'

// A view can give a server another name (`from`), so twins share one saved function and one hint file. There are two names,
// and one boundary between them. The model reads and writes the name of the view (`ViewKey`): `modelConfig` renames the config
// for the run and the search, and `narrowDownstream` the links. The person's side keeps the key of `mcpServers` (`ServerKey`):
// the rules (`Guards.renamed` in `decide`), the run log, the learned shapes, the approval prompt, the `allow` lines, and each
// link with its login, its tool list and its broker key. A view name is never the key of another server, so renaming a name
// that is renamed already changes nothing.

declare const viewKeyBrand: unique symbol

/** The name that the model writes for a server of a view. It is the key of `mcpServers` only when the view does not rename it. */
export type ViewKey = string & { readonly [viewKeyBrand]: true }

/** A server of a view: its key in `mcpServers`, and the globs over its tool names, or undefined for all of its tools. */
export type ViewServer = { readonly from: ServerKey; readonly tools: readonly string[] | undefined }

/**
 * A view: its name, its servers by the names that the model writes, every other key of the config (`workspace` among them
 * when the config has the section), and its rules. Read one time, at the start.
 */
export type Virtual = {
  readonly name: string
  readonly description?: string
  /** The saved functions that are tools of their own, by tool name. */
  readonly tools?: ReadonlyMap<string, ViewTool>
  readonly servers: ReadonlyMap<ViewKey, ViewServer>
  readonly hidden: ReadonlySet<ServerKey>
  /** The rules of the view: `deny` and `ask` only (`parseVirtual`). */
  readonly policy: Policy
}

const NAME = /^[a-z0-9-]{1,32}$/

export const isVirtualName = (name: unknown): name is string => typeof name === 'string' && NAME.test(name)

const serverOf = (view: Virtual, name: string): ViewServer | undefined => view.servers.get(name as ViewKey)

/** True when the model's name `name` is a server of the view. No view is the flat config, which holds every server. */
export const inView = (view: Virtual | undefined, name: string): boolean =>
  view === undefined || serverOf(view, name) !== undefined

/**
 * True when the view holds the tool `tool` of the server that the model calls `name`: a glob of the server matches the tool
 * name, by its exact case.
 */
export const inViewTool = (view: Virtual | undefined, name: string, tool: string): boolean => {
  if (view === undefined) return true
  const server = serverOf(view, name)
  if (server === undefined) return false
  return server.tools === undefined || server.tools.some(glob => matches(glob, tool))
}

/** The key in `mcpServers` of the server that the model calls `name`. A name that the view does not have stays. */
export const realKey = (view: Virtual | undefined, name: ServerKey): ServerKey =>
  (view && serverOf(view, name)?.from) ?? name

/** The server keys of the view, for the commands that speak of the config. */
export const realKeys = (view: Virtual): ServerKey[] => [...view.servers.values()].map(s => s.from)

/** Each server that the view renames: its view name, then its key. */
const renamedOf = (view: Virtual): [ViewKey, ServerKey][] =>
  [...view.servers].flatMap(([name, { from }]) => (name === (from as string) ? [] : [[name, from]]))

/** The name that the model writes for the server `key`: its view name, else the key. */
export const viewKey = (view: Virtual | undefined, key: string): string =>
  (view && renamedOf(view).find(([, from]) => from === key)?.[0]) ?? key

/** `inViewTool` by the key of the server, for the commands that speak of the config. */
export const inViewKey = (view: Virtual | undefined, key: string, tool: string): boolean =>
  inViewTool(view, viewKey(view, key), tool) && (view === undefined || serverOf(view, viewKey(view, key))!.from === key)

const toView = (view: Virtual): ReadonlyMap<string, string> =>
  new Map(renamedOf(view).map(([name, from]) => [from, name]))

/**
 * The config of a view as the model reads it: its servers, bridges and search aliases by the view names, and the guards that
 * turn a name back into its key for the rules. The links take the config of `narrowConfig`, which keeps the keys.
 */
export const modelConfig = (config: Config): Config => {
  const view = config.virtual
  if (view === undefined || renamedOf(view).length === 0) return config
  const names = toView(view)
  const name = (key: ServerKey): ServerKey => viewKey(view, key) as ServerKey
  const { searchAliases } = config
  return {
    ...config,
    servers: new Map([...config.servers].map(([key, entry]) => [name(key), entry])),
    bridges: new Set([...config.bridges].map(name)),
    guards: { ...config.guards, renamed: new Map(renamedOf(view)) },
    ...(searchAliases && {
      searchAliases: new Map(
        [...searchAliases].map(([k, t]) => [k, { server: name(t.server), tool: renameTool(names, t.tool) }]),
      ),
    }),
  }
}

/**
 * The stored shapes as the model names the tools: those of the servers of the view. The file keeps the keys, so twins that a
 * view gives one name never share a shape.
 */
export const viewShapes = <S extends Readonly<Record<string, StoredShape>>>(
  stored: S,
  view: Virtual | undefined,
): S => {
  if (view === undefined || renamedOf(view).length === 0) return stored
  const froms = new Set<string>([...view.servers.values()].map(s => s.from))
  const names = toView(view)
  return Object.fromEntries(
    Object.entries(stored).flatMap(([tool, shape]) =>
      froms.has(splitToolName(tool)?.server ?? '') ? [[renameTool(names, tool), shape]] : [],
    ),
  ) as S
}

/** The shapes of a run by the server keys, as the file keeps them. */
export const realShapes = (
  learned: ReadonlyMap<string, StoredShape>,
  view: Virtual | undefined,
): Map<string, StoredShape> => {
  const names = view && new Map<string, string>(renamedOf(view))
  return new Map([...learned].map(([tool, shape]) => [renameTool(names, tool), shape]))
}

/** The Workspace tools that the view has, for the texts that name them. Undefined with no view. */
export const workspaceShows = (view: Virtual | undefined): ((tool: string) => boolean) | undefined =>
  view && (tool => inViewTool(view, WORKSPACE_KEY, tool))

// The lists that a view filtered already: each states() of a run asks again, and a list changes only as a new array.
// Two entries with the same launch can share one stored array, so the server key is part of the cache key.
const filtered = new WeakMap<readonly DownstreamTool[], Map<Virtual, Map<string, DownstreamTool[]>>>()

/** The tools of the server `key` (of `mcpServers`) that the view has. */
export const shownTools = (
  view: Virtual | undefined,
  key: string,
  tools: readonly DownstreamTool[],
): readonly DownstreamTool[] => {
  if (view === undefined) return tools
  let byView = filtered.get(tools)
  if (byView === undefined) filtered.set(tools, (byView = new Map()))
  let byKey = byView.get(view)
  if (byKey === undefined) byView.set(view, (byKey = new Map()))
  let shown = byKey.get(key)
  if (shown === undefined) byKey.set(key, (shown = tools.filter(t => inViewKey(view, key, t.name))))
  return shown
}

/** The states, by their server keys, with the tools of the view only. */
export const narrowStates = <S extends ServerState>(states: readonly S[], view: Virtual | undefined): S[] =>
  states.map(s => ('tools' in s ? { ...s, tools: shownTools(view, s.key, s.tools) } : s))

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
  const froms = new Set<string>([...view.servers.values()].map(s => s.from))
  const bridges = new Set([...all].filter(key => froms.has(key)))
  const section = froms.has(WORKSPACE_KEY) ? workspace : undefined
  return {
    ...rest,
    servers: new Map([...servers].filter(([key]) => froms.has(key))),
    bridges,
    guards: { bridges, workspace: section !== undefined, ...(view.policy.length > 0 && { view: view.policy }) },
    ...(section !== undefined && { workspace: section }),
    ...(searchAliases && {
      searchAliases: new Map(
        [...searchAliases].filter(([, t]) => inViewKey(view, t.server, splitToolName(t.tool)?.name ?? '')),
      ),
    }),
    virtual: view,
  }
}

// Each full tool name that a text writes. A tool part that is not whole (`*`, `${`, or a string that the code adds to)
// names no tool. A full stop, a colon or a slash at its end is of the sentence, and a string that ends in a colon or `?`
// before `+` holds a whole name (`"mcp__a__b:" + e`).
const FULL_NAME = /mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__((?:(?!\/mcp__)[A-Za-z0-9_./:?*$-])*)(["'`]\s*\+)?/g
// `tools.<key>.<tool>` and `tools["<key>"]["<tool>"]` of the runner: the same full name in its other form.
const TOOLS_NAME =
  /(?<![\w$.])tools(?:\??\.([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`\]]+)["'`]\s*\])\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`\]$]+)["'`]\s*\])/g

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

// True when the view has the tool that `written` names in prose. After a snake_case name that the view has, `.items`, `-based`
// or `/other` is of the sentence; after any other name it is part of the tool name. A quoted name in code is read whole.
const writtenInView = (view: Virtual, server: string, written: string): boolean => {
  if (inViewTool(view, server, written)) return true
  const head = /^([A-Za-z0-9]+(?:_[A-Za-z0-9]+)+)[./-]/.exec(written)?.[1]
  return head !== undefined && inViewTool(view, server, head)
}

// The `tools.<key>.<tool>` names of a text, as [key, tool].
const toolsNames = (text: string) => [...text.matchAll(TOOLS_NAME)].map(m => [m[1] ?? m[2]!, m[3] ?? m[4]!] as const)

// The first full name of a tool that the globs of a view hide, in the code or the description. A bare tool name is a common
// word, and is no reason.
const hiddenTool = (view: Virtual, description: string, code: string): string | undefined => {
  const full = (text: string, code: boolean) =>
    [...text.matchAll(FULL_NAME)]
      .filter(m => m[3] === undefined || /[:?]$/.test(m[2]!))
      .map(m => {
        const quoted =
          code && /["'`]/.test(text.charAt(m.index - 1)) && /["'`]/.test(text.charAt(m.index + m[0].length))
        return { server: m[1]!, tool: m[2]!.replace(/[./:?]+$/, ''), whole: quoted }
      })
  const tools = (text: string, code: boolean) =>
    toolsNames(text).map(([server, tool]) => ({ server, tool, whole: code }))
  const hit = [
    ...full(description, false),
    ...full(code, true),
    ...tools(description, false),
    ...tools(code, true),
  ].find(
    ({ server, tool, whole }) =>
      tool !== '' &&
      !/[*$]/.test(tool) &&
      inView(view, server) &&
      !(whole ? inViewTool(view, server, tool) : writtenInView(view, server, tool)),
  )
  return hit && `mcp__${hit.server}__${hit.tool}`
}

/** The first server or filtered tool named outside the view, for a saved function and its finished tool listing. */
export const namedOutside = (view: Virtual, text: string, code = ''): string | undefined =>
  [...text.matchAll(FULL_NAME)].find(m => !inView(view, m[1]!))?.[1] ??
  toolsNames(text).find(([server]) => !inView(view, server))?.[0] ??
  hiddenTool(view, text, code)

/**
 * The first full tool name `mcp__<server>__<tool>` that `text` writes and that the view does not have: its server or its
 * globs leave it out, or its server lists no such tool. `listed` gives the tool names of a server in the view, or undefined
 * when they are not known now. A pattern names no tool. A name also counts when a part of it that ends before `.`, `/` or
 * `-` is a tool of the view, as in `.items` or `-based`. A hidden tool gets the answer of one that does not exist.
 */
export const missingName = (
  view: Virtual,
  text: string,
  listed: (server: string) => readonly string[] | undefined,
): string | undefined => {
  const trimmed = (name: string) => name.replace(/[./:?-]+$/, '')
  for (const match of text.matchAll(FULL_NAME)) {
    const server = match[1]!
    let tool = trimmed(match[2]!)
    // The `*` and `_` of Markdown directly before the name close after it, so they are no part of a pattern or a name.
    const marks = [.../[*_]*$/.exec(text.slice(0, match.index))![0]].reverse().join('')
    if (marks !== '' && tool.endsWith(marks)) tool = trimmed(tool.slice(0, -marks.length))
    // A bold phrase can open before other words and close after the name.
    tool = trimmed(tool.replace(/\*\*$/, ''))
    if (tool === '' || /[*$]/.test(tool)) continue
    // The whole name, and each part that ends before a separator.
    const parts = [tool, ...[...tool.matchAll(/[./-]/g)].map(cut => tool.slice(0, cut.index))]
    const names = listed(server)
    const has = (part: string) => inViewTool(view, server, part) && names?.includes(part) !== false
    if (!parts.some(has)) return `mcp__${server}__${tool}`
  }
  return undefined
}

// Code can also mention a hidden key on its own, including the original key of a renamed server.
const hiddenIn = (view: Virtual, f: SavedFunction, keys: ReadonlySet<string>): string | undefined =>
  keyIn(f.code, keys) ?? namedOutside(view, f.description, f.code)

/**
 * What `functionsInView` says of each function that it leaves out. `key` is a server key, or the full name of a hidden tool.
 * `shownAs` is the view name of a key that the view renames.
 */
export type Dropped = (name: string, key: string, holder: string, shownAs?: string) => void

/** Why a view leaves a saved function out, after its name: who holds the key or tool, and what it is (`Dropped` gives both). */
export const leftOutWhy = (name: string, key: string, holder: string, shownAs?: string): string => {
  const who = holder === name ? 'it' : `lib.${holder}, which it takes,`
  const what = key.startsWith('mcp__') ? 'tool' : 'server'
  return `${who} names the ${what} ${key}, ${shownAs === undefined ? 'outside it' : `which the view calls ${shownAs}`}`
}

/**
 * The saved functions that a view has: those where neither the function nor one that it takes from `lib` holds the key of a hidden
 * server in its code, a tool of one in its description, or the full name of a hidden tool. `dropped` gets each other one: its
 * name, the key or tool that hid it and the function that holds it. A name that the code builds from parts is not seen here: the
 * call itself is then refused.
 */
export const functionsInView = (
  functions: SavedFunction[],
  view: Virtual | undefined,
  dropped: Dropped = () => {},
): SavedFunction[] => {
  if (view === undefined) return functions
  const all = new Map(functions.map(f => [f.name, f]))
  const keys = new Set<string>([...view.hidden, ...renamedOf(view).map(([, from]) => from)])
  return functions.filter(f => {
    for (const holder of [f.name, ...usedFunctions(f.code, all)]) {
      const key = hiddenIn(view, all.get(holder)!, keys)
      if (key === undefined) continue
      const shownAs = viewKey(view, key)
      dropped(f.name, key, holder, ...(shownAs === key ? [] : [shownAs]))
      return false
    }
    return true
  })
}

/** The tools that the bundled hints name (a test reads each bundled hint and fails on a name that is not here). */
export const HINTED_TOOLS = [
  'analyze_datadog_logs',
  'atlassianUserInfo',
  'getAccessibleAtlassianResources',
  'getJiraIssue',
  'searchJiraIssuesUsingJql',
  'search_datadog_logs',
]

/**
 * The hint files that a view shows. A bullet of a bundled file that names a tool which the view hides is left out, and a file
 * with no bullet left with it. The person's files stay whole. The servers of a file are those of its `servers` line that the
 * view has, else (a file that applies by `identify`) every server of the view.
 */
export const viewHints = (files: readonly SkillHintFile[], view: Virtual | undefined): readonly SkillHintFile[] => {
  if (view === undefined) return files
  return files.flatMap(file => {
    if (file.scope !== 'bundled') return [file]
    const [head, ...bullets] = file.text.split(/^(?=- )/m)
    const named = parseHint(file.text, file.file, file.scope).servers.map(s => s.toLowerCase())
    const all = [...view.servers.keys()]
    // A bundled file names a server by its usual key, which a view can have under another name.
    const own = all.filter(key => [key, view.servers.get(key)!.from].some(k => named.includes(k.toLowerCase())))
    const keys = own.length > 0 ? own : all
    const kept = bullets.filter(bullet =>
      HINTED_TOOLS.every(
        tool => !new RegExp(`\\b${tool}\\b`).test(bullet) || keys.some(key => inViewTool(view, key, tool)),
      ),
    )
    if (kept.length === bullets.length) return [file]
    return kept.length === 0 ? [] : [{ ...file, text: head + kept.join('') }]
  })
}
