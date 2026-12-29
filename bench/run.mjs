// Token and cost bench: runs each task in headless Claude Code in two arms and
// compares them.
//   direct      the fake server's tools, listed to the model as mcp__bench__*
//   toolscript  only toolscript-mcp, whose config lists the fake server as bench
//   toolscript-hint / toolscript-nohint   toolscript-mcp with the bench hint file in its home, and with none: they differ only by
//               the hint text that search_tools shows. Every toolscript arm has its own fresh HOME.
//   toolscript-noinline   toolscript with TOOLSCRIPT_INLINE=0: no tools in the server instructions, as 1.1.6
//   toolscript-big / toolscript-big-noinline   the same pair with 13 more servers of 61 tools each, and a HOME where one earlier
//               program called the bench tools, so the big-catalog rule has tools to show
//   toolscript-ws / toolscript-ws-noinline   the same pair with the built-in Workspace on a temp folder, so the small rule leaves
//               something out ("except for these k of n")
//   both        the direct tools and toolscript-mcp, as in a client that keeps the server it moved behind
//               toolscript-mcp (#47). Its report counts how often the model picks run_code.
//   flat / flat-aa / view   the view bench of issue #203 (bench/virtual-data.mjs): toolscript-mcp over 14 fake servers, as the
//               whole config, the same again for the spread, and as a view of three servers. Their tasks are the six old
//               ones and the three twin tasks, and they never mix with the other arms.
//   view-tools    gate B (slice 6): `view` with three saved functions as tools of the view. With this arm, every view arm gets
//                 the three functions in its HOME and three more tasks that repeat their jobs. Pass rule, written before any run
//                 (summed medians of cost against `flat`): at most 0.80 times on the three jobs, at most 1.05 times on the nine
//                 other tasks, and every answer of `view-tools` correct. bench/RESULTS-virtual.md has the text.
//   node bench/run.mjs --arms flat,view,view-tools --reps 10 --model haiku --parallel 1 --max-spend 2
//
//   node bench/run.mjs                              5 reps of every task, arms direct and toolscript
//   node bench/run.mjs --arms flat,view --twin-reps 10 --model haiku --parallel 1 --max-spend 1
//   node bench/run.mjs --reps 1 --tasks logs,ticket --arms toolscript
//   node bench/run.mjs --arms both --reps 3
//   node bench/run.mjs --model haiku --parallel 3 --max-spend 3
//   node bench/run.mjs --report <out dir>           the tables again, with no new runs
//   node bench/run.mjs --dry-run --arms both        what each arm lists and allows, with no run
//
// Run `npm run build` first. A run is `claude -p --restricted --strict-mcp-config`
// with `--no-session-persistence`: no user, project or local settings (so no
// user hooks and no user plugins), no other MCP servers, no Bash, and no
// transcript. --allowedTools lists exactly the arm's MCP tools. Each run has its
// own temp cwd, MCP config and BENCH_LOG. The stream of each run is kept in
// <out>/<run>/stream.jsonl, and <out>/results.jsonl holds one row per run.
// Claude Code still saves an MCP result that is too large to show in
// ~/.claude/projects/<cwd>/; forget.mjs removes that folder after each run.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { BENCH_HINT, TASKS } from './data.mjs'
import { forgetRuns } from './forget.mjs'
import { scrubHome } from './scrub.mjs'
import {
  GATE_B,
  JOB_FUNCTIONS,
  JOB_TASKS,
  SIZES,
  VIEW_TASKS,
  VIRTUAL_ARMS,
  functionFile,
  gateB,
  promptOf,
  tally,
  viewServers,
  viewTools,
  virtualConfig,
} from './virtual-data.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const FAKE_SERVER = path.join(REPO, 'bench', 'fake-server.mjs')
const VIRTUAL_SERVER = path.join(REPO, 'bench', 'virtual-server.mjs')
// What --dry-run counts for one Haiku run of a view arm, and what one run may spend at most.
const EST_RUN_USD = 0.0025
const MAX_VIRTUAL_RUN_USD = 0.1
const TOOLSCRIPT = path.join(REPO, 'dist', 'host', 'main.js')
const OTHER_SERVER = path.join(REPO, 'tests', 'virtual-server.mjs')
const NODE = process.execPath

