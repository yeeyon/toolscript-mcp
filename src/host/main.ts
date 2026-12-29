#!/usr/bin/env node
// The toolscript-mcp command: an MCP server over stdio. It reads the config,
// connects to the downstream servers in the background and serves at once.
// stdout carries only MCP JSON-RPC, so every log line goes to stderr.
// `toolscript-mcp init` writes the config from the configs of the clients.
// `toolscript-mcp login <server>` gets the OAuth tokens of an HTTP server.
// `toolscript-mcp tools <server>` and `toolscript-mcp runs` check a first run, and
// `toolscript-mcp allow <tool>...` allows the tools of its task.
// `toolscript-mcp doctor` checks the whole setup.
// `toolscript-mcp onboard` shows the next step of a first setup and checks, after a restart, that a run went through it.
// `toolscript-mcp skills export|remove` writes or removes the saved functions as local skill folders of a client.
// `toolscript-mcp hints list|approve|discard` is how the person reads, approves or discards a hint that the model proposed.
// `toolscript-mcp functions check|try <file>` checks a function file and runs it once, with no model.
// `toolscript-mcp run <file.js>|--fn <name>` runs a program or a saved function with no model and prints its result.
// `toolscript-mcp --version` prints the package version.

import { StdioServerTransport } from './sdk/server.ts'
import { serveBoth } from './serve.ts'
import fs from 'node:fs'
import os from 'node:os'
import { parseArgs } from 'node:util'
import { configPath, nestedStart, protocolOf, unknownLegacyLine, type ServerKey } from '../core/config.ts'
import { modelConfig, viewKey } from '../core/virtual.ts'
import { errorText } from '../core/protocol.ts'
import { ALLOW_USAGE, runAllow } from './allow.ts'
import { gainDays } from '../core/gain.ts'
import { GAIN_USAGE, runGain, terminalAsk } from './gain.ts'
import { RUNS_USAGE, runRuns, runTools, TOOLS_USAGE } from './diagnose.ts'
import { DOCTOR_USAGE, runDoctor } from './doctor.ts'
import { brokerFileBeside } from './brokerlink.ts'
import { createGuard } from './childguard.ts'
import { connectAll, narrowDownstream } from './downstream.ts'
import { lazyIdleMs } from '../core/lazy.ts'
import { flushToolsCache, toolsStore } from './toolscache.ts'
import { INIT_USAGE, runInit } from './init.ts'
import { LOGIN_USAGE, runLogin } from './login.ts'
import { ONBOARD_USAGE, pendingAttempt, runOnboard } from './onboard.ts'
import { createHost } from './server.ts'
import { startFilesClean } from './filesclean.ts'
import { loadViewTools } from './viewtools.ts'
import { HINTS_USAGE, runHints } from './hints.ts'
import { FUNCTIONS_USAGE, runFunctions } from './functionstry.ts'
import { runSkills, SKILLS_USAGE } from './skillsexport.ts'
import { RUN_USAGE, runRun } from './runcommand.ts'
import { VIRTUAL_USAGE } from '../core/virtualcommand.ts'
import { runVirtual } from './virtualcommand.ts'
import type { SkillsServing } from './sdk/skills.ts'
import { skillsServing } from './skills.ts'
import { fileURLToPath } from 'node:url'
import { promoteAfter, waitCap } from '../core/background.ts'
import { detectLaunch, loadViewConfig, loginFor } from './start.ts'
import type { WorkspaceConfig } from '../core/workspace.ts'
import { within } from './shapes.ts'
import { workspaceShows } from '../core/virtual.ts'
import { bindStep, bindWorkspace, linkOf, type Binding, type Step } from './workspace/bind.ts'
import { createRoots, type Roots } from './workspace/roots.ts'

const log = (line: string) => console.error(`toolscript-mcp: ${line}`)

function fail(lines: readonly string[]): never {
  for (const line of lines) log(line)
  process.exit(1)
}

const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string
}

const launch = detectLaunch(process.argv[1] ?? '')
const USAGE = [
  'usage: toolscript-mcp [--config <path>] [--virtual <name>] [--help] [--version]',
  INIT_USAGE,
  LOGIN_USAGE,
  TOOLS_USAGE,
  ALLOW_USAGE,
  RUNS_USAGE,
  GAIN_USAGE,
  DOCTOR_USAGE,
  ONBOARD_USAGE,
  SKILLS_USAGE,
  HINTS_USAGE,
  FUNCTIONS_USAGE,
  RUN_USAGE,
  VIRTUAL_USAGE,
]

