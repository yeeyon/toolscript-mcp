// The tools of a view (src/core/viewtools.ts) in the process that serves it: read one time at the start, and the check of
// the arguments of a call against the input of the tool, with the JSON schema validator of the SDK.

import type { Config } from '../core/config.ts'
import { narrowConfig } from '../core/virtual.ts'
import type { SavedFunction } from '../core/functions.ts'
import { tryProgram } from '../core/functionstry.ts'
import { errorText } from '../core/protocol.ts'
import { planViewTools, type PlannedTool } from '../core/viewtools.ts'
import { AjvJsonSchemaValidator } from './sdk/server.ts'
import { readFunctions } from './skills.ts'

export type NativeTool = {
  readonly listed: PlannedTool['listed']
  /**
   * The program of one call, or why the arguments are refused. Nothing runs on a refusal. `checked` is the program with no
   * arguments: the check before a run reads it, so that the arguments are data only.
   */
  readonly program: (
    args: Record<string, unknown>,
  ) => Promise<
    | { readonly ok: true; readonly code: string; readonly checked: string }
    | { readonly ok: false; readonly reason: string }
  >
}

export type ViewTools = {
  readonly tools: ReadonlyMap<string, NativeTool>
  /** The only saved functions that the run of a call sees: those of the view at the start. */
  readonly functions: readonly SavedFunction[]
}

const MAX_WHY_CHARS = 200

const DIALECT = 'https://json-schema.org/draft/2020-12/schema'

// A validator of its own for each schema: one that is shared keeps each `$id`, and checks a second schema of an `$id` as
// the first. Its check answers at once, and it throws on a schema that does not compile.
const validatorOf = (schema: Record<string, unknown>) => new AjvJsonSchemaValidator().getValidator(schema)

// The messages of the validator name the field and the rule, and hold no value of what was checked.
const said = (message: string, what: string): string => message.replace(/\bdata\b(?=\/| must)/g, what)

/** Why a tool of the views `names` of the whole config cannot be served: what a start of each view would say. No server starts. */
export const viewToolFaults = (config: Config, home: string, names: readonly string[]): string[] =>
  names.flatMap(name => {
    const loaded = loadViewTools(narrowConfig(config, name)!, home, () => {})
    return loaded.ok ? [] : loaded.errors
  })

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
  const meta = validatorOf({ $ref: DIALECT })
  for (const { name, fn, listed } of plan.tools) {
    const place = `virtual.${view.name}.tools.${name}.input`
    const written = view.tools.get(name)!.input
    // The compile does not check this, and the list holds the schema as it is written.
    const checked = written === undefined ? undefined : meta(written)
    if (checked?.valid === false) {
      errors.push(`${place}: not a JSON schema: ${said(checked.errorMessage, 'input')}`)
      continue
    }
    let validate: ReturnType<typeof validatorOf>
    try {
      validate = validatorOf(listed.inputSchema)
    } catch (err) {
      errors.push(`${place}: not a usable JSON schema: ${errorText(err)}`)
      continue
    }
    const refused = (why: string) => ({ ok: false as const, reason: `not run: ${why}. The function did not run.` })
    tools.set(name, {
      listed,
      program: async args => {
        // A check or a print of the arguments can throw, as on a nesting that is too deep: the call is refused.
        try {
          const fits = validate(args)
          if (!fits.valid) {
            const why = said(fits.errorMessage, 'arguments').slice(0, MAX_WHY_CHARS).toWellFormed()
            return refused(`the arguments do not fit the input of ${name}: ${why}`)
          }
          const code = tryProgram(fn.name, args)
          // In an object literal of a program, this key sets the prototype: the function would read what no check saw.
          if (code.includes('"__proto__":')) return refused(`the arguments of ${name} hold a key __proto__`)
          return { ok: true, code, checked: tryProgram(fn.name, {}) }
        } catch {
          return refused(`the arguments of ${name} cannot be checked against its input`)
        }
      },
    })
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, viewTools: { tools, functions: plan.functions } }
}