const USAGE = `usage: node bench/run.mjs [--reps N] [--parallel N] [--max-spend USD] [--model NAME]
       [--tasks ${TASKS.map(t => t.id).join(',')}] [--arms direct,toolscript,both,direct-lean,toolscript-lean,toolscript-hint,toolscript-nohint,toolscript-noinline,toolscript-big,toolscript-big-noinline,toolscript-ws,toolscript-ws-noinline] [--out DIR] [--dry-run]
       [--arms flat,flat-aa,view,view-tools] [--twin-reps N]   tasks: ${VIEW_TASKS.map(t => t.id).join(',')}
       with view-tools also: ${JOB_TASKS.map(t => t.id).join(',')}
       node bench/run.mjs --report DIR
Each run starts headless Claude Code and costs money. --max-spend stops the bench (default 3).
--dry-run lists the tools and instructions of each arm, writes definitions.json and starts no run.`

// A flag this script does not know stops it before any run, so a typo or --help never spends money.
let opts
try {
  opts = parseArgs({
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      reps: { type: 'string' },
      'twin-reps': { type: 'string' },
      parallel: { type: 'string' },
      'max-spend': { type: 'string' },
      model: { type: 'string' },
      tasks: { type: 'string' },
      arms: { type: 'string' },
      out: { type: 'string' },
      report: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  }).values
} catch (err) {
  console.error(`${err.message}\n${USAGE}`)
  process.exit(2)
}
if (opts.help) {
  console.log(USAGE)
  process.exit(0)
}
const reps = Number(opts.reps ?? 5)
const parallel = Number(opts.parallel ?? 3)
const maxSpend = Number(opts['max-spend'] ?? 3)
const model = opts.model
const armIds = (opts.arms ?? 'direct,toolscript').split(',')
const virtual = armIds.some(a => Object.hasOwn(VIRTUAL_ARMS, a))
if (virtual && !armIds.every(a => Object.hasOwn(VIRTUAL_ARMS, a))) {
  console.error(`the arms ${Object.keys(VIRTUAL_ARMS).join(', ')} do not mix with other arms\n${USAGE}`)
  process.exit(2)
}
// Gate B: the jobs, and their functions in the HOME of every view arm.
const jobsOn = armIds.includes('view-tools')
const known = virtual ? [...VIEW_TASKS, ...(jobsOn ? JOB_TASKS : [])] : TASKS
// The hint tasks need a hint file in the HOME of the toolscript entry (arm toolscript-hint): they run only when --tasks names them.
const taskIds = opts.tasks?.split(',') ?? known.filter(t => !t.hint).map(t => t.id)
const tasksToRun = known.filter(t => taskIds.includes(t.id))
const repsOf = task => (task.twin ? Number(opts['twin-reps'] ?? reps) : reps)
// Arms alternate inside each rep, and their order flips every rep, so drift in model load hits both.
const plan = () => {
  const jobs = []
  for (let rep = 1; rep <= Math.max(...tasksToRun.map(repsOf)); rep++)
    for (const task of tasksToRun)
      if (rep <= repsOf(task)) for (const arm of rep % 2 ? armIds : [...armIds].reverse()) jobs.push({ task, arm, rep })
  return jobs
}
// A dry run of the view arms starts nothing: no server, no toolscript and no Claude Code.
if (virtual && opts['dry-run']) {
  const jobs = plan()
  console.log(
    `servers: ${Object.entries(SIZES)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ')}`,
  )
  console.log(`tools in the flat config: ${Object.values(SIZES).reduce((a, b) => a + b, 0)}`)
  for (const env of ['uat', 'sit']) console.log(`view ${env}: ${viewServers(env).join(', ')}`)
  if (jobsOn) {
    console.log(`saved functions in the HOME of every arm: ${JOB_FUNCTIONS.map(f => f.name).join(', ')}`)
    for (const env of ['uat', 'sit']) console.log(`view-tools ${env}: ${Object.keys(viewTools(env)).join(', ')}`)
  }
  for (const task of tasksToRun)
    for (const arm of armIds)
      console.log(
        `${task.id} ${arm} x${repsOf(task)}${VIRTUAL_ARMS[arm].view ? ` --virtual ${task.env}` : ''}: ${promptOf(arm, task)}`,
      )
  console.log(
    `${jobs.length} runs, estimate $${(jobs.length * EST_RUN_USD).toFixed(2)} at $${EST_RUN_USD} each (the mean of 360 runs on 2026-12-24), stop after $${maxSpend}`,
  )
  process.exit(0)
}
const reportOnly = opts.report
const outArg =
  reportOnly ?? opts.out ?? path.join(os.tmpdir(), `toolscript-bench-${new Date().toISOString().replace(/[:.]/g, '-')}`)
fs.mkdirSync(outArg, { recursive: true })
// The long form of the path: Claude Code's file tools refuse a cwd with a Windows short name such as USERNA~1.
const out = fs.realpathSync.native(outArg)
// A second run would write over the run folders of the first, and the report would count each new stream twice.
if (!reportOnly && fs.existsSync(path.join(out, 'results.jsonl'))) {
  console.error(scrubHome(`${path.join(out, 'results.jsonl')} exists: give --out a new folder, or use --report ${out}`))
  process.exit(1)
}

