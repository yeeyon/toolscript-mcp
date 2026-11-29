// A small probe of what Claude Code does with toolscript-mcp on the 2026-07-28 protocol and with MCP Skills (issue #229, S4).
// It starts interactive Claude Code in a pseudo terminal against the built toolscript of --head, with a temp HOME and a config
// whose one server (`atlassian`, the bench fake) matches the bundled Jira hint, and records every method between the two through
// a raw stdio tee (bench/tee.mjs). It is a probe, not a benchmark: it counts nothing and compares nothing.
//
//   node bench/skills-probe.mjs <cell> [--head DIR] [--pty-dir DIR] [--claude PATH] [--claude-config DIR]
//        [--api-key-file FILE] [--out DIR] [--max-spend USD] [--dry-run]
//
// Cells: auto and legacy (no model call), auto-haiku (one Haiku turn that asks for the hint), approval and roots (one Haiku turn
// each, against toolscript itself: an ask rule, a Workspace root). `--dry-run` prints the plan and starts nothing.
//
// - Build first (`npm run build` in --head, default this repo). node-pty and @xterm/headless come from --pty-dir (default
//   `<temp>/ptytry`), as in bench/interactive.mjs: `npm i node-pty@1 @xterm/headless@6` in a folder outside the repo.
// - Credential: a Claude Code config folder with a login (--claude-config) or an API key in a file (--api-key-file). The key goes
//   only into the environment of the child and is redacted from every line that this script prints or writes. With neither, the
//   config is a new temp folder with no login and Claude Code stops at its login screen: the run then says so.
// - Spend: a cell with a model turn runs one turn, and is refused when the estimate (TURN_ESTIMATE_USD, a guess) is over
//   --max-spend (default 0.10). The turn ends at 240 s. The cells with no model turn spend nothing.
// - It reads no real config or token file of toolscript, writes only into --out (default a temp folder), removes the Claude Code
//   project folder of its cwd (bench/forget.mjs) and imports no SDK. It is not in `npm test` or CI.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { forgetRuns } from './forget.mjs'
import {
  CELLS,
  CELL_NAMES,
  SKILLS_ID,
  TURN_ESTIMATE_USD,
  TURN_TIMEOUT_MS,
  parseLog,
  planText,
  protocolRows,
  redact,
  slashLines,
  summarize,
} from './probe-log.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const SERVER = 'toolscript'
const sleep = ms => new Promise(r => setTimeout(r, ms))

const USAGE = `usage: node bench/skills-probe.mjs <${CELL_NAMES.join('|')}> [--head DIR] [--pty-dir DIR] [--claude PATH] [--claude-config DIR] [--api-key-file FILE] [--out DIR] [--max-spend USD] [--dry-run]`
let positionals
let opts
try {
  ;({ values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      head: { type: 'string' },
      'pty-dir': { type: 'string' },
      claude: { type: 'string' },
      'claude-config': { type: 'string' },
      'api-key-file': { type: 'string' },
      out: { type: 'string' },
      'max-spend': { type: 'string', default: '0.10' },
      'dry-run': { type: 'boolean' },
    },
  }))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}
const cell = positionals[0]
if (positionals.length !== 1 || !CELL_NAMES.includes(cell)) {
  console.error(USAGE)
  process.exit(2)
}
const maxSpend = Number(opts['max-spend'])
if (!(maxSpend >= 0)) {
  console.error('--max-spend is a number of USD')
  process.exit(2)
}
const head = path.resolve(opts.head ?? ROOT)
const out = path.resolve(opts.out ?? path.join(os.tmpdir(), 'skills-probe'))
const spec = CELLS[cell]
const apiKey = opts['api-key-file'] === undefined ? undefined : fs.readFileSync(opts['api-key-file'], 'utf8').trim()
const secrets = apiKey === undefined ? [] : [apiKey]
const say = text => console.log(redact(text, secrets))

