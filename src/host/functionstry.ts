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
import { toolLines, type ServerState, type SettledState, type ToolHint } from '../core/catalog.ts'
import {
  configPath,
  loginReason,
  protocolOf,
  type ProtocolSwitch,
  type ServerEntry,
  type ServerKey,
} from '../core/config.ts'
import { functionsFolder } from '../core/paths.ts'
import { functionsOf, usedFunctions, type SavedFunction } from '../core/functions.ts'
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
  writeTools,
} from '../core/functionstry.ts'
import { decide, printableText } from '../core/policy.ts'
import { errorText, splitToolName } from '../core/protocol.ts'
import type { CallLog } from '../core/runlog.ts'
import type { CheckIo } from './diagnose.ts'
import { connectAll } from './downstream.ts'
import { runCode, sessionKept } from './run.ts'
import { loadConfig, loginFor } from './start.ts'
import { readFunctionFiles, readFunctions } from './skills.ts'
import { SKILL_MAX_FILES } from '../core/skills.ts'
import { bindFromConfig, linkOf, type WorkspaceLink } from './workspace/bind.ts'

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

// O_NOFOLLOW makes the open of a link fail with ELOOP. Without it (Windows) a link is found by lstat before the open, as in the reader of
// the function folder (`readText` of skills.ts). The type and the size are checked on the open file, and the bytes are read from it, so a
// file that is swapped or grows after a check is never read in its place.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

