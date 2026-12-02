// Step 0 of the Tasks POC (issue #91, decision 050): does Claude Code make an MCP task at all? It starts interactive Claude Code in a
// pseudo terminal with a temp HOME, whose one MCP server is bench/task-server.mjs behind the raw stdio tee (bench/tee.mjs, no SDK),
// and records every method between the two. It is built on the parts of bench/skills-probe.mjs.
//
//   node bench/tasks-probe.mjs <free|paid> [--pty-dir DIR] [--claude PATH] [--claude-config DIR] [--api-key-file FILE]
//        [--out DIR] [--seconds N] [--max-spend USD] [--dry-run]
//
// Cells: `free` (no model call: the first method, the /mcp protocol row, whether the tasks extension is in any client message) and
// `paid` (one Haiku turn that calls `long_job` for --seconds (default 60) of real time: whether the call carried the opt-in, whether the
// answer was taken as a task, each tasks/* method with its time, the /tasks screen). `--dry-run` starts nothing.
//
// - Build nothing: the server is bench/task-server.mjs, no toolscript in front. node-pty and @xterm/headless come from --pty-dir
//   (default `<temp>/ptytry`), as in bench/skills-probe.mjs.
// - Credential, exactly as skills-probe.mjs: a Claude Code config folder with a login (--claude-config) or an API key in a file
//   (--api-key-file; only in the environment of the child, redacted from every line). With neither, the config is a new temp folder
//   with no login and Claude Code stops at its login screen: the run says so.
// - Spend: the paid cell is one turn, refused when the estimate (TURN_ESTIMATE_USD, a guess) is over --max-spend (default 0.10). The
//   cost printed is tokens times Haiku list prices, an API-equivalent estimate. The turn ends at TURN_TIMEOUT_MS. The free cell spends nothing.
// - It reads no toolscript config or token file, writes only into --out (default a temp folder), removes the Claude Code project
//   folder of its cwd (bench/forget.mjs) and imports no SDK. It is not in `npm test` or CI.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { forgetRuns } from './forget.mjs'
import { parseLog, protocolRows, redact } from './probe-log.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = 'tasks'
const TASKS_ID = 'io.modelcontextprotocol/tasks'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const TURN_ESTIMATE_USD = 0.05
const TURN_TIMEOUT_MS = 300_000
// Haiku list prices in USD per million tokens: an API-equivalent estimate, not a bill (the plan is not metered per token).
const PRICE = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 }

const CELLS = {
  free: { turn: undefined, about: 'no model call: first method, /mcp rows, whether the tasks extension is sent' },
  paid: {
    turn: seconds =>
      `Call the long_job tool of the ${SERVER} MCP server with seconds ${seconds} and id "probe-1". Wait for it to finish and tell me the number it returns.`,
    about:
      'one Haiku turn that calls long_job: opt-in, task or not, each tasks/* method with its time, the /tasks screen',
  },
}
const USAGE = `usage: node bench/tasks-probe.mjs <${Object.keys(CELLS).join('|')}> [--pty-dir DIR] [--claude PATH] [--claude-config DIR] [--api-key-file FILE] [--out DIR] [--seconds N] [--max-spend USD] [--dry-run]`
let positionals
let opts
try {
  ;({ values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'pty-dir': { type: 'string' },
      claude: { type: 'string' },
      'claude-config': { type: 'string' },
      'api-key-file': { type: 'string' },
      out: { type: 'string' },
      seconds: { type: 'string', default: '60' },
      'max-spend': { type: 'string', default: '0.10' },
      'dry-run': { type: 'boolean' },
    },
  }))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}