const plan = planText({ cell, head, out, claudeConfig: opts['claude-config'], maxSpend, apiKey: apiKey !== undefined })
if (opts['dry-run']) {
  say(`${plan}\n(dry run: nothing started)`)
  process.exit(0)
}
if (spec.turn !== undefined && TURN_ESTIMATE_USD > maxSpend) {
  say(`${plan}\nrefused: the estimate is over --max-spend`)
  process.exit(2)
}
const main = path.join(head, 'dist', 'host', 'main.js')
const fake = path.join(head, 'bench', 'fake-server.mjs')
for (const file of [main, fake])
  if (!fs.existsSync(file)) {
    say(`missing ${file}: run \`npm run build\` in --head first`)
    process.exit(2)
  }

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

// On Windows `claude` on PATH can be a .cmd shim of npm, which a pty cannot start: --claude names claude.exe.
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

// The run folder. `cwd` is named `cwd` so that forget.mjs accepts it.
fs.mkdirSync(out, { recursive: true })
const run = fs.mkdtempSync(path.join(out, `run-${cell}-`))
const home = path.join(run, 'home')
const cwd = path.join(run, 'cwd')
const log = path.join(run, 'server.log')
const tempConfig = opts['claude-config'] === undefined ? path.join(run, 'claude-config') : undefined
const claudeConfig = path.resolve(opts['claude-config'] ?? tempConfig)
for (const dir of [path.join(home, 'AppData', 'Roaming'), cwd, ...(tempConfig === undefined ? [] : [tempConfig])])
  fs.mkdirSync(dir, { recursive: true })

const toolscriptConfig = path.join(run, 'toolscript.json')
fs.writeFileSync(
  toolscriptConfig,
  JSON.stringify({
    mcpServers: { atlassian: { command: process.execPath, args: [fake] } },
    policy: spec.policy ?? [{ match: 'mcp__*', action: 'allow' }],
    ...(spec.workspace ? { workspace: { roots: [{ path: cwd }] } } : {}),
  }),
)
const mcpConfig = path.join(run, 'mcp.json')
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      [SERVER]: {
        type: 'stdio',
        command: process.execPath,
        args: [path.join(HERE, 'tee.mjs'), log, process.execPath, main, '--config', toolscriptConfig],
        env: {
          HOME: home,
          USERPROFILE: home,
          APPDATA: path.join(home, 'AppData', 'Roaming'),
          TOOLSCRIPT_PROTOCOL: spec.protocol,
          TOOLSCRIPT_SHARE: '0',
        },
      },
    },
  }),
)

// The variables of a parent Claude Code session, the operator's TOOLSCRIPT_* and any ANTHROPIC_* never reach the child.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|TOOLSCRIPT_)/.test(k)))
env.CLAUDE_CONFIG_DIR = claudeConfig
env.MCP_PROTOCOL_NEGOTIATION = 'auto'
if (apiKey !== undefined) env.ANTHROPIC_API_KEY = apiKey

const args = [
  '--strict-mcp-config',
  '--mcp-config',
  mcpConfig,
  ...(spec.turn === undefined ? [] : ['--model', 'haiku']),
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
screenTerm.onData(d => child.write(d)) // Claude Code asks the terminal questions and waits for the answers
child.onExit(() => (exited = true))

const trace = text => fs.appendFileSync(path.join(run, 'trace.txt'), `${new Date().toISOString()} ${text}\n`)
const screen = () => {
  const b = screenTerm.buffer.active
  const lines = []
  for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}
const save = (name, text = screen()) => fs.writeFileSync(path.join(run, name), redact(text, secrets))

// A prompt that the run may accept: the text that shows it, and the option to choose when it is not the first.
const DIALOGS = [
  ['Yes, I trust this folder', 'Yes, I trust'],
  // Never "Allow this version": it writes the user settings of the operator. Claude Code 2.1.332 allows an MCP skill only by a
  // rule in the user or policy settings or by a person in the session.
  [`Use skill "${SERVER}:`, 'Allow once'],
  ['requests your input', undefined],
]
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
// The screen keeps its history, so a prompt is answered once for each time that its text appears.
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
  const total = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  for (const f of transcripts())
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      try {
        const u = JSON.parse(line).message?.usage
        if (u === undefined) continue
        total.input += u.input_tokens ?? 0
        total.cacheRead += u.cache_read_input_tokens ?? 0
        total.cacheWrite += u.cache_creation_input_tokens ?? 0
        total.output += u.output_tokens ?? 0
      } catch {
        // not a message line
      }
    }
  return total
}