const benchServer = log => ({ command: NODE, args: [FAKE_SERVER], env: { BENCH_LOG: log } })

// Every toolscript entry has its own fresh HOME, so a run never reads the hint folder, the functions or the learned shapes of the
// person who runs the bench. `hint`: the home holds BENCH_HINT as a hint file, which the search_tools result then shows.
const toolscriptServer = ({ dir, log }, { hint = false, inline = true, more = 0, workspace = false } = {}) => {
  const home = path.join(dir, 'home')
  fs.mkdirSync(path.join(home, '.toolscript-mcp', 'hints'), { recursive: true })
  if (hint) fs.writeFileSync(path.join(home, '.toolscript-mcp', 'hints', 'bench.md'), BENCH_HINT)
  const config = path.join(dir, 'toolscript.json')
  // The folder that Claude Code runs in, so the Workspace binds it.
  const root = path.join(dir, 'cwd')
  if (workspace) fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        bench: benchServer(log),
        // A big catalog: each of these servers lists 61 tools that no task needs.
        ...Object.fromEntries(
          Array.from({ length: more }, (_, i) => [
            `extra-${i + 1}`,
            { command: NODE, args: [OTHER_SERVER], env: { BENCH_LOG: path.join(dir, `extra-${i + 1}.jsonl`) } },
          ]),
        ),
      },
      policy: [{ match: 'mcp__bench__*', action: 'allow' }],
      ...(workspace && { workspace: { roots: [{ path: root }] } }),
    }),
  )
  const env = { HOME: home, USERPROFILE: home, ...(!inline && { TOOLSCRIPT_INLINE: '0' }) }
  return { command: NODE, args: [TOOLSCRIPT, '--config', config], env }
}

// One earlier session of the same HOME: it calls the read tools of the bench server, so their result shapes are stored.
const WARM_CODE = `await Promise.all([
  call("mcp__bench__search_messages", { channel: "#release", limit: 5 }),
  call("mcp__bench__list_issues", { project: "OPS" }),
  call("mcp__bench__query_logs", { from: "now-24h", to: "now" }),
  call("mcp__bench__get_deploys", { date: "2026-10-09" }),
]); return 1`
const warmUp = ({ command, args, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let buffer = ''
    child.stdout.on('data', d => {
      buffer += d
      if (buffer.includes('"id":2,') || buffer.includes('"id":2}')) child.stdin.end()
    })
    // A refused program stores no shape, and the big arm would then measure nothing.
    child.on('close', () =>
      buffer.includes('"isError":true') || !buffer.includes('"id":2')
        ? reject(new Error(`the warm-up run failed: ${buffer.slice(-600)}`))
        : resolve(),
    )
    const send = msg => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } },
    })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method: 'tools/call', params: { name: 'run_code', arguments: { code: WARM_CODE } } })
  })

// The toolscript entry of a view arm: the same config of 14 servers in every arm, each server with its own call log, and the view
// arm adds --virtual.
const virtualEntry = ({ dir, task }, { view, tools = false }) => {
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  if (jobsOn) {
    const functions = path.join(home, '.toolscript-mcp', 'functions')
    fs.mkdirSync(functions, { recursive: true })
    for (const f of JOB_FUNCTIONS) fs.writeFileSync(path.join(functions, `${f.name}.md`), functionFile(f))
  }
  const config = path.join(dir, 'toolscript.json')
  const server = key => ({
    command: NODE,
    args: key === 'bench' ? [FAKE_SERVER] : [VIRTUAL_SERVER, key],
    env: { BENCH_LOG: path.join(dir, `calls-${key}.jsonl`) },
  })
  fs.writeFileSync(config, JSON.stringify(virtualConfig(server, { tools })))
  return {
    command: NODE,
    args: [TOOLSCRIPT, '--config', config, ...(view ? ['--virtual', task.env] : [])],
    env: { HOME: home, USERPROFILE: home },
  }
}

const directTools = benchTools => benchTools.map(t => `mcp__bench__${t}`)
const toolscriptTools = ['mcp__toolscript__run_code', 'mcp__toolscript__search_tools']

