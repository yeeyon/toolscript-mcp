// The tools of a view that are saved functions (issue #203, docs/configuration.md): what tools/list holds for them and the program
// of one call. A tool is only another spelling of `return await lib.<name>(<args>)`: the run checks it as any program.

import { signatureOf, usedFunctions, type SavedFunction } from './functions.ts'
import { printableText } from './policy.ts'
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

// The keys of a schema whose value is data and not schema: a key `description` inside is no prose.
const LITERAL: ReadonlySet<string> = new Set(['enum', 'const', 'default', 'examples'])

// An input as the list shows it. A client can refuse a whole list for half a surrogate pair. A `description` or `title` is
// prose and is cleaned. Any other text is a name or a value that a caller copies: one that a cleaning would change is put in
// `changed`, by its place, and is never changed (the rule of the tools shown before a search).
const tidy = (value: unknown, place: string, changed: string[], key?: string, literal = false): unknown => {
  if (typeof value === 'string') {
    const cleaned = clean(value).toWellFormed()
    if (!literal && (key === 'description' || key === 'title')) return cleaned
    if (cleaned !== value) changed.push(place)
    return value
  }
  if (Array.isArray(value)) return value.map((v, i) => tidy(v, `${place}[${i}]`, changed, undefined, literal))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const at = `${place}.${k}`
      if (clean(k).toWellFormed() !== k) changed.push(at)
      // Under `properties`, a key is the name of a property, also when it reads as a keyword.
      return [k, tidy(v, at, changed, k, literal || (key !== 'properties' && LITERAL.has(k)))]
    }),
  )
}

const outsideName = (key: string) => (key.startsWith('mcp__') ? `tool ${key}` : `server ${key}`)

// Read the keys and values before JSON escapes the quotes of tools["server"]["tool"].
const outsideListing = (view: Virtual, value: unknown): string | undefined => {
  if (typeof value === 'string') return namedOutside(view, value)
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const outside = namedOutside(view, key) ?? outsideListing(view, item)
      if (outside !== undefined) return outside
    }
  }
  return undefined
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
    left.set(name, `lib.${name} is left out of this virtual server: ${who} names the ${outsideName(key)}, outside it`)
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
    const changed: string[] = []
    const input = tidy(tool.input ?? {}, 'input', changed) as Record<string, unknown>
    if (changed.length > 0) {
      errors.push(
        `${place}.input: an invisible character or half a surrogate pair in a name or a value, at ${printableText(changed[0]!)}: remove it`,
      )
      continue
    }
    const what = clean(fn.description).toWellFormed()
    const listed = {
      name,
      description:
        tool.input === undefined
          ? `${what}\nParameters of the arguments object: ${clean(signatureOf(fn.code)).toWellFormed()}`
          : what,
      inputSchema: { ...input, type: 'object' },
      _meta: { 'anthropic/alwaysLoad': true },
    } as const
    // What the model reads is checked as it reads it: a cleaning can join a name that the text of a file held apart.
    const outside = outsideListing(view, listed)
    if (outside !== undefined) {
      errors.push(`${place}: its listing names the ${outsideName(outside)}, which is outside this virtual server`)
      continue
    }
    for (const n of [fn.name, ...usedFunctions(fn.code, byName)]) used.add(n)
    tools.push({ name, fn, listed })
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