// The package proof for the plugin skills: one line, no config read, no server started. It answers on stdout (owner
// decision, issue #156) and exits before any MCP transport exists, so no JSON-RPC stream can meet this line.
if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  fs.writeSync(1, `${version}\n`)
  process.exit(0)
}

if (process.argv[2] === 'init')
  process.exit(
    await runInit(process.argv.slice(3), process.env, process.platform, os.homedir(), t => console.error(t), launch),
  )

const io = { env: process.env, platform: process.platform, home: os.homedir(), version, launch, print: console.error }
// The one result write of `run`: its stdout goes to a shell or a file, never to an MCP client. False when the pipe was closed.
const writeResult = (text: string): Promise<boolean> =>
  new Promise(resolve => {
    process.stdout.on('error', () => resolve(false))
    process.stdout.write(text, err => resolve(!err))
  })
// `run` can print much to stderr, and the exit below drops what a pipe still holds.
const run = async (args: readonly string[], i: typeof io) => {
  process.stderr.on('error', () => {})
  const code = await runRun(args, { ...i, write: writeResult })
  await new Promise(resolve => process.stderr.write('', resolve))
  return code
}
const COMMANDS = {
  login: runLogin,
  tools: runTools,
  allow: runAllow,
  runs: runRuns,
  gain: (args: readonly string[], i: typeof io) => runGain(args, { ...i, ask: terminalAsk() }),
  doctor: runDoctor,
  onboard: runOnboard,
  skills: runSkills,
  hints: runHints,
  functions: runFunctions,
  run,
  virtual: runVirtual,
}
const command = process.argv[2]
if (command !== undefined && Object.hasOwn(COMMANDS, command))
  process.exit(await COMMANDS[command as keyof typeof COMMANDS](process.argv.slice(3), io))

const refusal = nestedStart(process.env)
if (refusal !== undefined) {
  console.error(refusal)
  process.exit(1)
}

let flag: string | undefined
let virtualFlag: string[] | undefined
try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      virtual: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    for (const line of USAGE) console.error(line)
    process.exit(0)
  }
  flag = values.config
  virtualFlag = values.virtual
} catch (err) {
  fail([errorText(err), ...USAGE])
}

const file = configPath(flag, process.env, process.platform, os.homedir())
// The view is picked here and never again (issue #203).
const loaded = loadViewConfig(file, process.env, process.platform, virtualFlag)
if (!loaded.ok) fail(loaded.lines)
const { config } = loaded
// The saved functions that the view offers as tools are read here, one time (issue #203).
const offered = loadViewTools(config, os.homedir(), log)
if (!offered.ok) fail([`the config ${file} has errors:`, ...offered.errors.map(e => `  ${e}`)])
// An invalid TOOLSCRIPT_GAIN_DAYS is said once at the start, not at the first rotation of the run log.
const gainNote = gainDays(process.env.TOOLSCRIPT_GAIN_DAYS).note
if (gainNote !== undefined) log(gainNote)
// A launch of Claude Code that parseConfig does not see is not a bridge: this line lets the person see the miss.
log(`Claude Code bridges: ${[...config.bridges].join(', ') || 'none'}`)
// Items of TOOLSCRIPT_LEGACY_SERVERS that name no server: one line, never fatal, and only key-shaped items.
const unknownLegacy = unknownLegacyLine(config.protocol)
if (unknownLegacy !== undefined) log(unknownLegacy)
if (config.idlePlan && config.lazy) {
  for (const [key, reason] of config.idlePlan.blocked) log(`${key}: idle stop disabled (${reason})`)
  if (config.idlePlan.unknown) log(`TOOLSCRIPT_STATELESS_SERVERS: ${config.idlePlan.unknown} unknown keys`)
}

// The built-in Workspace binds its root one time, after the client roots settle (issue #150): at the answer to
// roots/list, or ROOTS_WAIT_MS after the client initialized. The section is never read again. The server starts at once,
// and a call to the Workspace waits for the bind.
// A config with no workspace section never asks the client for its roots.
const roots = config.workspace === undefined ? undefined : createRoots({ log })
// The part of the bind that reads the config alone runs first: when it failed, the instructions at `initialize` say
// that Workspace is not available (issue #163). A step that takes over 2 s (a dead network share) is not waited for.
const step: Promise<Step> | undefined =
  config.workspace === undefined
    ? undefined
    : bindStep({ workspace: config.workspace, start: process.cwd(), home: os.homedir(), configFile: file })