const cell = positionals[0]
if (positionals.length !== 1 || !(cell in CELLS)) {
  console.error(USAGE)
  process.exit(2)
}
const maxSpend = Number(opts['max-spend'])
const seconds = Number(opts.seconds)
if (!(maxSpend >= 0) || !(seconds > 0)) {
  console.error('--max-spend and --seconds are numbers')
  process.exit(2)
}
const spec = CELLS[cell]
const apiKey = opts['api-key-file'] === undefined ? undefined : fs.readFileSync(opts['api-key-file'], 'utf8').trim()
const secrets = apiKey === undefined ? [] : [apiKey]
const say = text => console.log(redact(text, secrets))
const out = path.resolve(opts.out ?? path.join(os.tmpdir(), 'tasks-probe'))

const plan = [
  `cell ${cell}: ${spec.about}`,
  `server: bench/task-server.mjs behind bench/tee.mjs, Claude Code with MCP_PROTOCOL_NEGOTIATION=auto, no toolscript`,
  `run folder: ${out}/run-${cell}-<time> (temp HOME, config, cwd, server.log, job.log, the screens)`,
  `Claude Code config: ${opts['claude-config'] === undefined ? 'a new temp folder (no login)' : opts['claude-config']}`,
  `credential: ${apiKey === undefined ? 'the login of the Claude Code config' : 'an API key from a file, redacted from every output'}`,
  `model turns: ${spec.turn === undefined ? '0 (no spend)' : `1 (Haiku, long_job for ${seconds} s, at most ${TURN_TIMEOUT_MS / 1000} s)`}`,
  `spend: estimate $${(spec.turn === undefined ? 0 : TURN_ESTIMATE_USD).toFixed(2)} (a guess, not a bound), cap $${maxSpend.toFixed(2)}`,
].join('\n')
if (opts['dry-run']) {
  say(`${plan}\n(dry run: nothing started)`)
  process.exit(0)
}
if (spec.turn !== undefined && TURN_ESTIMATE_USD > maxSpend) {
  say(`${plan}\nrefused: the estimate is over --max-spend`)
  process.exit(2)
}
const taskServer = path.join(HERE, 'task-server.mjs')

const loadPty = dir => {
  const req = createRequire(path.join(path.resolve(dir), 'package.json'))
  return { pty: req('node-pty'), Terminal: req('@xterm/headless').Terminal }
}
let term
try {
  term = loadPty(opts['pty-dir'] ?? path.join(os.tmpdir(), 'ptytry'))
} catch {
  say(
    'node-pty and @xterm/headless are not in --pty-dir: `npm i node-pty@1 @xterm/headless@6` in a folder outside the repo, then pass --pty-dir',
  )
  process.exit(2)
}
const findClaude = given => {
  if (given !== undefined) return given
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude']
  for (const dir of (process.env.PATH ?? '').split(path.delimiter))
    for (const name of names) if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name)
  return undefined
}
const claude = findClaude(opts.claude)
if (claude === undefined) {
  say('no claude executable on PATH: pass --claude <path to claude.exe>')
  process.exit(2)
}

fs.mkdirSync(out, { recursive: true })
const run = fs.mkdtempSync(path.join(out, `run-${cell}-`))
const home = path.join(run, 'home')
const cwd = path.join(run, 'cwd')
const log = path.join(run, 'server.log')
const jobLog = path.join(run, 'job.log')
const tempConfig = opts['claude-config'] === undefined ? path.join(run, 'claude-config') : undefined
const claudeConfig = path.resolve(opts['claude-config'] ?? tempConfig)
for (const dir of [path.join(home, 'AppData', 'Roaming'), cwd, ...(tempConfig === undefined ? [] : [tempConfig])])
  fs.mkdirSync(dir, { recursive: true })
