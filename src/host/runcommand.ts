// `toolscript-mcp run <file.js>` and `run --fn <name>`: the program of a file, or a saved function, runs once with no client and no
// model, in the sandbox of a session, under its policy and guard. stdout gets only the result, as one JSON value, and everything
// else goes to stderr. Nobody can be asked, so what a session would ask about is not run.

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { commandStart } from '../core/commands.ts'
import { configPath, invalidReason, type ServerKey } from '../core/config.ts'
import { MAX_DRAFT_BYTES, MAX_ARGS_BYTES, argsFrom, tryProgram, withoutFooter } from '../core/functionstry.ts'
import { filesFolder } from '../core/paths.ts'
import { printableText } from '../core/policy.ts'
import { errorText, renameTool, splitToolName } from '../core/protocol.ts'
import { callDecision, markView, runLine, runRecord, type CallLog } from '../core/runlog.ts'
import { modelConfig } from '../core/virtual.ts'
import {
  MAX_RUN_SECONDS,
  TASK_ENDED,
  allowAdvice,
  endedTask,
  fileProgram,
  needsWrites,
  notAllowed,
  reportLines,
  stdoutText,
  timeoutFrom,
} from '../core/runcommand.ts'
import { createGuard } from './childguard.ts'
import { startHeartbeat } from './filesclean.ts'
import type { CheckIo } from './diagnose.ts'
import { leftOut, missingServers, planOne, readGiven, runOne } from './oneshot.ts'
import { appendRunLog } from './runlog.ts'
import { readFunctions } from './skills.ts'
import { loadViewConfig } from './start.ts'

export const RUN_USAGE =
  'usage: toolscript-mcp run <file.js> [--args <json file>] [--writes] [--timeout <seconds>] [--virtual <name>] [--config <path>]\n       toolscript-mcp run --fn <name> [--args <json file>] [--writes] [--timeout <seconds>] [--virtual <name>] [--config <path>]'