const bindOf = async (section: WorkspaceConfig, clientRoots: Roots, stepped: Promise<Step>): Promise<Binding> => {
  const workspace = await bindWorkspace({
    workspace: section,
    start: process.cwd(),
    home: os.homedir(),
    configFile: file,
    log,
    clientRoots: clientRoots.read,
    callSeconds: config.sandbox.callTimeoutSeconds,
    step: await stepped,
    ...(config.virtual && { shows: workspaceShows(config.virtual) }),
  })
  log(
    workspace.ok
      ? `Workspace: root ${workspace.bound.root}, ${workspace.bound.write ? 'read and write' : 'read-only'}, confined by ${workspace.bound.method}${workspace.bound.tasks.names.length > 0 ? `, tasks: ${workspace.bound.tasks.names.join(', ')}` : ''}`
      : `Workspace: unavailable: ${workspace.reason}`,
  )
  if (workspace.ok)
    for (const { name, reason } of workspace.bound.tasks.invalid) log(`Workspace: task ${name} is invalid: ${reason}`)
  return workspace
}
const workspace =
  config.workspace === undefined || roots === undefined || step === undefined
    ? undefined
    : bindOf(config.workspace, roots, step)

// The guard of the stdio children (decision: a killed host leaves none). It starts at the first child.
const guard = createGuard({ home: os.homedir(), log })
const linked = connectAll(config.servers, version, log, {
  guard,
  // `auto` makes a direct or lazy stdio link and an HTTP link probe with server/discover (#154, PR 10).
  protocol: key => protocolOf(config.protocol, key),
  login: loginFor(launch, file, process.env, process.platform, os.homedir()),
  ...(workspace !== undefined && { workspace: workspace.then(linkOf) }),
  // Lazy start (decision 028): the bridge starts on its first call and stops when idle. TOOLSCRIPT_LAZY=0 turns it off.
  ...(config.lazy && {
    lazy: {
      bridges: config.bridges,
      ...(config.idlePlan && { idleOnly: config.idlePlan.eligible }),
      idleMs: lazyIdleMs(process.env.TOOLSCRIPT_LAZY_IDLE_MS),
      cache: toolsStore(os.homedir(), log),
    },
  }),
  ...(config.share.on && {
    share: {
      bridges: config.bridges,
      home: os.homedir(),
      folder: process.cwd(),
      brokerFile: brokerFileBeside(import.meta.url),
      protocol: key => protocolOf(config.protocol, key),
    },
  }),
})
// A view hides tools and renames servers at one place: every reader takes the lists from here (issue #203). The links
// above have the config as written, with the server keys. From here on the host reads `seen`, the config by the view names.
const downstream = narrowDownstream(linked, config.virtual)
const seen = modelConfig(config)
// Skills (S2): the scan for an applying skill starts here, beside the connects, on the thread pool (nothing starts on `legacy` or
// with TOOLSCRIPT_SKILLS=0). Only a modern instance waits for it (`modernReady`); it never rejects.
let skills: SkillsServing | undefined
const skillsScan = skillsServing({
  config: seen,
  sources: {
    home: os.homedir(),
    bundledDir: fileURLToPath(new URL('../../hints', import.meta.url)),
    log: line => console.error(line),
  },
  tools: () =>
    new Map(
      downstream.states().flatMap(s => (s.status === 'connected' ? [[s.key, s.tools.map(t => t.name)] as const] : [])),
    ),
})?.then(found => {
  skills = found
})
// The downstream servers have started: only now does the server wait for the step, at most 2 s.
const stepped = step === undefined ? undefined : await within<Step | undefined>(step, 2000, undefined)
const workspaceDown = stepped?.ok === false
// The state of the process is made one time here. With `auto`, `serveStdio` calls the factory for a probe and again for the
// connection, so the factory only makes an instance (src/host/server.ts). With `legacy` the server is wired
// as PR 7 left it: one instance of the legacy era on a stdio transport.
// The variable names the server key, as each setting of the person does. The host compares the view name.
const trustedTaskServer = (name: string | undefined) => {
  const found = [...config.servers].find(
    ([key, entry]) => key === name && entry.kind === 'stdio' && entry.untrusted !== true && !config.bridges.has(key),
  )?.[0]
  return found && (viewKey(config.virtual, found) as ServerKey)
}
const inputServer = trustedTaskServer(process.env.TOOLSCRIPT_TASK_ELICIT_SERVER)
const backgroundServer = trustedTaskServer(process.env.TOOLSCRIPT_BACKGROUND_SERVER)
// Keep automatic command tracking opt-in until the pinned Claude Code comparison passes.
// Forms still require explicit consent even when a background owner is configured.
const taskMode = process.env.TOOLSCRIPT_TASKS
// With no command server set, the host follows the background tasks of the Workspace (issue #384). The entry of the
// session comes from the config alone, so it is known before the client roots, which only narrow the root inside it.
const workspaceFollow =
  taskMode === 'auto' &&
  !process.env.TOOLSCRIPT_BACKGROUND_SERVER &&
  stepped?.ok === true &&
  config.workspace?.roots[stepped.index]?.tasks?.some(task => task.background === true) === true