/** A file that a command is given: a regular file (never a link) of at most `max` bytes, as bytes, or why not. */
const readGiven = (
  file: string,
  max: number,
  what: string,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } => {
  const no = (why: string) => ({ ok: false as const, reason: `${what} ${printableText(file)} ${why}` })
  const link = 'is a link, and a link is not read'
  let fd: number | undefined
  try {
    if (fs.constants.O_NOFOLLOW === undefined && fs.lstatSync(file).isSymbolicLink()) return no(link)
    fd = fs.openSync(file, OPEN_FLAGS)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return no('is not a regular file')
    if (st.size > max) return no(`is ${st.size} bytes, more than ${max} bytes`)
    // At most max + 1 bytes, so a file that grew after the fstat shows as too long and is never read whole.
    const buffer = Buffer.alloc(max + 1)
    let length = 0
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (n === 0) break
      length += n
    }
    return length > max ? no(`is more than ${max} bytes`) : { ok: true, bytes: buffer.subarray(0, length) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return no('cannot be read: it does not exist')
    if (code === 'ELOOP') return no(link)
    // A folder fails the open on Windows (EISDIR or EPERM) before fstat can say what it is.
    if (code === 'EISDIR') return no('is not a regular file')
    return no('cannot be read')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

const realOf = (file: string): string => {
  try {
    return fs.realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}
const sameFile = (a: string, b: string, platform: string): boolean =>
  platform === 'win32' ? realOf(a).toLowerCase() === realOf(b).toLowerCase() : realOf(a) === realOf(b)

/** Connects `servers` and waits until each one connected or failed. The caller closes the result. It starts no login. */
const connectLive = async (
  servers: ReadonlyMap<ServerKey, ServerEntry>,
  io: CheckIo,
  file: string,
  protocol: ProtocolSwitch | undefined,
  workspace?: WorkspaceLink,
) => {
  const downstream = connectAll(servers, io.version, () => {}, {
    home: io.home,
    login: loginFor(io.launch, file, io.env, io.platform, io.home),
    childStderr: () => {},
    unshown: 'functions try does not show the error text of a server, because the text is untrusted',
    // A trial connects as a session does: on `auto` a link probes, and a server in TOOLSCRIPT_LEGACY_SERVERS stays on the old protocol.
    protocol: key => protocolOf(protocol, key),
    ...(workspace !== undefined && { workspace }),
  })
  for (;;) {
    const states = downstream.states()
    if (states.every((s): s is SettledState => s.status === 'connected' || s.status === 'failed'))
      return { downstream, states }
    await downstream.retry(states.filter(s => s.status === 'connecting').map(s => s.key))
  }
}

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
  const loaded = loadConfig(file, io.env, io.platform)
  if (!loaded.ok) {
    io.print(loaded.lines.join('\n'))
    return 1
  }
  const { config } = loaded
  const named = toolsNamed(fn.code)
  const report = checkLines({
    fn,
    sha: hash,
    tools: named.map(tool => ({ tool, action: decide(config.policy, config.guards, tool).action })),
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
  // whether the trial may run. The saved ones are the list that a session uses (`readFunctions`, the first file of a name), and the draft wins
  // by name, as `libOf` of the run does: one resolution, so the gate checks the function that runs.
  const saved = new Map<string, SavedFunction>(readFunctions(io.home, () => {}).map(s => [s.name, s]))
  saved.set(fn.name, fn)
  const used = usedFunctions(program, saved).map(n => saved.get(n)!)
  // A name built at run time cannot be checked before the run, and the command cannot ask: it refuses the run, before any server is
  // connected, so not even a literal call of the same function is made.
  const builder = used.find(u => buildsNames(u.code))
  if (builder !== undefined) {
    io.print([...report, notApproved(builder.name)].join('\n'))
    return 1
  }
  const tools = [...new Set(used.flatMap(f => toolsNamed(f.code)))]
  const keys = [...new Set(tools.flatMap(t => splitToolName(t)?.server ?? []))] as ServerKey[]
  const servers = new Map(keys.flatMap(k => (config.servers.has(k) ? [[k, config.servers.get(k)!] as const] : [])))

  // The Workspace binds its root here as `tools` does: from the folder where this command runs.
  const needsWorkspace = [...servers.values()].some(s => s.kind === 'workspace')
  const binding = needsWorkspace ? await bindFromConfig(config, file, io) : undefined
  const live = await connectLive(servers, io, file, config.protocol, binding && linkOf(binding))
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-try-'))
  try {
    for (const state of live.states) {
      if (state.status !== 'failed') continue
      const command = loginFor(io.launch, file, io.env, io.platform, io.home)(state.key)
      io.print(
        state.reason.startsWith(loginReason(command))
          ? `${state.key}: needs an OAuth login. Run this command in a terminal, then run functions try again: ${command}`
          : `${state.key}: cannot connect: ${printableText(state.reason)}`,
      )
      return 1
    }
    const marks = new Map(
      live.states
        .filter((s): s is Extract<ServerState, { status: 'connected' }> => s.status === 'connected')
        .flatMap(s => toolLines(s, config.policy, config.guards).map(l => [l.name, l.hint] as const)),
    )
    const blocked = writeTools(tools, t => marks.get(t))
    if (blocked.length > 0 && parsed.values.writes !== true) {
      io.print([...report, notRun(blocked)].join('\n'))
      return 1
    }
    // The tools that the run may call: those that the code names as literals, and without --writes only the read-only ones. A call of any
    // other tool, whatever built its name, is refused at the call, so a miss of the static check fails closed.
    const approved = new Set(tools.filter(t => parsed.values.writes === true || !blocked.includes(t)))
    let calls: readonly CallLog[] = []
    let refused = false
    const started = performance.now()
    const result = await runCode(
      {
        downstream: live.downstream,
        // A trial writes no run log.
        config: { ...config, log: false },
        kept: sessionKept(),
        written: new Map(),
        untrustedFiles: new Set(),
        shapes: new Map(),
        filesDir: path.join(scratch, 'files'),
        policyNote: '',
        // The command cannot ask a person: an ask rule, a tool that needs a person and a name built at run time refuse the run.
        ask: async () => 'unsupported',
        canAsk: () => false,
        signal: new AbortController().signal,
        log: () => {},
        home: io.home,
        ...(binding?.ok === true && { workspaceRoot: binding.bound.root }),
        functions: [fn],
        approvedTool: tool =>
          approved.has(tool)
            ? undefined
            : `not approved: ${printableText(tool)} is not a tool that the code names as a literal call${parsed.values.writes === true ? '' : ' and that its server marks read-only'}, so functions try does not run it`,
        // Without --writes, the mark is read again at each call, in the list that the dispatch uses: a tool that a relist added, or that
        // lost its read-only mark since the first list, is refused here even though the first list let it through.
        ...(parsed.values.writes !== true && {
          approvedLive: (tool: string, hint: ToolHint) => (hint === 'read-only' ? undefined : notRun([tool])),
        }),
        onRan: ran => {
          calls = ran.calls
          refused = ran.ending === 'refused'
        },
      },
      program,
    )
    const counts = new Map<string, number>()
    if (!refused) for (const c of calls) counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1)
    const seconds = (performance.now() - started) / 1000
    io.print(
      [...report, ...resultLines({ ok: !result.isError, seconds, calls: counts, text: result.text, sha: hash })].join(
        '\n',
      ),
    )
    return result.isError ? 1 : 0
  } finally {
    await live.downstream.close()
    if (binding?.ok === true) binding.bound.provider.close()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