export type RunIo = CheckIo & {
  /** Writes the result to stdout. False when stdout was closed before the whole text. */
  readonly write: (text: string) => Promise<boolean>
  /** Tests only: ends the run. Without it, SIGINT, SIGTERM and SIGHUP end it. */
  readonly signal?: AbortSignal
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/** A given file as UTF-8 text, or why not. */
const readText = (
  file: string,
  max: number,
  what: string,
): { ok: true; text: string } | { ok: false; reason: string } => {
  const read = readGiven(file, max, what)
  if (!read.ok) return read
  try {
    return { ok: true, text: UTF8.decode(read.bytes) }
  } catch {
    return { ok: false, reason: `${what} ${printableText(file)} is not valid UTF-8` }
  }
}

/** Runs `run` with these arguments and returns the exit code. */
export const runRun = async (args: readonly string[], io: RunIo): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        config: { type: 'string' },
        virtual: { type: 'string', multiple: true },
        args: { type: 'string' },
        fn: { type: 'string' },
        writes: { type: 'boolean' },
        timeout: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    })
  } catch (err) {
    io.print(`${errorText(err)}\n${RUN_USAGE}`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    io.print(RUN_USAGE)
    return 0
  }
  if (positionals.length !== (values.fn === undefined ? 1 : 0)) {
    io.print(RUN_USAGE)
    return 2
  }

  const timeout = values.timeout === undefined ? undefined : timeoutFrom(values.timeout)
  if (values.timeout !== undefined && timeout === undefined) {
    io.print(`--timeout takes a whole number of seconds from 1 to ${MAX_RUN_SECONDS}\n${RUN_USAGE}`)
    return 2
  }

  const file = configPath(values.config, io.env, io.platform, io.home)
  const loaded = loadViewConfig(file, io.env, io.platform, values.virtual)
  if (!loaded.ok) {
    io.print(loaded.lines.join('\n'))
    return 1
  }
  // --timeout sets the limit of the whole program: the runner's timer, the host kill timer and the CPU limit all come from this one
  // value. The limit of a single call (sandbox.callTimeoutSeconds) stays.
  const config =
    timeout === undefined
      ? loaded.config
      : { ...loaded.config, sandbox: { ...loaded.config.sandbox, timeoutSeconds: timeout } }

  // The program, the plan and each line about a tool use the names of the view; only the links take the server keys.
  const seen = modelConfig(config)

  let callArgs: Record<string, unknown> = {}
  if (values.args !== undefined) {
    const text = readText(values.args, MAX_ARGS_BYTES, 'the arguments file')
    const value = text.ok ? argsFrom(text.text) : text
    if (!value.ok) {
      io.print(value.reason)
      return 1
    }
    callArgs = value.value
  }

  let program: string
  if (values.fn !== undefined) {
    // In a view, a function that reaches outside it is a function that nobody saved, as for a session.
    // The person asked for it by name, so a function that the view leaves out is told apart from one that nobody saved.
    const fn = readFunctions(io.home, () => {}).find(f => f.name === values.fn)
    const why = fn ? leftOut(fn, config.virtual, io.home) : `no saved function is named ${printableText(values.fn)}`
    if (why !== undefined) {
      io.print(why)
      return 1
    }
    program = tryProgram(values.fn, callArgs)
  } else {
    const text = readText(positionals[0]!, MAX_DRAFT_BYTES, 'the program file')
    if (!text.ok || text.text.trim() === '') {
      io.print(text.ok ? 'the program file is empty' : text.reason)
      return 1
    }
    program = fileProgram(text.text, callArgs)
  }
  const plan = planOne(program, seen, io.home)
  const startedAt = performance.now()

  const real = (tool: string): string => renameTool(seen.guards.renamed, tool)

  // A run that is refused here gets its line in the run log, as a refused run of a session does. No server was asked for its tools,
  // so only the names that the code holds are known.
  const refuse = async (lines: readonly string[], tools: readonly string[] = []): Promise<number> => {
    const text = lines.join('\n')
    io.print(text)
    if (config.log) {
      const calls = tools.map((tool): CallLog => {
        const decision = callDecision(seen.policy, seen.guards, new Set(), tool, new Set())
        const call = { tool, decision, ms: 0, ok: false, ...(decision !== 'allow' && { error: decision }) }
        // The mark reads the rules by the name of the view; the log names the server key, as for a session.
        return { ...markView(call, seen.policy, seen.guards), tool: real(tool) }
      })
      const record = runRecord({
        now: new Date(),
        id: randomUUID(),
        ms: performance.now() - startedAt,
        ending: 'refused',
        chars: text.length,
        calls,
        known: new Set(tools.map(real)),
        ...(config.virtual !== undefined && { virtual: config.virtual.name }),
        ...(plan.used.length > 0 && { functions: plan.used }),
      })
      await appendRunLog(io.home, runLine(record), io.print)
    }
    return 1
  }

  if (plan.built !== undefined) {
    const where = plan.built.name === undefined ? 'the program' : `lib.${plan.built.name}`
    return refuse([
      `not run: a name built at run time in ${where} cannot be checked before the run. Name each tool as a literal in call(...).`,
    ])
  }
  const missing = missingServers(plan.tools, seen, file)
  if (missing !== undefined) return refuse(missing.lines, missing.tools)
  const named = plan.tools.filter(t => splitToolName(t) !== undefined)
  // An entry with errors never connects, so no allow rule would help: the reason is the one of a session.
  const broken = [...new Set(named.map(t => splitToolName(t)!.server as ServerKey))].flatMap(key => {
    const entry = seen.servers.get(key)!
    return entry.kind === 'invalid'
      ? [
          `not run: the MCP server "${printableText(key)}" is not connected: ${printableText(invalidReason(entry.errors))}. No server was connected and no call was made.`,
        ]
      : []
  })
  if (broken.length > 0) return refuse(broken, named)
  const stopped = notAllowed(seen.policy, seen.guards, named)
  if (stopped.length > 0) {
    const start = commandStart(path.resolve(file), io.platform, io.launch, 'run')
    return refuse(allowAdvice(seen.policy, seen.guards, stopped, start), stopped)
  }

  const stop = new AbortController()
  let by: NodeJS.Signals | undefined
  const onSignal = (name: NodeJS.Signals) => {
    by ??= name
    stop.abort()
  }
  if (io.signal === undefined) for (const name of SIGNALS) process.on(name, onSignal)
  else io.signal.addEventListener('abort', () => onSignal('SIGINT'), { once: true })
  if (io.signal?.aborted) onSignal('SIGINT')
  // The files of saveFile go where a session puts them, and as there a server removes them after 7 days.
  const filesDir = path.resolve(filesFolder(io.home), randomUUID())
  // A run can work for hours: the sign of life of a server, so that no pass removes its folder. No pass runs here.
  const stopBeat = startHeartbeat({ own: filesDir })
  try {
    const out = await runOne({
      command: 'run',
      io,
      config,
      file,
      program,
      plan,
      writes: values.writes === true,
      notRun: needsWrites,
      filesDir,
      keepShapes: false,
      signal: stop.signal,
      guard: createGuard({ home: io.home, log: io.print }),
      log: line => {
        if (!line.startsWith('run_code: ')) io.print(line)
      },
    })
    if (out.kind === 'writes') return await refuse([needsWrites(out.tools)], out.tools)
    if (out.kind === 'unreachable')
      return await refuse([
        out.login === undefined
          ? `${out.key}: cannot connect: ${printableText(out.reason)}`
          : `${out.key}: needs an OAuth login. Run this command in a terminal, then run it again: ${out.login}`,
      ])
    const saved = () => {
      if (fs.existsSync(filesDir)) io.print(`files: ${printableText(filesDir)}`)
    }
    if (by !== undefined || out.kind === 'aborted') {
      saved()
      io.print(`stopped by ${by ?? 'a signal'}`)
      return 128 + os.constants.signals[by ?? 'SIGINT']
    }
    const value = out.value
    io.print(reportLines(value?.logs ?? [], out.calls).join('\n'))
    saved()
    if (value?.t !== 'done') {
      // A refusal of the host has no outcome of the sandbox: its text is the result text.
      const message = value === undefined ? withoutFooter(out.result.text) : value.message
      io.print(`error: ${message.split('\n').map(printableText).join('\n')}`)
      if (out.ending === 'timeout')
        io.print(
          `stopped at the time limit of ${config.sandbox.timeoutSeconds} s. --timeout <seconds> (1 to ${MAX_RUN_SECONDS}) sets the limit of a run.`,
        )
      return 1
    }
    if (endedTask(out.calls)) io.print(TASK_ENDED)
    const text = stdoutText(value.value)
    if (!text.ok) {
      io.print(text.reason)
      return 1
    }
    // A reader that does not read holds the write with no end. The children are closed by now, so from here a signal ends the process.
    for (const name of SIGNALS) process.removeListener(name, onSignal)
    if (!(await io.write(text.text))) {
      io.print('stdout was closed before the whole result')
      return 1
    }
    return 0
  } finally {
    stopBeat()
    for (const name of SIGNALS) process.removeListener(name, onSignal)
  }
}