const { make, stopRuns, filesDir } = createHost(
  downstream,
  seen,
  file,
  version,
  log,
  workspace?.then(w =>
    w.ok
      ? {
          root: w.bound.root,
          tasks: w.bound.tasks.names,
          background: w.bound.tasks.background,
          endTask: w.bound.provider.endTask,
        }
      : undefined,
  ),
  workspaceDown,
  // A modern connection has no roots/list: its first call asks the client for the roots (P3-2). A client that declares none
  // gets the bound root; one that declares them and gives none gets no Workspace. Skills (S2) attach to each modern instance
  // once the start scan has settled; nothing is read on `legacy`.
  // The attempt of a pending onboarding is read one time here: only a server that started after it can stamp a run.
  {
    ...(roots !== undefined && { roots }),
    skills: () => skills,
    ...(offered.viewTools !== undefined && { viewTools: offered.viewTools }),
    // add_hint is listed on a modern connection of a process with Skills on, also when no skill applies yet.
    proposals: config.protocol?.value === 'auto' && config.skills !== false,
    inline: process.env.TOOLSCRIPT_INLINE !== '0',
    attempt: pendingAttempt(os.homedir(), file, loaded.text),
    ...((taskMode === '1' || taskMode === 'auto') &&
      backgroundServer !== undefined && {
        backgroundServer,
        backgroundAuto: taskMode === 'auto',
        backgroundWaitMs: waitCap(process.env.TOOLSCRIPT_BACKGROUND_WAIT_MS),
        backgroundPromoteMs: promoteAfter(process.env.TOOLSCRIPT_BACKGROUND_PROMOTE_MS),
      }),
    ...(workspaceFollow && {
      workspaceFollow,
      backgroundWaitMs: waitCap(process.env.TOOLSCRIPT_BACKGROUND_WAIT_MS),
      backgroundPromoteMs: promoteAfter(process.env.TOOLSCRIPT_BACKGROUND_PROMOTE_MS),
    }),
    ...(taskMode === '1' && inputServer !== undefined && { taskInputServer: inputServer }),
  },
)
let closeServer: () => Promise<void> = async () => {}
let startServer: () => Promise<void>
if (config.protocol?.value === 'auto') {
  // The era of an instance is the one that the opening exchange picked. A legacy instance asks the roots as before.
  startServer = async () => {
    const handle = serveBoth(
      { make },
      {
        attachRoots: instance => roots?.attach(instance),
        log,
        ...(skillsScan !== undefined && { modernReady: skillsScan }),
      },
    )
    closeServer = () => handle.close()
  }
} else {
  const server = make('legacy')
  roots?.attach(server)
  closeServer = () => server.close()
  startServer = () => server.connect(new StdioServerTransport())
}

// The saveFile folders that no session used for 7 days go 20 minutes after the start; the own one stays new.
const filesClean = startFilesClean({ home: os.homedir(), own: filesDir, env: process.env, log })

// A run in flight gets its sandbox killed and its exchange dir removed before the exit.
let closing: Promise<void> | undefined
const shutdown = () => {
  // A shutdown before the client answered settles the roots, so the bind ends and its provider can close.
  roots?.close()
  filesClean.stop()
  return (closing ??= Promise.allSettled([
    stopRuns(),
    closeServer(),
    downstream.close(),
    // A task ends with its tree before the exit, whatever the other closes wait for.
    workspace?.then(w => (w.ok ? w.bound.provider.stopTasks() : undefined)),
  ])
    .then(() => workspace)
    .then(w => (w?.ok ? w.bound.provider.close() : undefined))
    // Every child is stopped: the guard ends with nothing left in its list.
    .then(() => guard.close())
    .then(flushToolsCache)
    .then(() => process.exit(0)))
}

process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
// A direct child runs in its own process group outside Windows, so the SIGHUP of a closed terminal no longer reaches it.
process.on('SIGHUP', shutdown)

await startServer()
