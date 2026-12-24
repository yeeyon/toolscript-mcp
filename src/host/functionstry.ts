// `toolscript-mcp functions check <file>` and `functions try <file> [--args <json file>] [--writes]` (issue #278). They read one function
// file that they are given, the draft of a function that is not saved yet or the saved file, and print to stderr as `tools` does. They
// write no function file and no config. `check` starts no server. `try` connects only the servers whose tools the code names as literals
// and runs `return await lib.<name>(<args>)` once in the real sandbox, through the check before a run, the policy and the guard of
// a session. It cannot ask a person, so a tool that needs one refuses the run with the usual text and no call is made. Without
// `--writes`, a tool that its server does not mark read-only is not run.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import vm from 'node:vm'
import { configPath } from '../core/config.ts'
import { functionsFolder } from '../core/paths.ts'
import { functionsOf } from '../core/functions.ts'
import {
  MAX_ARGS_BYTES,
  MAX_DRAFT_BYTES,
  argsFrom,
  buildsNames,
  checkLines,
  codeStartLine,
  compileReason,
  explainDraft,
  notRun,
  resultLines,
  takenBy,
  toolsNamed,
  tryProgram,
} from '../core/functionstry.ts'
import { decide, printableText } from '../core/policy.ts'
import { errorText } from '../core/protocol.ts'
import { modelConfig } from '../core/virtual.ts'
import type { CheckIo } from './diagnose.ts'
import { leftOut, missingServers, planOne, readGiven, runOne } from './oneshot.ts'
import { loadConfig, loadViewConfig } from './start.ts'
import { readFunctionFiles } from './skills.ts'
import { SKILL_MAX_FILES } from '../core/skills.ts'

const notApproved = (name: string): string =>
  `not approved: a name built at run time in lib.${name} is not run by functions try, because it cannot be checked before the run. Name each tool as a literal in call(...).`

export const FUNCTIONS_USAGE =
  'usage: toolscript-mcp functions check <file> [--config <path>]\n       toolscript-mcp functions try <file> [--args <json file>] [--writes] [--config <path>]'