const mcpConfig = path.join(run, 'mcp.json')
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      [SERVER]: {
        type: 'stdio',
        command: process.execPath,
        args: [path.join(HERE, 'tee.mjs'), log, process.execPath, taskServer],
        env: { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), BENCH_JOB_LOG: jobLog },
      },
    },
  }),
)

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|TOOLSCRIPT_)/.test(k)))
env.CLAUDE_CONFIG_DIR = claudeConfig
env.MCP_PROTOCOL_NEGOTIATION = 'auto'
if (apiKey !== undefined) env.ANTHROPIC_API_KEY = apiKey
const args = [
  '--strict-mcp-config',
  '--mcp-config',
  mcpConfig,
  ...(spec.turn === undefined ? [] : ['--model', 'haiku', '--allowedTools', `mcp__${SERVER}__long_job`]),
]
const screenTerm = new term.Terminal({ cols: 160, rows: 50, allowProposedApi: true })
const conhosts = () => {
  if (process.platform !== 'win32') return new Set()
  try {
    return new Set(
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} and Name='conhost.exe'").ProcessId`,
        ],
        { encoding: 'utf8', windowsHide: true },
      )
        .split(/\s+/)
        .filter(Boolean)
        .map(Number),
    )
  } catch {
    return new Set()
  }
}
const consolesBefore = conhosts()
const child = term.pty.spawn(claude, args, {
  name: 'xterm-256color',
  cols: 160,
  rows: 50,
  cwd,
  env,
  ...(process.platform === 'win32' && { useConpty: true }),
})
let exited = false
child.onData(d => screenTerm.write(d))
screenTerm.onData(d => child.write(d))
child.onExit(() => (exited = true))

const trace = text => fs.appendFileSync(path.join(run, 'trace.txt'), `${new Date().toISOString()} ${text}\n`)
const screen = () => {
  const b = screenTerm.buffer.active
  const lines = []
  for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}
const save = (name, text = screen()) => {
  trace(`screen ${name}`)
  fs.writeFileSync(path.join(run, name), redact(text, secrets))
}
const DIALOGS = [['Yes, I trust this folder', 'Yes, I trust']]
const choose = async option => {
  const onIt = () =>
    screen()
      .split('\n')
      .some(l => l.includes('❯') && (option === undefined || l.includes(option)))
  for (let i = 0; i < 12 && !onIt(); i++) {
    child.write('\x1b[B')
    await sleep(400)
  }
  if (!onIt()) throw new Error(`could not select "${option}"`)
  child.write('\r')
  await sleep(1500)
}
const answered = new Map()
const occurrences = (s, text) => s.split(text).length - 1
const until = async (ready, ms, what) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (exited) throw new Error(`claude exited while waiting for ${what}`)
    const s = screen()
    const dialog = DIALOGS.find(([text]) => occurrences(s, text) > (answered.get(text) ?? 0))
    if (dialog !== undefined) {
      answered.set(dialog[0], occurrences(s, dialog[0]))
      await choose(dialog[1])
    } else if (ready(s)) return
    await sleep(300)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const transcripts = () => {
  const dir = path.join(claudeConfig, 'projects')
  if (!fs.existsSync(dir)) return []
  const mine = fs
    .readdirSync(dir)
    .filter(
      n => n === cwd.replace(/[^a-zA-Z0-9]/g, '-') || n === fs.realpathSync.native(cwd).replace(/[^a-zA-Z0-9]/g, '-'),
    )
  return mine.flatMap(n =>
    fs
      .readdirSync(path.join(dir, n))
      .filter(f => f.endsWith('.jsonl'))
      .map(f => path.join(dir, n, f)),
  )
}
const turnDone = () => transcripts().some(f => fs.readFileSync(f, 'utf8').includes('"subtype":"turn_duration"'))
const usage = () => {
  const total = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
  const seen = new Set()
  for (const f of transcripts())
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      try {
        const m = JSON.parse(line)
        const u = m.message?.usage
        if (u === undefined || seen.has(m.message.id ?? m.uuid)) continue
        seen.add(m.message.id ?? m.uuid)
        total.calls++
        total.input += u.input_tokens ?? 0
        total.cacheRead += u.cache_read_input_tokens ?? 0
        total.cacheWrite += u.cache_creation_input_tokens ?? 0
        total.output += u.output_tokens ?? 0
      } catch {
        // not a message line
      }
    }
  return {
    ...total,
    usd:
      (total.input * PRICE.input +
        total.cacheRead * PRICE.cacheRead +
        total.cacheWrite * PRICE.cacheWrite +
        total.output * PRICE.output) /
      1e6,
  }
}

