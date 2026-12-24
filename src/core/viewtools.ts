// The tools of a view that are saved functions (issue #203, docs/configuration.md): what tools/list holds for them and the program
// of one call. A tool is only another spelling of `return await lib.<name>(<args>)`: the run checks it as any program.

import { signatureOf, usedFunctions, type SavedFunction } from './functions.ts'
import { clean } from './skills.ts'
import { functionsInView, namedOutside, type Virtual } from './virtual.ts'

export type ViewTool = { readonly function: string; readonly input?: Readonly<Record<string, unknown>> }

/** The added tools of one view, as JSON. A longer list is an error: a cut would drop what a tool takes or does. */
export const MAX_LISTING_CHARS = 4000

export type PlannedTool = {
  readonly name: string
  readonly fn: SavedFunction
  readonly listed: {
    readonly name: string
    readonly description: string
    readonly inputSchema: Readonly<Record<string, unknown>>
    readonly _meta: { readonly 'anthropic/alwaysLoad': true }
  }
}

// A client can refuse a whole list for half a surrogate pair. A description also loses its invisible characters.
const tidy = (value: unknown, key?: string): unknown => {
  if (typeof value === 'string') return (key === 'description' || key === 'title' ? clean(value) : value).toWellFormed()
  if (Array.isArray(value)) return value.map(v => tidy(v))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tidy(v, k)]))
}

/**
 * The tools of a view from the saved functions that there are now, with the functions that they run: those of the view, taken
 * one time, so a tool never runs other code than the one that its list shows. Or why a tool cannot be served, by its place.
 */
export const planViewTools = (
  view: Virtual,
  saved: readonly SavedFunction[],
):
  | { readonly ok: true; readonly tools: readonly PlannedTool[]; readonly functions: readonly SavedFunction[] }
  | { readonly ok: false; readonly errors: readonly string[] } => {
  const left = new Map<string, string>()
  const inside = functionsInView([...saved], view, (name, key, holder) => {
    const who = holder === name ? 'it' : `lib.${holder}, which it uses,`
    left.set(name, `lib.${name} is left out of this virtual server: ${who} names the server ${key}, outside it`)
  })
  const byName = new Map(inside.map(f => [f.name, f]))
  const errors: string[] = []
  const used = new Set<string>()
  const tools: PlannedTool[] = []
  for (const [name, tool] of view.tools ?? []) {
    const place = `virtual.${view.name}.tools.${name}`
    const fn = byName.get(tool.function)
    if (fn === undefined) {
      errors.push(
        `${place}: ${left.get(tool.function) ?? `no saved function ${tool.function}: its file is missing, or it was skipped`}`,
      )
      continue
    }
    // The schema is the person's own text, and the model reads it: a tool name of a server outside the view stays out.
    const outside = tool.input && namedOutside(view, JSON.stringify(tool.input))
    if (outside !== undefined) {
      errors.push(`${place}.input: names the server ${outside}, which is outside this virtual server`)
      continue
    }
    for (const n of [fn.name, ...usedFunctions(fn.code, byName)]) used.add(n)
    const what = clean(fn.description).toWellFormed()
    tools.push({
      name,
      fn,
      listed: {
        name,
        description:
          tool.input === undefined
            ? `${what}\nParameters of the arguments object: ${clean(signatureOf(fn.code)).toWellFormed()}`
            : what,
        inputSchema: { ...(tidy(tool.input ?? {}) as Record<string, unknown>), type: 'object' },
        _meta: { 'anthropic/alwaysLoad': true },
      },
    })
  }
  const chars = JSON.stringify(tools.map(t => t.listed)).length
  if (chars > MAX_LISTING_CHARS)
    errors.push(
      `virtual.${view.name}.tools: the list of these tools is ${chars} characters, more than ${MAX_LISTING_CHARS}: shorten an input schema, or take a tool out`,
    )
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, tools, functions: inside.filter(f => used.has(f.name)) }
}