// What each arm puts in front of the model. `allowed` is the whole --allowedTools list.
const ARMS = {
  direct: {
    servers: ({ log }) => ({ bench: benchServer(log) }),
    allowed: directTools,
  },
  toolscript: {
    servers: run => ({ toolscript: toolscriptServer(run) }),
    allowed: () => toolscriptTools,
  },
  // The head build with the bench hint file in its fresh HOME, and with an empty one: the two differ only by the hint text that
  // search_tools shows (claude -p loads no MCP skill).
  'toolscript-hint': {
    servers: run => ({ toolscript: toolscriptServer(run, { hint: true }) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-nohint': {
    servers: run => ({ toolscript: toolscriptServer(run) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-noinline': {
    servers: run => ({ toolscript: toolscriptServer(run, { inline: false }) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-big': {
    warm: true,
    servers: run => ({ toolscript: toolscriptServer(run, { more: 13 }) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-big-noinline': {
    warm: true,
    servers: run => ({ toolscript: toolscriptServer(run, { more: 13, inline: false }) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-ws': {
    servers: run => ({ toolscript: toolscriptServer(run, { workspace: true }) }),
    allowed: () => toolscriptTools,
  },
  'toolscript-ws-noinline': {
    servers: run => ({ toolscript: toolscriptServer(run, { workspace: true, inline: false }) }),
    allowed: () => toolscriptTools,
  },
  // Both servers append to the same BENCH_LOG, so MCP calls count each call once, whichever path made it.
  both: {
    servers: run => ({ bench: benchServer(run.log), toolscript: toolscriptServer(run) }),
    allowed: benchTools => [...directTools(benchTools), ...toolscriptTools],
  },
  // The lean host (#4, #89): the same two arms with `--tools ""`, so Claude Code lists none of its built-in tools. The
  // fixed context of a run is then the MCP tools and the system prompt, which is what Code Mode also leaves.
  'direct-lean': {
    lean: true,
    servers: ({ log }) => ({ bench: benchServer(log) }),
    allowed: directTools,
  },
  'toolscript-lean': {
    lean: true,
    servers: run => ({ toolscript: toolscriptServer(run) }),
    allowed: () => toolscriptTools,
  },
  ...Object.fromEntries(
    Object.entries(VIRTUAL_ARMS).map(([arm, how]) => [
      arm,
      {
        virtual: true,
        servers: run => ({ toolscript: virtualEntry(run, how) }),
        allowed: () => [...toolscriptTools, ...(how.tools ? JOB_FUNCTIONS.map(f => `mcp__toolscript__${f.tool}`) : [])],
      },
    ]),
  ),
}

const readLines = file =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []

// The tools and instructions an MCP server lists, from initialize and tools/list over stdio.
const listServer = ({ command, args, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const replies = new Map()
    let buffer = ''
    child.stdout.on('data', d => {
      buffer += d
      for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
        const msg = JSON.parse(buffer.slice(0, i))
        replies.set(msg.id, msg.result)
        if (msg.id === 2) {
          child.stdin.end()
          resolve({ instructions: replies.get(1)?.instructions ?? '', tools: msg.result.tools })
        }
      }
    })
    child.on('error', reject)
    const send = msg => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } },
    })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method: 'tools/list' })
  })

const sumUsage = u => (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0)

// The row of one run, from its stream-json events and its BENCH_LOG.
const measure = ({ task, arm, rep, events, calls, ms }) => {
  const result = events.findLast(e => e.type === 'result') ?? {}
  const init = events.find(e => e.type === 'system' && e.subtype === 'init') ?? {}
  // A message with several content blocks comes as several events with the same id and usage.
  const apiCalls = new Map()
  for (const e of events)
    if (e.type === 'assistant' && e.message?.id && !apiCalls.has(e.message.id)) apiCalls.set(e.message.id, e.message)
  const useBlocks = events.flatMap(e =>
    e.type === 'assistant' ? (e.message?.content ?? []).filter(b => b.type === 'tool_use') : [],
  )
  const uses = useBlocks.map(b => b.name)
  const toolOf = new Map(useBlocks.map(b => [b.id, b.name]))
  const results = events
    .flatMap(e => (e.type === 'user' && Array.isArray(e.message?.content) ? e.message.content : []))
    .filter(b => b.type === 'tool_result')
  const toolResultChars = results.reduce(
    (n, b) => n + (typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')).length,
    0,
  )
  const usage = result.usage ?? {}
  const answer = String(result.result ?? '')
  const perCall = [...apiCalls.values()].map(m => ({
    input: sumUsage(m.usage),
    cacheRead: m.usage?.cache_read_input_tokens ?? 0,
    cacheCreation: m.usage?.cache_creation_input_tokens ?? 0,
  }))
  return {
    task: task.id,
    arm,
    rep,
    correct: result.is_error !== true && task.check(answer, calls),
    error: result.is_error === true ? String(result.subtype ?? 'error') : result.type ? '' : 'no result event',
    costUsd: result.total_cost_usd ?? 0,
    inputTokens: sumUsage(usage),
    freshInputTokens: usage.input_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    firstCallInputTokens: perCall[0]?.input ?? 0,
    // The context every API call re-reads (system prompt, tool list, prompt), against what the turns added.
    fixedInputTokens: (perCall[0]?.input ?? 0) * perCall.length,
    thinkingTokens: Object.values(result.modelUsage ?? {}).reduce((n, m) => n + (m.thinkingTokens ?? 0), 0),
    apiCalls: apiCalls.size,
    perCall,
    turns: result.num_turns ?? 0,
    seconds: ms / 1000,
    mcpCalls: calls.length,
    runCode: uses.filter(n => n === 'mcp__toolscript__run_code').length,
    failedRunCode: results.filter(b => b.is_error === true && toolOf.get(b.tool_use_id) === 'mcp__toolscript__run_code')
      .length,
    searchTools: uses.filter(n => n === 'mcp__toolscript__search_tools').length,
    viewToolCalls: uses.filter(n => JOB_FUNCTIONS.some(f => n === `mcp__toolscript__${f.tool}`)).length,
    directBench: uses.filter(n => n.startsWith('mcp__bench__')).length,
    toolSearch: uses.filter(n => n === 'ToolSearch').length,
    otherTools: uses.filter(n => !/^mcp__(bench|toolscript)__/.test(n)),
    permissionDenied: events.filter(e => e.type === 'system' && e.subtype === 'permission_denied').length,
    serverChars: calls.reduce((n, c) => n + c.chars, 0),
    toolResultChars,
    hookEvents: events.filter(e => e.type === 'system' && /hook/i.test(String(e.subtype))).length,
    initTools: init.tools ?? [],
    initMcp: (init.mcp_servers ?? []).map(s => `${s.name}:${s.status}`),
    initPlugins: (init.plugins ?? []).map(p => p.name ?? p),
    models: Object.keys(result.modelUsage ?? {}),
    answer: scrubHome(answer).slice(0, 400),
    ...(ARMS[arm].virtual && tally(calls, task)),
  }
}

const runOne = async ({ task, arm, rep, benchTools }) => {
  const dir = path.join(out, `${task.id}-${arm}-${rep}`)
  const cwd = path.join(dir, 'cwd')
  fs.mkdirSync(cwd, { recursive: true })
  const log = path.join(dir, 'calls.jsonl')
  const mcp = path.join(dir, 'mcp.json')
  const servers = ARMS[arm].servers({ dir, log, task })
  if (ARMS[arm].warm) {
    await warmUp(servers.toolscript)
    fs.rmSync(log, { force: true })
  }
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: servers }))
  const argv = [
    '-p',
    ARMS[arm].virtual ? promptOf(arm, task) : task.prompt,
    '--restricted',
    // The view arms also load no CLAUDE.md of the person: an empty list of setting sources.
    ...(ARMS[arm].virtual ? ['--setting-sources', ''] : []),
    ...(ARMS[arm].lean ? ['--tools', ''] : []),
    '--strict-mcp-config',
    '--mcp-config',
    mcp,
    '--allowedTools',
    ARMS[arm].allowed(benchTools).join(','),
    '--no-session-persistence',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--max-budget-usd',
    String(ARMS[arm].virtual ? MAX_VIRTUAL_RUN_USD : 0.5),
    ...(model ? ['--model', model] : []),
  ]
  const started = Date.now()
  const stdout = await new Promise(resolve => {
    const child = spawn('claude', argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let text = ''
    child.stdout.on('data', d => (text += d))
    child.stderr.on('data', d => fs.appendFileSync(path.join(dir, 'stderr.txt'), d))
    child.on('close', () => resolve(text))
  })
  const ms = Date.now() - started
  fs.writeFileSync(path.join(dir, 'stream.jsonl'), stdout)
  return { cwd, row: measureDir({ task, arm, rep, dir, ms }) }
}

const measureDir = ({ task, arm, rep, dir, ms }) => {
  const events = fs
    .readFileSync(path.join(dir, 'stream.jsonl'), 'utf8')
    .split('\n')
    .flatMap(line => {
      try {
        return line.trim() ? [JSON.parse(line)] : []
      } catch {
        return []
      }
    })
  return measure({ task, arm, rep, events, calls: callsOf(dir, arm), ms })
}

// The logged calls of one run. A view arm has one log for each server, and each call gets the key of its server.
const callsOf = (dir, arm) =>
  ARMS[arm].virtual
    ? Object.keys(SIZES)
        .flatMap(server => readLines(path.join(dir, `calls-${server}.jsonl`)).map(c => ({ ...c, server })))
        .sort((a, b) => a.ts - b.ts)
    : readLines(path.join(dir, 'calls.jsonl'))

// The rows again from each run's stream and BENCH_LOG, so a metric added later covers old runs.
// Wall time is not in the stream, so it comes from the saved row.
const remeasure = rows =>
  rows.map(r =>
    measureDir({
      task: (ARMS[r.arm].virtual ? [...VIEW_TASKS, ...JOB_TASKS] : TASKS).find(t => t.id === r.task),
      arm: r.arm,
      rep: r.rep,
      dir: path.join(out, `${r.task}-${r.arm}-${r.rep}`),
      ms: r.seconds * 1000,
    }),
  )

const METRICS = [
  ['correct', r => (r.correct ? 1 : 0)],
  ['cost USD', r => r.costUsd, 4],
  ['input tokens (all)', r => r.inputTokens, 0],
  ['  fresh input', r => r.freshInputTokens, 0],
  ['  cache read', r => r.cacheReadTokens, 0],
  ['  cache creation', r => r.cacheCreationTokens, 0],
  ['first-call input', r => r.firstCallInputTokens, 0],
  ['fixed input (first call x API calls)', r => r.fixedInputTokens, 0],
  ['added input (all minus fixed)', r => r.inputTokens - r.fixedInputTokens, 0],
  ['output tokens', r => r.outputTokens, 0],
  ['  of which thinking', r => r.thinkingTokens, 0],
  ['turns', r => r.turns],
  ['API calls', r => r.apiCalls],
  ['seconds', r => r.seconds, 1],
  ['MCP calls (BENCH_LOG)', r => r.mcpCalls],
  ['server result chars (BENCH_LOG)', r => r.serverChars, 0],
  ['tool result chars in context', r => r.toolResultChars, 0],
  ['run_code calls', r => r.runCode],
  ['failed run_code calls', r => r.failedRunCode],
  ['search_tools calls', r => r.searchTools],
  ['direct mcp__bench__ calls', r => r.directBench],
  ['ToolSearch calls', r => r.toolSearch],
  ['built-in tool calls (ToolSearch too)', r => r.otherTools.length],
  ['permission denials', r => r.permissionDenied],
]

const sorted = xs => [...xs].sort((a, b) => a - b)
const median = xs => {
  const s = sorted(xs)
  const m = Math.floor(s.length / 2)
  return s.length === 0 ? NaN : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const mean = xs => (xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length)
const fmt = (v, d = 1) => (Number.isNaN(v) ? '-' : Number.isInteger(v) ? String(v) : v.toFixed(d))

// The view arms: median (min to max) of each measure for each task and arm, and the wrong calls from the server logs as sums.
const virtualTable = (rows, arms, tasks) => {
  const spread = (rs, f, d = 0) => {
    const xs = rs.map(f)
    return `${fmt(median(xs), d)} (${fmt(Math.min(...xs), d)} to ${fmt(Math.max(...xs), d)})`
  }
  const sum = (rs, f) => rs.reduce((n, r) => n + f(r), 0)
  console.log('\n### view arms: median (min to max) per run, wrong calls as sums\n')
  console.log(
    '| task | arm | correct | cost USD | turns | search_tools | tool result chars | seconds | wrong-tool calls | wrong-env calls | runs with a wrong-env call | calls per server |',
  )
  console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
  const groups = [...tasks.map(t => [t, r => r.task === t])]
  const isJob = r => JOB_TASKS.some(t => t.id === r.task)
  const isTwin = r => !isJob(r) && VIEW_TASKS.find(t => t.id === r.task).twin
  groups.push(['all twin', isTwin], ['all old', r => !isJob(r) && !isTwin(r)], ['all jobs', isJob], ['all', () => true])
  for (const [label, pick] of groups)
    for (const arm of arms) {
      const rs = rows.filter(r => r.arm === arm && pick(r))
      if (rs.length === 0) continue
      const servers = {}
      for (const r of rs) for (const [k, n] of Object.entries(r.byServer)) servers[k] = (servers[k] ?? 0) + n
      console.log(
        `| ${label} | ${arm} | ${rs.filter(r => r.correct).length}/${rs.length} | ${spread(rs, r => r.costUsd, 4)} | ${spread(rs, r => r.turns)} | ${spread(rs, r => r.searchTools)} | ${spread(rs, r => r.toolResultChars)} | ${spread(rs, r => r.seconds, 1)} | ${sum(rs, r => r.wrongTool)} | ${sum(rs, r => r.wrongEnv)} | ${rs.filter(r => r.wrongEnv > 0).length} | ${Object.entries(
          servers,
        )
          .map(([k, n]) => `${k} ${n}`)
          .join(', ')} |`,
      )
    }
}

const report = rows => {
  const arms = Object.keys(ARMS).filter(a => rows.some(r => r.arm === a))
  const tasks = [...new Set(rows.map(r => r.task))]
  const of = (arm, task) => rows.filter(r => r.arm === arm && (task === undefined || r.task === task))
  console.log(`runs: ${arms.map(a => `${a} ${of(a).length}`).join(', ')}`)
  console.log(`total spend: $${rows.reduce((n, r) => n + r.costUsd, 0).toFixed(4)}`)
  console.log(`models: ${[...new Set(rows.flatMap(r => r.models))].join(', ')}`)
  for (const arm of arms) {
    const rs = of(arm)
    console.log(`\n### ${arm} (${rs.length} runs, ${rs.filter(r => r.correct).length} correct)\n`)
    console.log('| metric | mean | median | min | max |')
    console.log('|---|---:|---:|---:|---:|')
    for (const [name, f, d] of METRICS.slice(1)) {
      const xs = rs.map(f)
      console.log(
        `| ${name.trim()} | ${fmt(mean(xs), d ?? 1)} | ${fmt(median(xs), d ?? 1)} | ${fmt(Math.min(...xs), d ?? 1)} | ${fmt(Math.max(...xs), d ?? 1)} |`,
      )
    }
  }
  if (of('both').length > 0) {
    console.log('\n### both: the path the model picked\n')
    console.log('| task | runs with run_code | runs with direct calls | run_code calls | direct calls |')
    console.log('|---|---:|---:|---:|---:|')
    for (const task of [...tasks, undefined]) {
      const rs = of('both', task)
      if (rs.length === 0) continue
      const runs = f => `${rs.filter(r => f(r) > 0).length}/${rs.length}`
      const sum = f => rs.reduce((n, r) => n + f(r), 0)
      console.log(
        `| ${task ?? 'all'} | ${runs(r => r.runCode)} | ${runs(r => r.directBench)} | ${sum(r => r.runCode)} | ${sum(r => r.directBench)} |`,
      )
    }
  }
  if (arms.length === 2) {
    const [a, b] = arms
    console.log(`\n### per task: median (min to max), ${b} against ${a}\n`)
    console.log(
      `| task | correct ${a} | correct ${b} | cost ${a} | cost ${b} | cost change | input ${a} | input ${b} | output ${a} | output ${b} |`,
    )
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    const cell = (rs, f, d) => {
      const xs = rs.map(f)
      return `${fmt(median(xs), d)} (${fmt(Math.min(...xs), d)} to ${fmt(Math.max(...xs), d)})`
    }
    for (const task of [...tasks, undefined]) {
      const ra = of(a, task)
      const rb = of(b, task)
      const change = median(rb.map(r => r.costUsd)) / median(ra.map(r => r.costUsd)) - 1
      console.log(
        `| ${task ?? 'all'} | ${ra.filter(r => r.correct).length}/${ra.length} | ${rb.filter(r => r.correct).length}/${rb.length} | ${cell(ra, r => r.costUsd, 4)} | ${cell(rb, r => r.costUsd, 4)} | ${(100 * change).toFixed(0)}% | ${cell(ra, r => r.inputTokens, 0)} | ${cell(rb, r => r.inputTokens, 0)} | ${cell(ra, r => r.outputTokens, 0)} | ${cell(rb, r => r.outputTokens, 0)} |`,
      )
    }
    const behavior = [
      ['turns', r => r.turns],
      ['MCP calls', r => r.mcpCalls],
      ['search_tools', r => r.searchTools],
      ['run_code', r => r.runCode],
      ['failed run_code', r => r.failedRunCode],
      ['ToolSearch', r => r.toolSearch],
      ['server chars', r => r.serverChars],
      ['chars in context', r => r.toolResultChars],
    ]
    console.log(`\n### per task: median per run, ${a} / ${b}\n`)
    console.log(`| task | ${behavior.map(([name]) => name).join(' | ')} |`)
    console.log(`|---|${behavior.map(() => '---:').join('|')}|`)
    for (const task of [...tasks, undefined]) {
      const cells = behavior.map(
        ([, f]) => `${fmt(median(of(a, task).map(f)), 0)} / ${fmt(median(of(b, task).map(f)), 0)}`,
      )
      console.log(`| ${task ?? 'all'} | ${cells.join(' | ')} |`)
    }
  }
  if (rows.some(r => r.byServer))
    virtualTable(
      rows.filter(r => r.byServer),
      arms,
      tasks,
    )
  if (rows.some(r => r.arm === 'view-tools') && rows.some(r => r.arm === 'flat')) {
    const g = gateB(rows)
    console.log(
      `\ngate B: view-tools against flat, summed medians of cost: jobs ${fmt(g.jobs.ratio, 2)} over ${g.jobs.tasks} tasks (at most ${GATE_B.jobs}), others ${fmt(g.others.ratio, 2)} over ${g.others.tasks} (at most ${GATE_B.others}), wrong view-tools answers ${g.wrong}: ${g.pass ? 'PASS' : 'FAIL'}`,
    )
    console.log(
      `view tool calls of view-tools: ${rows.filter(r => r.arm === 'view-tools').reduce((n, r) => n + r.viewToolCalls, 0)}`,
    )
  }
  const wrong = rows.filter(r => !r.correct)
  if (wrong.length > 0) {
    console.log('\n### wrong answers\n')
    for (const r of wrong)
      console.log(
        `- ${r.task}-${r.arm}-${r.rep}${r.error ? ` (${r.error})` : ''}: ${scrubHome(r.answer).replace(/\s+/g, ' ')}`,
      )
  }
  const others = {}
  for (const name of rows.flatMap(r => r.otherTools)) others[name] = (others[name] ?? 0) + 1
  const counted = Object.entries(others).map(([n, k]) => `${n} ${k}`)
  console.log(`\nbuilt-in tools called: ${counted.join(', ') || 'none'}`)
  console.log(`plugins: ${[...new Set(rows.flatMap(r => r.initPlugins))].join(', ') || 'none'}`)
  const odd = rows.filter(r => r.hookEvents > 0 || r.initMcp.some(s => !s.endsWith(':connected')))
  for (const r of odd)
    console.log(`CHECK ${r.task}-${r.arm}-${r.rep}: ${r.hookEvents} hook events, MCP servers [${r.initMcp}]`)
  console.log(`\nrows: ${scrubHome(path.join(out, 'results.jsonl'))}`)
}

if (reportOnly) {
  report(remeasure(readLines(path.join(out, 'results.jsonl'))))
} else {
  const probeDir = path.join(out, 'probe')
  fs.mkdirSync(probeDir, { recursive: true })
  const defs = {}
  for (const arm of armIds) {
    // One folder for each arm, so the fresh HOME of an arm never holds the hint file of another.
    const armDir = path.join(probeDir, arm)
    fs.mkdirSync(armDir, { recursive: true })
    const servers = ARMS[arm].servers({ dir: armDir, log: path.join(armDir, 'calls.jsonl'), task: tasksToRun[0] })
    const listed = await Promise.all(Object.values(servers).map(listServer))
    defs[arm] = {
      tools: listed.flatMap(l => l.tools.map(t => t.name)),
      toolChars: listed.reduce((n, l) => n + JSON.stringify(l.tools).length, 0),
      instructionChars: listed.reduce((n, l) => n + l.instructions.length, 0),
    }
  }
  const benchTools = (await listServer(benchServer(path.join(probeDir, 'calls.jsonl')))).tools.map(t => t.name)
  fs.writeFileSync(path.join(out, 'definitions.json'), `${JSON.stringify(defs, null, 2)}\n`)
  for (const [arm, d] of Object.entries(defs))
    console.log(
      `${arm}: ${d.tools.join(', ')}: ${d.toolChars} chars of tool JSON, ${d.instructionChars} of instructions`,
    )
  if (opts['dry-run']) {
    for (const arm of armIds)
      console.log(
        `${arm} allows: ${ARMS[arm].allowed(benchTools).join(',')}${ARMS[arm].lean ? ' (lean: --tools "", no built-in tools)' : ''}`,
      )
    process.exit(0)
  }

  const jobs = plan().map(job => ({ ...job, benchTools }))
  console.log(`${jobs.length} runs, ${parallel} at a time, stop after $${maxSpend}, into ${scrubHome(out)}`)
  const rows = []
  let spent = 0
  let next = 0
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < jobs.length && spent < maxSpend) {
        const job = jobs[next++]
        const { cwd, row } = await runOne(job)
        for (const removed of forgetRuns([cwd])) console.log(`removed ${scrubHome(removed)}`)
        rows.push(row)
        spent += row.costUsd
        fs.appendFileSync(path.join(out, 'results.jsonl'), `${JSON.stringify(row)}\n`)
        console.log(
          `${String(rows.length).padStart(3)}/${jobs.length} ${row.task}-${row.arm}-${row.rep} ${row.correct ? 'ok   ' : 'WRONG'} calls=${row.mcpCalls} run_code=${row.runCode} direct=${row.directBench} turns=${row.turns} in=${row.inputTokens} $${row.costUsd.toFixed(4)} total $${spent.toFixed(4)}`,
        )
      }
    }),
  )
  if (next < jobs.length) console.log(`stopped after $${spent.toFixed(4)}: ${jobs.length - next} runs not started`)
  report(rows)
}