/** The syntax error of the code, parsed as the runner compiles it and never run, with its line of the code; else undefined. */
const syntaxError = (code: string): { readonly message: string; readonly line: number } | undefined => {
  try {
    new vm.Script(`(${code}\n)`, { filename: 'draft.js' })
    return undefined
  } catch (err) {
    const { message, stack } = err as Error
    return { message, line: Number(/^draft\.js:(\d+)/.exec(String(stack))?.[1]) }
  }
}

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const realOf = (file: string): string => {
  try {
    return fs.realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}
const sameFile = (a: string, b: string, platform: string): boolean =>
  platform === 'win32' ? realOf(a).toLowerCase() === realOf(b).toLowerCase() : realOf(a) === realOf(b)

/** Runs `functions check` or `functions try` with these arguments and returns the exit code. */
export const runFunctions = async (args: readonly string[], io: CheckIo): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        config: { type: 'string' },
        args: { type: 'string' },
        writes: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    })
  } catch (err) {
    io.print(`${errorText(err)}\n${FUNCTIONS_USAGE}`)
    return 2
  }
  const [sub, given, ...rest] = parsed.positionals
  if (parsed.values.help) {
    io.print(FUNCTIONS_USAGE)
    return 0
  }
  if ((sub !== 'check' && sub !== 'try') || given === undefined || rest.length > 0) {
    io.print(FUNCTIONS_USAGE)
    return 2
  }
  if (sub === 'check' && (parsed.values.args !== undefined || parsed.values.writes === true)) {
    io.print(`--args and --writes belong to functions try\n${FUNCTIONS_USAGE}`)
    return 2
  }

  // The draft: read as untrusted, then parsed. A bad file stops the command with the reason.
  const read = readGiven(given, MAX_DRAFT_BYTES, 'the function file')
  if (!read.ok) {
    io.print(read.reason)
    return 1
  }
  let text: string
  try {
    text = UTF8.decode(read.bytes)
  } catch {
    io.print(`the function file ${printableText(given)} is not valid UTF-8`)
    return 1
  }
  const draft = explainDraft(text)
  if (!draft.ok) {
    io.print(`the function file ${printableText(given)} is not a saved function: ${draft.reason}`)
    return 1
  }
  const fn = draft.fn
  const broken = syntaxError(fn.code)
  if (broken !== undefined) {
    const reason = compileReason(broken.message, broken.line, fn.code, codeStartLine(text, fn.code))
    io.print(`the function file ${printableText(given)}: lib.${printableText(fn.name)} does not compile: ${reason}`)
    return 1
  }
  const hash = sha(read.bytes)

  // A name that a function of the folder holds is taken, unless the draft is the file that a session runs for it: the first file in name
  // order (`functionsOf`, the one set of functions). A file that loses a name, or that the reader skips, holds nothing.
  const dir = functionsFolder(io.home)
  const files = readFunctionFiles(io.home, () => {})
  if (
    path.extname(given) === '.md' &&
    sameFile(path.dirname(given), dir, io.platform) &&
    !files.some(f => sameFile(given, path.join(dir, f.file), io.platform))
  ) {
    io.print(
      `the function file ${printableText(path.basename(given))} is skipped by the reader of the function folder (the folder holds more than ${SKILL_MAX_FILES} files), so a session never loads it`,
    )
    return 1
  }
  const held = functionsOf(files).map(f => ({ file: f.path, name: f.name }))
  const own = held.find(h => sameFile(given, path.join(dir, h.file), io.platform))?.file
  const taken = takenBy(fn.name, held, own)
  if (taken !== undefined) {
    io.print(taken)
    return 1
  }

  const file = configPath(parsed.values.config, io.env, io.platform, io.home)
  // A trial runs in the view of TOOLSCRIPT_VIRTUAL. `check` starts nothing and reads the whole config.
  const loaded = (sub === 'try' ? loadViewConfig : loadConfig)(file, io.env, io.platform)
  if (!loaded.ok) {
    io.print(loaded.lines.join('\n'))
    return 1
  }
  const { config } = loaded
  // The draft and each line about a tool use the names of the view; only the links take the server keys.
  const seen = modelConfig(config)
  const named = toolsNamed(fn.code)
  const report = checkLines({
    fn,
    sha: hash,
    tools: named.map(tool => ({ tool, action: decide(seen.policy, seen.guards, tool).action })),
    dynamic: buildsNames(fn.code),
  })
  if (sub === 'check') {
    io.print(report.join('\n'))
    return 0
  }

  // The arguments: one JSON object, read as untrusted.
  let callArgs: Record<string, unknown> = {}
  if (parsed.values.args !== undefined) {
    const got = readGiven(parsed.values.args, MAX_ARGS_BYTES, 'the arguments file')
    if (!got.ok) {
      io.print(got.reason)
      return 1
    }
    let argsText: string
    try {
      argsText = UTF8.decode(got.bytes)
    } catch {
      io.print('the arguments file is not valid UTF-8')
      return 1
    }
    const value = argsFrom(argsText)
    if (!value.ok) {
      io.print(value.reason)
      return 1
    }
    callArgs = value.value
  }
  const program = tryProgram(fn.name, callArgs)

  // The functions that the program uses (the draft, and the saved ones that it calls): their tools decide what is connected and
  // whether the trial may run.
  const plan = planOne(program, seen, io.home, [fn])
  // In a view, a draft that names a server outside it connects nothing, as `run` does.
  const missing = config.virtual && missingServers(plan.tools, seen, file)
  if (missing) {
    io.print(missing.lines.join('\n'))
    return 1
  }
  // And a draft that the view would leave out of a session does not run, so a trial says what a session does.
  const out = leftOut(fn, config.virtual, io.home)
  if (out !== undefined) {
    io.print(out)
    return 1
  }
  // A name built at run time cannot be checked before the run, and the command cannot ask: it refuses the run, before any server is
  // connected, so not even a literal call of the same function is made.
  if (plan.built !== undefined) {
    io.print([...report, notApproved(plan.built.name ?? fn.name)].join('\n'))
    return 1
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-try-'))
  try {
    const out = await runOne({
      command: 'functions try',
      io,
      // A trial writes no run log.
      config: { ...config, log: false },
      file,
      program,
      plan,
      drafts: [fn],
      writes: parsed.values.writes === true,
      notRun,
      filesDir: path.join(scratch, 'files'),
      keepShapes: true,
      signal: new AbortController().signal,
      log: () => {},
    })
    if (out.kind === 'unreachable') {
      io.print(
        out.login === undefined
          ? `${out.key}: cannot connect: ${printableText(out.reason)}`
          : `${out.key}: needs an OAuth login. Run this command in a terminal, then run functions try again: ${out.login}`,
      )
      return 1
    }
    if (out.kind === 'writes') {
      io.print([...report, notRun(out.tools)].join('\n'))
      return 1
    }
    if (out.kind === 'aborted') return 1
    const counts = new Map<string, number>()
    if (out.ending !== 'refused') for (const c of out.calls) counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1)
    io.print(
      [
        ...report,
        ...resultLines({
          ok: !out.result.isError,
          seconds: out.seconds,
          calls: counts,
          text: out.result.text,
          sha: hash,
        }),
      ].join('\n'),
    )
    return out.result.isError ? 1 : 0
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
