// `toolscript-mcp run` as pure data: the program of a file, the advice for a tool that the policy stops, the lines for stderr and
// the check of the one value for stdout. This file reads nothing and imports no Node module.

import { PLAIN_NAME, allowCommand, planAllow, type CommandStart } from './commands.ts'
import { decide, printableText, type Guards, type Policy } from './policy.ts'
import { MAX_FILE_SIZE, renameTool } from './protocol.ts'
import type { CallLog } from './runlog.ts'

/** The most characters of the console lines of a program that go to stderr. */
const MAX_CONSOLE_CHARS = 64_000

/** The longest time limit that `--timeout` takes, in seconds. */
export const MAX_RUN_SECONDS = 3600

/** The value of `--timeout` as seconds, or undefined when it is not a whole number from 1 to MAX_RUN_SECONDS. */
export const timeoutFrom = (text: string): number | undefined => {
  const seconds = /^\d+$/.test(text) ? Number(text) : 0
  return seconds >= 1 && seconds <= MAX_RUN_SECONDS ? seconds : undefined
}

/**
 * The program of a file: `args` holds the arguments, and the text of the file runs in a block, so it can declare its own `args` and
 * its line numbers stay.
 */
export const fileProgram = (code: string, args: Record<string, unknown>): string =>
  `const args = ${JSON.stringify(args)}; {${code}\n}`

/** The tools that the policy does not allow with no person, in the order given. */
export const notAllowed = (policy: Policy, guards: Guards, tools: readonly string[]): string[] =>
  tools.filter(t => decide(policy, guards, t).action !== 'allow')

/** Why a run that cannot ask is not made, and for each tool the `allow` command that would permit it, or why there is none. */
export const allowAdvice = (
  policy: Policy,
  guards: Guards,
  tools: readonly string[],
  start: CommandStart,
): string[] => [
  'not run: the policy does not allow these tools, and run cannot ask a person. No server was connected and no call was made.',
  ...tools.flatMap(tool => {
    const { action } = decide(policy, guards, tool)
    const head = `- ${printableText(tool)}: ${action}`
    // `allow` writes the key of the server, not its name in a view.
    const real = renameTool(guards.renamed, tool)
    const [step] = planAllow(policy, guards, [real]).steps
    if (step?.kind === 'refuse')
      return [head, `    no command: ${step.why}. To allow it, edit the policy: ${step.edit}.`]
    if (!PLAIN_NAME.test(tool)) return [head, '    no command: the name holds a character that a command cannot carry.']
    if (!start.ok) return [head, ...start.lines]
    return [head, allowCommand(start, [real], false)]
  }),
  'Each command shows the change and prints the command that writes it.',
]

/** The line of a run that is not made because of tools that are not read-only. */
export const needsWrites = (tools: readonly string[]): string =>
  `not run: ${tools.join(', ')} ${tools.length === 1 ? 'is' : 'are'} not marked read-only by ${tools.length === 1 ? 'its server' : 'their servers'}. Run it again with --writes to let it change things.`

/** A background task lives as long as its host, and the host of `run` ends with the program. */
export const TASK_ENDED =
  'the background task ended with this run. To wait for it, read it with read_task in the same program and set --timeout.'

/** True when a program started a background task and never read it, so it did not wait for the end. */
export const endedTask = (calls: readonly CallLog[]): boolean => {
  const ran = (tool: string) => calls.some(c => c.ok && c.tool === tool)
  return ran('mcp__workspace__start_task') && !ran('mcp__workspace__read_task')
}

/** The console lines and the calls of a run, for stderr. */
export const reportLines = (logs: readonly string[], calls: readonly CallLog[]): string[] => {
  const text = logs.join('\n')
  const cut = text.length > MAX_CONSOLE_CHARS ? `${text.slice(0, MAX_CONSOLE_CHARS)}... (console cut)` : text
  const counts = new Map<string, { all: number; failed: number }>()
  for (const c of calls) {
    const n = counts.get(c.tool) ?? { all: 0, failed: 0 }
    counts.set(c.tool, { all: n.all + 1, failed: n.failed + (c.ok ? 0 : 1) })
  }
  const list = [...counts].map(
    ([tool, n]) => `${printableText(tool)} x${n.all}${n.failed > 0 ? ` (${n.failed} failed)` : ''}`,
  )
  return [
    ...(logs.length === 0 ? [] : cut.split('\n').map(printableText)),
    `calls: ${list.length === 0 ? 'none' : list.join(', ')}`,
  ]
}

/**
 * The text for stdout of the JSON text that the sandbox sent: one value and a line end, or why nothing is written. The characters
 * that JSON leaves raw and a terminal can act on are escaped, so the value does not change.
 */
export const stdoutText = (
  json: string,
  max: number = MAX_FILE_SIZE,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } => {
  if (json.length > max)
    return {
      ok: false,
      reason: `the result is ${json.length} characters of JSON, more than ${max}, the most that run prints (the size of one saveFile file): return less data, or save it with saveFile and return the path`,
    }
  try {
    JSON.parse(json)
  } catch {
    return { ok: false, reason: 'the result of the sandbox is not JSON' }
  }
  const safe = json.replace(/[\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return { ok: true, text: `${safe}\n` }
}