let error
let callAt
let doneAt
try {
  await until(s => /for shortcuts|shift\+tab to cycle|\? for/.test(s) && s.includes('❯'), 75_000, 'the input box')
  save('start-screen.txt')
  await sleep(8000)
  child.write('/mcp')
  await sleep(800)
  child.write('\r')
  await sleep(2500)
  save('mcp-screen.txt')
  child.write('\r')
  await sleep(2500)
  save('mcp-detail-screen.txt')
  child.write('\x1b')
  await sleep(500)
  child.write('\x1b')
  await sleep(800)
  if (spec.turn !== undefined) {
    child.write(spec.turn(seconds))
    await sleep(1500)
    child.write('\r')
    callAt = Date.now()
    trace('prompt sent')
    await until(s => /long_job/.test(s), 60_000, 'the long_job call on the screen')
    await sleep(Math.max(0, 20_000 - (Date.now() - callAt)))
    save('during-20s-screen.txt')
    child.write('/tasks')
    await sleep(800)
    child.write('\r')
    await sleep(2500)
    save('tasks-screen.txt')
    child.write('\x1b')
    await sleep(800)
    await until(turnDone, TURN_TIMEOUT_MS, 'the end of the turn')
    doneAt = Date.now()
    await sleep(1500)
    save('turn-screen.txt')
  }
} catch (e) {
  error = String(e instanceof Error ? e.message : e)
  save('error-screen.txt')
} finally {
  trace('finally')
  child.write('\x1b')
  await sleep(300)
  child.write('/exit')
  await sleep(400)
  child.write('\r')
  for (let i = 0; i < 20 && !exited; i++) await sleep(250)
  if (!exited) {
    child.write('\x03')
    await sleep(300)
    child.write('\x03')
    await sleep(1500)
  }
  if (!exited) child.kill()
  await sleep(500)
  child.destroy?.()
  for (const pid of conhosts())
    if (!consolesBefore.has(pid))
      try {
        process.kill(pid)
      } catch {
        // It ended between the list and the kill.
      }
  trace('ended')
}

