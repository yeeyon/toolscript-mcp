// `toolscript-mcp functions check` and `functions try` (issue #278), as pure data: a draft read with the reason, the tools and the names
// that its code holds, the plan of a trial and the lines that are printed. This file reads nothing and imports no Node module. The
// commands read one file that they are given and write no function file and no config.

import { parseFunctionWhy, type SavedFunction } from './functions.ts'
import { printableText, type Action } from './policy.ts'
import { SERVER_NAME } from './tools.ts'
import { isCallable, literalCalls } from './protocol.ts'
import { callBlock, ownDescription } from './skills.ts'

/** The largest draft that is read, the largest arguments file, and the most characters of a result that are printed. */
export const MAX_DRAFT_BYTES = 65_536
export const MAX_ARGS_BYTES = 4096
export const MAX_RESULT_CHARS = 2000

/** A draft as text, with `\r\n` read as `\n`, as a function or the reason that it is not one. */
export const explainDraft = (
  text: string,
): { readonly ok: true; readonly fn: SavedFunction } | { readonly ok: false; readonly reason: string } =>
  parseFunctionWhy(text.replace(/\r\n/g, '\n'), 'draft')

/** The tools that the code names as a literal, once each, in the order of their first call. Names of the toolscript server are left out. */
export const toolsNamed = (code: string): string[] => [
  ...new Set(literalCalls(code).flatMap(c => (isCallable(c.tool, SERVER_NAME) ? [c.tool] : []))),
]

/** True when the code holds a name that is not a literal: a name built at run time, a variable, or the `tools` object. */
export const buildsNames = (code: string): boolean => {
  const callCount = (code.match(/(?<![\w$.])call(?![\w$])/g) ?? []).length
  return callCount > literalCalls(code).length || /(?<![\w$.])tools(?![\w$])/.test(code)
}

export type CheckReport = {
  readonly fn: SavedFunction
  readonly sha: string
  readonly tools: readonly { readonly tool: string; readonly action: Action }[]
  readonly dynamic: boolean
}

/**
 * The lines of `functions check`: the name, the shape of a call (parameter names only), whether the description is one of its own, the
 * SHA-256 of the file, each tool with the decision of the policy, and whether a name is built at run time. No code, no default of a
 * parameter, no description and no path.
 */
export const checkLines = ({ fn, sha, tools, dynamic }: CheckReport): string[] => {
  const own = ownDescription(fn.description)
  // A function with the front matter field `skill: off` has no skill and no description check (the field lands in its own change).
  const off = (fn as SavedFunction & { readonly skill?: string }).skill === 'off'
  return [
    `function: ${printableText(fn.name)}`,
    `call: ${callBlock(fn).replace(/^return await /, '')}`,
    off
      ? 'description: skill off'
      : own.ok
        ? 'description: own description'
        : `description: no description of its own: ${own.reason}`,
    `sha256: ${sha}`,
    `tools: ${tools.length === 0 ? 'none' : tools.map(t => `${t.tool} ${t.action}`).join(', ')}`,
    `names built at run time: ${dynamic ? 'yes' : 'no'}`,
  ]
}

/** The arguments of a trial: one JSON object of at most MAX_ARGS_BYTES bytes. */
export const argsFrom = (
  text: string,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly reason: string } => {
  const bytes = encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, 'x').length
  if (bytes > MAX_ARGS_BYTES)
    return { ok: false, reason: `the arguments file is ${bytes} bytes, more than ${MAX_ARGS_BYTES} bytes` }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'the arguments file is not valid JSON' }
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    return { ok: false, reason: 'the arguments file must hold one JSON object' }
  return { ok: true, value: v as Record<string, unknown> }
}

/** The program of a trial: one call of the function with the arguments. */
export const tryProgram = (name: string, args: Record<string, unknown>): string =>
  `return await lib.${name}(${JSON.stringify(args)})`

/**
 * The tools that a trial does not run without `--writes`: those that their server lists and does not mark `read-only`. `hintOf` gives the
 * mark of a tool, or undefined for a tool that its server does not list: the check before a run reports that one.
 */
export const writeTools = (tools: readonly string[], hintOf: (tool: string) => string | undefined): string[] =>
  tools.filter(t => {
    const hint = hintOf(t)
    return hint !== undefined && hint !== 'read-only'
  })

/** The line of a trial that is not run because of tools that are not read-only. */
export const notRun = (tools: readonly string[]): string =>
  `not run: ${tools.join(', ')} ${tools.length === 1 ? 'is' : 'are'} not marked read-only by ${tools.length === 1 ? 'its server' : 'their servers'}. A trial changes nothing downstream unless you run it again with --writes.`

/** Why a draft cannot take its name: another function file of the folder holds it. `own` is the file name of the draft in the folder, if it is that file. */
export const takenBy = (
  name: string,
  others: readonly { readonly file: string; readonly name: string }[],
  own: string | undefined,
): string | undefined => {
  const other = others.find(o => o.name === name && o.file !== own)
  return other === undefined ? undefined : `the name ${name} is taken by the function file ${other.file}`
}

/** The lines of a trial that ran: ok or failed with the seconds, the calls for each tool, the result or the error, and the hash. */
export const resultLines = (r: {
  readonly ok: boolean
  readonly seconds: number
  readonly calls: ReadonlyMap<string, number>
  readonly text: string
  readonly sha: string
}): string[] => {
  const shown = printableText(r.text)
  const text =
    shown.length > MAX_RESULT_CHARS
      ? `${shown.slice(0, MAX_RESULT_CHARS)}... (${shown.length - MAX_RESULT_CHARS} more characters)`
      : shown
  return [
    `${r.ok ? 'ok' : 'failed'} (${r.seconds.toFixed(1)} s)`,
    `calls: ${r.calls.size === 0 ? 'none' : [...r.calls].map(([tool, n]) => `${printableText(tool)} x${n}`).join(', ')}`,
    `${r.ok ? 'result' : 'error'}: ${text}`,
    `sha256: ${r.sha}`,
  ]
}