let error
try {
  await until(s => /for shortcuts|shift\+tab to cycle|\? for/.test(s) && s.includes('❯'), 75_000, 'the input box')
  save('start-screen.txt')
  await sleep(8000) // the server connects
  child.write(`/${SERVER}`)
  await sleep(2500)
  save('menu-screen.txt')
  for (let i = 0; i < SERVER.length + 2; i++) child.write('\x7f')
  await sleep(800)
  child.write('/mcp')
  await sleep(800)
  child.write('\r')
  await sleep(2500)
  save('mcp-screen.txt')
  child.write('\r') // the details of the first server
  await sleep(2500)
  save('mcp-detail-screen.txt')
  child.write('\x1b')
  await sleep(500)
  child.write('\x1b')
  await sleep(800)
  if (spec.turn !== undefined) {
    child.write(spec.turn)
    await sleep(1500)
    child.write('\r')
    await until(turnDone, TURN_TIMEOUT_MS, 'the end of the turn')
    await sleep(1500)
    save('turn-screen.txt')
  }
} catch (e) {
  error = String(e instanceof Error ? e.message : e)
  save('error-screen.txt')
} finally {
  trace('finally')
  child.write('/exit')
  await sleep(400)
  child.write('\r')
  for (let i = 0; i < 20 && !exited; i++) await sleep(250)
  trace(`exited ${exited}`)
  if (!exited) {
    child.write('\x03')
    await sleep(300)
    child.write('\x03')
    await sleep(1500)
  }
  if (!exited) child.kill()
  await sleep(500)
  trace('killed')
  child.destroy?.()
  trace('destroyed')
  for (const pid of conhosts())
    if (!consolesBefore.has(pid))
      try {
        process.kill(pid)
      } catch {
        // It ended between the list and the kill.
      }
  trace('consoles ended')
}

const read = name => (fs.existsSync(path.join(run, name)) ? fs.readFileSync(path.join(run, name), 'utf8') : '')
const logged = fs.existsSync(log) ? parseLog(fs.readFileSync(log, 'utf8')) : []
const seen = summarize(logged)
const noLogin = error !== undefined && !fs.existsSync(path.join(run, 'start-screen.txt'))
const table = [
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
  ['first method', seen.firstMethod],
  ['era', seen.era],
  ['client extensions (union of all messages)', seen.clientExtensions.join(', ') || 'none'],
  ['skills extension sent by the client', seen.clientExtensions.includes(SKILLS_ID)],
  ['skills/list sent', seen.skillsList],
  ['skills/get sent', seen.skillsGet],
  ['resources/list sent', seen.resourcesList],
  ['resources/read sent', seen.resourcesRead.length === 0 ? false : seen.resourcesRead.join(', ')],
  ['subscriptions/listen sent', seen.subscriptionsListen],
  ['skills offered by the server', seen.skillsOffered],
  ['tools/call sent', seen.toolsCall],
  ['input_required answers', seen.inputRequired],
  ['slash list as shown', slashLines(read('menu-screen.txt'), SERVER).join(' | ') || 'none'],
  [
    '/mcp protocol rows',
    [...protocolRows(read('mcp-screen.txt')), ...protocolRows(read('mcp-detail-screen.txt'))].join(' | ') || 'none',
  ],
  ['methods in order of first message', seen.methods.join(', ') || 'none'],
  ...(spec.turn === undefined ? [] : [['tokens of the turn', JSON.stringify(usage())]]),
  ['error', error ?? 'none'],
  ['run folder', run],
]
if (noLogin)
  table.push([
    'hint',
    'Claude Code never showed its input box: the Claude config has no login. Pass --claude-config <folder with a login> or --api-key-file',
  ])
say(table.map(([k, v]) => `${String(k).padEnd(42)} ${v}`).join('\n'))
fs.writeFileSync(
  path.join(run, 'summary.json'),
  redact(JSON.stringify({ cell, seen, error: error ?? null }, null, 2), secrets),
)

for (const removed of forgetRuns([cwd, fs.realpathSync.native(cwd)])) say(`removed ${removed}`)
if (tempConfig !== undefined) fs.rmSync(tempConfig, { recursive: true, force: true, maxRetries: 3 })
process.exit(error === undefined ? 0 : 1)