const read = name => (fs.existsSync(path.join(run, name)) ? fs.readFileSync(path.join(run, name), 'utf8') : '')
const lines = fs.existsSync(log) ? parseLog(fs.readFileSync(log, 'utf8')) : []
const jobs = fs.existsSync(jobLog) ? parseLog(fs.readFileSync(jobLog, 'utf8')) : []
const ins = lines.filter(l => l.dir === 'in' && typeof l.method === 'string')
const outs = lines.filter(l => l.dir === 'out' && l.for !== undefined)
const extensionsOf = l => Object.keys(l.clientCapabilities?.extensions ?? {})
const sentTasks = ins.filter(l => extensionsOf(l).includes(TASKS_ID))
const call = ins.find(l => l.method === 'tools/call')
const answerOf = l => outs.find(o => o.id === l.id && o.for === l.method)
const callAnswer = call === undefined ? undefined : answerOf(call)
const taskCalls = ins.filter(l => l.method.startsWith('tasks/'))
const firstAt = ins[0]?.t === undefined ? undefined : Date.parse(ins[0].t)
const rel = t => (firstAt === undefined ? '?' : `+${((Date.parse(t) - firstAt) / 1000).toFixed(1)}s`)
const methodTable = ins.map(l => {
  const a = answerOf(l)
  return `${rel(l.t)} ${l.method}${l.tool ? ` (${l.tool})` : ''}${l.taskId ? ` task ${l.taskId.slice(0, 8)}` : ''} ext=[${extensionsOf(l).join(',')}] -> ${a === undefined ? 'no answer' : a.error !== undefined ? `error ${a.error}` : `${a.resultType ?? 'result'}${a.taskStatus ? ` ${a.taskStatus}` : ''}`}`
})
const spent = spec.turn === undefined ? undefined : usage()
const rows = [
  ['cell', `${cell}: ${spec.about}`],
  [
    'claude code',
    (
      read('start-screen.txt')
        .split('\n')
        .find(l => /Claude Code v/.test(l)) ?? ''
    )
      .replace(/.*Claude Code /, '')
      .trim() || 'unknown',
  ],
  [
    'login line',
    (
      read('start-screen.txt')
        .split('\n')
        .find(l => / · /.test(l)) ?? ''
    ).trim() || 'unknown',
  ],
  ['first method', ins[0]?.method ?? null],
  ['version in first message', ins[0]?.version ?? null],
  ['client extensions (union of all messages)', [...new Set(ins.flatMap(extensionsOf))].sort().join(', ') || 'none'],
  [
    'tasks extension in any client message',
    sentTasks.length > 0
      ? `yes, ${sentTasks.length} of ${ins.length} (${[...new Set(sentTasks.map(l => l.method))].join(', ')})`
      : 'no',
  ],
  [
    'server offered the tasks extension',
    JSON.stringify(outs.find(o => o.for === 'server/discover')?.capabilities?.extensions ?? null),
  ],
  [
    '/mcp protocol rows',
    [...protocolRows(read('mcp-screen.txt')), ...protocolRows(read('mcp-detail-screen.txt'))].join(' | ') || 'none',
  ],
  ['tools/call sent', ins.filter(l => l.method === 'tools/call').length],
  ['the call carried the opt-in', call === undefined ? 'no call' : extensionsOf(call).includes(TASKS_ID)],
  [
    'answer to the call',
    callAnswer === undefined
      ? 'none'
      : callAnswer.error !== undefined
        ? `error ${callAnswer.error}`
        : `${callAnswer.resultType ?? 'result'}${callAnswer.taskId ? ` task ${callAnswer.taskId}` : ''}`,
  ],
  ['a task was created', jobs.some(j => j.event === 'rpc' && j.result === 'task')],
  ['tasks/* methods sent', taskCalls.length === 0 ? 'none' : taskCalls.map(l => `${l.method} ${rel(l.t)}`).join(', ')],
  [
    'job log',
    jobs
      .map(
        j =>
          `${j.event}${j.method ? ' ' + j.method : ''}${j.status ? ' ' + j.status : ''}${j.error ? ' ' + j.error : ''}`,
      )
      .join(' | ') || 'none',
  ],
  [
    'seconds from prompt to end of turn',
    callAt !== undefined && doneAt !== undefined ? ((doneAt - callAt) / 1000).toFixed(1) : 'n/a',
  ],
  [
    '/tasks screen',
    read('tasks-screen.txt')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .slice(-8)
      .join(' | ') || 'none',
  ],
  ...(spent === undefined
    ? []
    : [['tokens and cost estimate of the turn', JSON.stringify({ ...spent, usd: Number(spent.usd.toFixed(4)) })]]),
  ['error', error ?? 'none'],
  ['run folder', run],
]
say(rows.map(([k, v]) => `${String(k).padEnd(42)} ${v}`).join('\n'))
say(`\nmethods, in order, with the time since the first message:\n${methodTable.join('\n') || 'none'}`)
fs.writeFileSync(
  path.join(run, 'summary.json'),
  redact(JSON.stringify({ cell, rows: Object.fromEntries(rows), methods: methodTable }, null, 2), secrets),
)
for (const removed of forgetRuns([cwd, fs.realpathSync.native(cwd)])) say(`removed ${removed}`)
if (tempConfig !== undefined) fs.rmSync(tempConfig, { recursive: true, force: true, maxRetries: 3 })
process.exit(error === undefined ? 0 : 1)
