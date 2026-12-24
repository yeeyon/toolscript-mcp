// The tools of a view (src/core/viewtools.ts) in the process that serves it: read one time at the start, and the check of
// the arguments of a call against the input of the tool, with the JSON schema validator of the SDK.

import type { Config } from '../core/config.ts'
import type { SavedFunction } from '../core/functions.ts'
import { tryProgram } from '../core/functionstry.ts'
import { errorText } from '../core/protocol.ts'
import { planViewTools, type PlannedTool } from '../core/viewtools.ts'
import { fromJsonSchema } from './sdk/server.ts'
import { readFunctions } from './skills.ts'

export type NativeTool = {
  readonly listed: PlannedTool['listed']
  /** The program of one call, or why the arguments are refused. Nothing runs on a refusal. */
  readonly program: (
    args: Record<string, unknown>,
  ) => Promise<{ readonly ok: true; readonly code: string } | { readonly ok: false; readonly reason: string }>
}

export type ViewTools = {
  readonly tools: ReadonlyMap<string, NativeTool>
  /** The only saved functions that the run of a call sees: those of the view at the start. */
  readonly functions: readonly SavedFunction[]
}

const MAX_WHY_CHARS = 200

/** The tools of the view of `config`, or why it cannot be served. No view, or a view with no tools, reads no file. */
export const loadViewTools = (
  config: Config,
  home: string,
  log: (line: string) => void,
):
  | { readonly ok: true; readonly viewTools?: ViewTools }
  | { readonly ok: false; readonly errors: readonly string[] } => {
  const view = config.virtual
  if (view?.tools === undefined || view.tools.size === 0) return { ok: true }
  const saved = readFunctions(home, log)
  const plan = planViewTools(view, saved)
  if (!plan.ok) return plan
  const tools = new Map<string, NativeTool>()
  const errors: string[] = []
  for (const { name, fn, listed } of plan.tools) {
    let schema: ReturnType<typeof fromJsonSchema>
    try {
      schema = fromJsonSchema(listed.inputSchema)
    } catch (err) {
      errors.push(`virtual.${view.name}.tools.${name}.input: not a usable JSON schema: ${errorText(err)}`)
      continue
    }
    const refused = (why: string) => ({ ok: false as const, reason: `not run: ${why}. The function did not run.` })
    tools.set(name, {
      listed,
      program: async args => {
        const checked = await schema['~standard'].validate(args)
        if (checked.issues !== undefined) {
          // The messages of the validator name the field and the rule, and hold no value of the arguments.
          const why = checked.issues.map(i => i.message.replace(/^data\b/, 'arguments')).join('; ')
          return refused(`the arguments do not fit the input of ${name}: ${why.slice(0, MAX_WHY_CHARS).toWellFormed()}`)
        }
        const code = tryProgram(fn.name, args)
        // In an object literal of a program, this key sets the prototype: the function would read what no check saw.
        if (code.includes('"__proto__":')) return refused(`the arguments of ${name} hold a key __proto__`)
        return { ok: true, code }
      },
    })
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, viewTools: { tools, functions: plan.functions } }
}
