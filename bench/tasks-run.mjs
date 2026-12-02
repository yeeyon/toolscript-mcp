// The driver of the arms and cells of the Tasks POC (issue #91, decision 050; bar `references/bars/tasks-poc.md` of the dev skill).
// Step 0 is bench/tasks-probe.mjs. This runs the cells of bench/tasks-arms.mjs one at a time: interactive Claude Code in a pseudo
// terminal (node-pty from --pty-dir), Haiku, a temp HOME, config and cwd for each run, the raw stdio tee (bench/tee.mjs) in front of
// the MCP server, and the job log (bench/long-job.mjs) as the clock of the job. It spends money.
//
//   node bench/tasks-run.mjs [--only KEY,KEY] [--verdict] [--head DIR] [--pty-dir DIR] [--claude PATH] [--claude-config DIR]
//        [--api-key-file FILE] [--out DIR] [--max-spend USD] [--dry-run]
//
// - `--dry-run` prints the arms, the cells, the wall time and the estimate against --max-spend (default 3) and starts nothing.
// - Each finished run is one line of <out>/rows.jsonl (a later line for a key replaces an earlier one: a rerun). `--verdict` reads that
//   file and prints the verdict of bar rules 13 to 15 and the table. `--only` runs the named cells (keys are in the dry run).
// - Build first (`npm run build` in --head, default this repo) for the `sync` and `autobg` arms. The run folder default is outside the
//   home folder (Claude Code reads ~/.claude/CLAUDE.md as a project file under it and stops at a dialog).
// - Spend: the script stops before a run when the spend so far plus its estimate is over --max-spend, and never raises it. The cost is
//   tokens times Haiku list prices, an API-equivalent estimate (the Team plan is not metered per token).
// - It reads no toolscript config, token file or ~/.claude.json, writes only into --out, ends every process of a run (the keeper
//   too, after it is counted) and imports no SDK. Windows only for the process columns. Not in `npm test` or CI.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { forgetRuns } from './forget.mjs'
import { numberOf } from './long-job.mjs'
import { parseLog, redact } from './probe-log.mjs'
import {
  ARMS,
  CAP_USD,
  EVENTS,
  RESUME_AT_S,
  SECOND_PROMPT_AT_S,
  PING,
  armEnv,
  backgroundedIn,
  cellsFor,
  estimateUsd,
  answeredAt,
  firstAnswer,
  firstPrompt,
  idOf,
  limitHit,
  trustStep,
  parseTranscript,
  planText,
  prompts,
  rowOf,
  runEstimateUsd,
  toolscriptConfig,
  turnEndAfter,
  turnsIn,
  usageIn,
  platformRefusal,
  spentUsd,
  verdictOf,
} from './tasks-arms.mjs'

// node-pty on Windows prints "AttachConsole failed" from its worker when a console is already gone at exit. It is harmless: ignore only that.
process.on('uncaughtException', error => {
  if (!/AttachConsole failed/.test(String(error?.message ?? error))) throw error
})
const HERE = path.dirname(fileURLToPath(import.meta.url))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const USAGE =
  'usage: node bench/tasks-run.mjs [--only KEY,KEY] [--verdict] [--head DIR] [--pty-dir DIR] [--claude PATH] [--claude-config DIR] [--api-key-file FILE] [--out DIR] [--max-spend USD] [--dry-run]'
let opts
try {
  ;({ values: opts } = parseArgs({
    options: {
      only: { type: 'string' },
      verdict: { type: 'boolean' },
      head: { type: 'string' },
      'pty-dir': { type: 'string' },
      claude: { type: 'string' },
      'claude-config': { type: 'string' },
      'api-key-file': { type: 'string' },
      out: { type: 'string' },
      'max-spend': { type: 'string', default: String(CAP_USD) },
      'dry-run': { type: 'boolean' },
    },
  }))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}
const maxSpend = Number(opts['max-spend'])
if (!(maxSpend >= 0)) {
  console.error('--max-spend is a number')
  process.exit(2)
}
const out = path.resolve(opts.out ?? path.join(path.parse(os.tmpdir()).root, 'ts-bench'))
const rowsFile = path.join(out, 'rows.jsonl')
const all = cellsFor()
const only = opts.only === undefined ? undefined : new Set(opts.only.split(','))
const cells = all.filter(c => only === undefined || only.has(c.key))
if (only !== undefined && cells.length !== only.size) {
  console.error(
    `unknown cell key in --only (see the dry run): ${[...only].filter(k => !all.some(c => c.key === k)).join(', ')}`,
  )
  process.exit(2)
}
const apiKey = opts['api-key-file'] === undefined ? undefined : fs.readFileSync(opts['api-key-file'], 'utf8').trim()
const secrets = apiKey === undefined ? [] : [apiKey]
const say = text => console.log(redact(text, secrets))

const readRows = () => {
  const byKey = new Map()
  if (fs.existsSync(rowsFile))
    for (const line of fs.readFileSync(rowsFile, 'utf8').split('\n'))
      try {
        const r = JSON.parse(line)
        byKey.set(r.key, r)
      } catch {
        // not a row
      }
  return [...byKey.values()]
}
const printVerdict = rows => {
  const v = verdictOf(rows)
  say(rows.map(r => JSON.stringify(r)).join('\n'))
  say(`\nverdict: ${v.verdict}\ngains: ${JSON.stringify(v.gains)}\n${v.reasons.map(r => `- ${r}`).join('\n')}`)
}
if (opts.verdict) {
  printVerdict(readRows())
  process.exit(0)
}
if (opts['dry-run'] || estimateUsd(cells) > maxSpend) {
  say(
    `${planText({ cells, maxSpend })}\n${opts['dry-run'] ? '(dry run: nothing started)' : 'refused: the estimate is over --max-spend'}`,
  )
  process.exit(opts['dry-run'] ? 0 : 2)
}

// ---- real runs ----
const refusal = platformRefusal(process.platform)
if (refusal !== undefined) {
  console.error(refusal)
  process.exit(1)
}
const head = path.resolve(opts.head ?? path.join(HERE, '..'))
const main = path.join(head, 'dist', 'host', 'main.js')
if (cells.some(c => ARMS[c.arm].toolscript) && !fs.existsSync(main)) {
  say(`missing ${main}: run \`npm run build\` in --head first`)
  process.exit(2)
}
let term
try {
  const req = createRequire(
    path.join(path.resolve(opts['pty-dir'] ?? path.join(os.tmpdir(), 'ptytry')), 'package.json'),
  )
  term = { pty: req('node-pty'), Terminal: req('@xterm/headless').Terminal }
} catch {
  say(
    'node-pty and @xterm/headless are not in --pty-dir: `npm i node-pty@1 @xterm/headless@6` in a folder outside the repo, then pass --pty-dir',
  )
  process.exit(2)
}
const claude =
  opts.claude ??
  (process.env.PATH ?? '')
    .split(path.delimiter)
    .map(d => path.join(d, process.platform === 'win32' ? 'claude.exe' : 'claude'))
    .find(f => fs.existsSync(f))
if (claude === undefined) {
  say('no claude executable on PATH: pass --claude <path to claude.exe>')
  process.exit(2)
}
fs.mkdirSync(out, { recursive: true })

const ps = script =>
  execFileSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
/** Every process: `{ pid, ppid, name, cmd }`. Windows only; nothing is printed or stored beyond what the filters below keep. */
const processes = () => {
  if (process.platform !== 'win32') return []
  const text = ps(
    'Get-CimInstance Win32_Process | ForEach-Object { "{0}`t{1}`t{2}`t{3}" -f $_.ProcessId,$_.ParentProcessId,$_.Name,$_.CommandLine }',
  )
  return text
    .split('\n')
    .map(l => l.replace(/\r$/, '').split('\t'))
    .filter(p => p.length >= 3)
    .map(([pid, ppid, name, ...cmd]) => ({ pid: Number(pid), ppid: Number(ppid), name, cmd: cmd.join('\t') }))
}
const privateBytes = pids => {
  if (pids.length === 0 || process.platform !== 'win32') return 0
  const text = ps(
    `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $_.PrivateMemorySize64 }`,
  )
  return text
    .split('\n')
    .map(Number)
    .filter(Number.isFinite)
    .reduce((a, b) => a + b, 0)
}
const IGNORED = /^(conhost|OpenConsole|claude)\.exe$/i
/** The server side of a run: descendants of Claude Code, and any process whose command line holds the run folder. */
const serverSide = (all, claudePid, runDir) => {
  const kids = new Set()
  const add = pid => {
    for (const p of all) if (p.ppid === pid && !kids.has(p.pid)) (kids.add(p.pid), add(p.pid))
  }
  if (claudePid !== undefined) add(claudePid)
  return all.filter(p => p.pid !== claudePid && !IGNORED.test(p.name) && (kids.has(p.pid) || p.cmd.includes(runDir)))
}

const startSession = ({ args, env, cwd }) => {
  const screenTerm = new term.Terminal({ cols: 160, rows: 50, allowProposedApi: true })
  const child = term.pty.spawn(claude, args, {
    name: 'xterm-256color',
    cols: 160,
    rows: 50,
    cwd,
    env,
    ...(process.platform === 'win32' && { useConpty: true }),
  })
  const s = { child, exited: false }
  child.onData(d => screenTerm.write(d))
  screenTerm.onData(d => child.write(d))
  child.onExit(() => (s.exited = true))
  s.screen = () => {
    const b = screenTerm.buffer.active
    const lines = []
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true))
    return lines.join('\n').replace(/\n{3,}/g, '\n\n')
  }
  s.type = async text => {
    child.write(text)
    await sleep(1200)
    child.write('\r')
  }
  s.ready = async ms => {
    const end = Date.now() + ms
    let moves = 0
    while (Date.now() < end) {
      if (s.exited) throw new Error('claude exited while waiting for the input box')
      const sc = s.screen()
      const step = trustStep(sc)
      if (step === 'down') {
        if (++moves > 12) throw new Error('could not put the cursor on "Yes, I trust this folder"')
        child.write('\x1b[B')
        // One key, then wait until the screen shows its effect (up to 4 s): a screen read before the redraw would send a second key
        // that moves the cursor back to "No, exit".
        for (let i = 0; i < 20 && trustStep(s.screen()) === 'down'; i++) await sleep(200)
        continue
      }
      if (step === 'enter') {
        // The cursor must stay on "Yes" in a second read, so an Enter never lands on a stale or moving screen.
        await sleep(600)
        if (trustStep(s.screen()) !== 'enter') continue
        child.write('\r')
        moves = 0
        await sleep(1500)
      } else if (step === 'unreadable') throw new Error('the trust prompt shows no cursor line')
      else if (/for shortcuts|shift\+tab to cycle|\? for/.test(sc) && sc.includes('❯')) return
      await sleep(300)
    }
    throw new Error('timeout waiting for the input box')
  }
  s.stop = async () => {
    if (!s.exited) {
      child.write('\x03')
      await sleep(300)
      child.write('\x03')
      for (let i = 0; i < 20 && !s.exited; i++) await sleep(250)
    }
    try {
      if (!s.exited) child.kill()
      await sleep(500)
      child.destroy?.()
    } catch {
      // node-pty on Windows throws when the console is already gone.
    }
  }
  return s
}

const jobEvents = file => (fs.existsSync(file) ? parseLog(fs.readFileSync(file, 'utf8')) : [])
const at = l => Date.parse(l.t)

const runCell = async cell => {
  const run = fs.mkdtempSync(path.join(out, `${cell.key}-`))
  const dirs = {
    home: path.join(run, 'home'),
    cwd: path.join(run, 'cwd'),
    config: path.join(run, 'claude-config'),
    keeper: path.join(run, 'keeper'),
    temp: path.join(run, 'tmp'),
  }
  const tempConfig = opts['claude-config'] === undefined
  const claudeConfig = path.resolve(opts['claude-config'] ?? dirs.config)
  for (const d of [
    path.join(dirs.home, 'AppData', 'Roaming'),
    dirs.cwd,
    dirs.keeper,
    dirs.temp,
    ...(tempConfig ? [dirs.config] : []),
  ])
    fs.mkdirSync(d, { recursive: true })
  const teeLog = path.join(run, 'server.log')
  const jobLog = path.join(run, 'job.log')
  const arm = ARMS[cell.arm]
  const childEnvOfServer = {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    APPDATA: path.join(dirs.home, 'AppData', 'Roaming'),
    // The exchange folder of toolscript's runner is made under os.tmpdir(): keep it in the run folder, where `serverSide` finds it.
    TEMP: dirs.temp,
    TMP: dirs.temp,
    BENCH_JOB_LOG: jobLog,
  }
  let server
  if (arm.toolscript) {
    const cfg = path.join(run, 'toolscript.json')
    fs.writeFileSync(
      cfg,
      JSON.stringify(
        toolscriptConfig({
          seconds: cell.seconds,
          node: process.execPath,
          longServer: path.join(HERE, 'long-server.mjs'),
          runDir: run,
          jobLog,
        }),
      ),
    )
    server = {
      command: process.execPath,
      args: [path.join(HERE, 'tee.mjs'), teeLog, process.execPath, main, '--config', cfg],
      env: { ...childEnvOfServer, TOOLSCRIPT_SHARE: '0' },
    }
  } else {
    server = {
      command: process.execPath,
      args: [path.join(HERE, 'tee.mjs'), teeLog, process.execPath, path.join(HERE, 'task-server.mjs')],
      env: { ...childEnvOfServer, ...(arm.keeper ? { BENCH_KEEPER: dirs.keeper } : {}) },
    }
  }
  const mcpConfig = path.join(run, 'mcp.json')
  fs.writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: arm.toolscript
        ? { toolscript: { type: 'stdio', ...server } }
        : { long: { type: 'stdio', ...server } },
    }),
  )
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|TOOLSCRIPT_|MCP_)/.test(k)),
  )
  Object.assign(
    env,
    { CLAUDE_CONFIG_DIR: claudeConfig, MCP_PROTOCOL_NEGOTIATION: 'auto' },
    armEnv(cell.arm, cell.seconds),
  )
  if (apiKey !== undefined) env.ANTHROPIC_API_KEY = apiKey
  const tools = arm.toolscript ? 'mcp__toolscript__run_code mcp__toolscript__search_tools' : 'mcp__long__long_job'
  const args = [
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfig,
    '--model',
    'haiku',
    '--allowedTools',
    ...tools.split(' '),
  ]

  const trace = text => fs.appendFileSync(path.join(run, 'trace.txt'), `${new Date().toISOString()} ${text}\n`)
  const events = () => {
    const root = path.join(claudeConfig, 'projects')
    if (!fs.existsSync(root)) return []
    const slugs = new Set([
      cwd().replace(/[^a-zA-Z0-9]/g, '-'),
      fs.realpathSync.native(cwd()).replace(/[^a-zA-Z0-9]/g, '-'),
    ])
    const text = fs
      .readdirSync(root)
      .filter(n => slugs.has(n))
      .flatMap(n =>
        fs
          .readdirSync(path.join(root, n))
          .filter(f => f.endsWith('.jsonl'))
          .map(f => fs.readFileSync(path.join(root, n, f), 'utf8')),
      )
      .join('\n')
    return parseTranscript(text)
  }
  const cwd = () => dirs.cwd
  const save = (s, name) => fs.writeFileSync(path.join(run, name), redact(s.screen(), secrets))
  const f = { numbers: Array.from({ length: cell.jobs }, (_, i) => numberOf(idOf(cell, i + 1))) }
  const samples = []
  let session
  let sampler = 0
  const sample = () => {
    if (Date.now() - sampler < 30_000 || session === undefined) return
    sampler = Date.now()
    try {
      const mine = serverSide(processes(), session.child.pid, run)
      samples.push({ n: mine.length, bytes: privateBytes(mine.map(p => p.pid)) })
    } catch {
      // a sample that failed is skipped
    }
  }
  const median = xs => (xs.length === 0 ? null : [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)])
  try {
    session = startSession({ args, env, cwd: dirs.cwd })
    await session.ready(75_000)
    await sleep(6000)
    await session.type(firstPrompt(cell))
    trace('first prompt sent')
    const startBy = Date.now() + 120_000
    while (!jobEvents(jobLog).some(l => l.event === 'start')) {
      if (Date.now() > startBy) throw new Error('the job did not start within 120 s of the prompt')
      await sleep(300)
    }
    f.callAt = at(jobEvents(jobLog).find(l => l.event === 'start'))
    const since = () => (Date.now() - f.callAt) / 1000
    // The exit cell ends Claude Code on purpose, and waits for the resume with it ended: only then is an end not a failure.
    let exitOnPurpose = false
    const waitTo = async (s, label) => {
      while (since() < s) {
        if (session.exited && !exitOnPurpose)
          throw new Error(`claude exited at ${since().toFixed(0)} s, before ${label}`)
        sample()
        await sleep(500)
      }
    }
    await waitTo(SECOND_PROMPT_AT_S, 'the second prompt')
    const secondSent = Date.now()
    await session.type(prompts.second)
    trace('second prompt sent')
    save(session, 'screen-20s.txt')
    const ev = cell.event === undefined ? undefined : EVENTS[cell.event]
    let recallSent
    let cancelAt
    if (cell.event === 'cancel') {
      await waitTo(ev.at, 'the cancel')
      if (cell.arm.startsWith('task')) {
        session.child.write('/tasks')
        await sleep(800)
        session.child.write('\r')
        await sleep(2500)
        save(session, 'cancel-tasks-screen.txt')
        cancelAt = Date.now()
        session.child.write('x')
        await sleep(1500)
        save(session, 'cancel-after-x-screen.txt')
        session.child.write('\x1b')
      } else {
        cancelAt = Date.now()
        session.child.write('\x1b')
      }
      trace('cancel sent')
      await sleep(40_000)
      f.cancelLoggedAfterS = (() => {
        const c = jobEvents(jobLog).find(l => l.event === 'cancel')
        return c === undefined ? null : (at(c) - cancelAt) / 1000
      })()
      const open10 = jobEvents(jobLog).filter(l => at(l) <= cancelAt + 10_000)
      f.jobsLeft10s =
        open10.filter(l => l.event === 'start').length -
        open10.filter(l => l.event === 'end' || l.event === 'cancel').length
    } else if (cell.event === 'clear') {
      await waitTo(ev.at, '/clear')
      await session.type('/clear')
      trace('/clear sent')
      await waitJobEnd(cell, jobLog, since, session, sample)
      await sleep(10_000)
      recallSent = Date.now()
      await session.type(prompts.recall)
    } else if (cell.event === 'exit') {
      await waitTo(ev.at, 'the exit')
      save(session, 'screen-before-exit.txt')
      const mid = serverSide(processes(), session.child.pid, run)
      f.keeperLeft = null
      trace(`exit now; server side ${mid.length}`)
      exitOnPurpose = true
      await session.stop()
      await waitTo(RESUME_AT_S, 'the resume')
      exitOnPurpose = false
      session = startSession({ args: [...args, '--continue'], env, cwd: dirs.cwd })
      await session.ready(75_000)
      await sleep(4000)
      recallSent = Date.now()
      await session.type(prompts.recall)
      trace('resumed and asked')
    } else {
      await waitJobEnd(cell, jobLog, since, session, sample)
    }
    // The final answer: every number of the job in the assistant text of the run (any answer counts: the second prompt may be taken into
    // the turn of the first, and then the model never states the number). When the turn has ended after the job and the number is still
    // not stated, or 60 s after the job end, one follow-up prompt asks for it (row.followUp). No answer in time is an incomplete run.
    const jobsNow = () => jobEvents(jobLog)
    let deadline = Date.now() + 150_000
    let followSent
    for (;;) {
      const evs = events()
      const fin = answeredAt(evs, f.numbers, recallSent ?? f.callAt)
      if (fin !== undefined) {
        f.finalAt = fin.at
        f.finalText = fin.text
        break
      }
      const lim = limitHit(evs)
      if (lim !== undefined && cell.arm === 'sync') {
        f.failedAtS = (lim.at - f.callAt) / 1000
        break
      }
      if (cell.event === 'cancel') break
      const ends = jobsNow().filter(l => l.event === 'end')
      const jobEnd = ends.length === 0 ? undefined : Math.max(...ends.map(at))
      if (
        recallSent === undefined &&
        followSent === undefined &&
        jobEnd !== undefined &&
        (turnEndAfter(evs, jobEnd) !== undefined || Date.now() > jobEnd + 60_000)
      ) {
        followSent = Date.now()
        f.followUp = true
        await session.type(prompts.followup)
        trace('follow-up sent')
        deadline = Date.now() + 150_000
      }
      if (Date.now() > deadline) {
        // After a /clear or a resume the model answered the recall without the number (it says UNKNOWN): the arm lost the result, a
        // real outcome (correct false), not a run the driver could not complete.
        if (recallSent !== undefined && !session.exited && turnEndAfter(events(), recallSent) !== undefined) {
          f.lostResult = true
          break
        }
        f.error = `no answer with the number of the job within 150 s${followSent === undefined ? '' : ' of the follow-up'}`
        break
      }
      sample()
      await sleep(1000)
    }
    const ends = jobsNow().filter(l => l.event === 'end')
    f.jobEndAt = ends.length === 0 ? undefined : Math.max(...ends.map(at))
    const second = firstAnswer(events(), t => t.includes(PING), secondSent)
    f.secondAnswerAt = second?.at
    if (second === undefined && f.error === undefined && (cell.event === undefined || cell.event === 'two'))
      f.error = 'the second prompt was never answered'
    save(session, 'screen-final.txt')
  } catch (e) {
    f.error = String(e instanceof Error ? e.message : e)
    if (session !== undefined) save(session, 'error-screen.txt')
  } finally {
    if (session !== undefined) await session.stop()
  }
  // After the session: the counts of the log, the transcript and the processes.
  const evs = events()
  const jobs = jobEvents(jobLog)
  const ins = fs.existsSync(teeLog)
    ? parseLog(fs.readFileSync(teeLog, 'utf8')).filter(l => l.dir === 'in' && typeof l.method === 'string')
    : []
  f.starts = jobs.filter(l => l.event === 'start').length
  f.tasksGet = ins.filter(l => l.method === 'tasks/get').length
  f.turns = turnsIn(evs)
  f.backgrounded = backgroundedIn(evs)
  const window = usageIn(evs, f.callAt ?? 0, f.finalAt ?? Infinity)
  f.apiCalls = usageIn(evs).calls
  f.poll = {
    calls: window.calls,
    input: window.input,
    cacheRead: window.cacheRead,
    cacheWrite: window.cacheWrite,
    output: window.output,
    usd: Number(window.usd.toFixed(4)),
  }
  f.totalUsd = Number(usageIn(evs).usd.toFixed(4))
  f.procsDuring = median(samples.map(s => s.n))
  f.privateBytesDuring = median(samples.map(s => s.bytes))
  await sleep(30_000)
  const left = serverSide(processes(), undefined, run)
  f.keeperLeft = left.filter(p => /task-keeper\.mjs/.test(p.cmd)).length
  f.procsLeft30s = left.filter(p => !/task-keeper\.mjs/.test(p.cmd)).length
  for (const p of left)
    try {
      process.kill(p.pid)
    } catch {
      // It ended on its own.
    }
  fs.writeFileSync(path.join(run, 'facts.json'), redact(JSON.stringify(f, null, 2), secrets))
  for (const removed of forgetRuns([dirs.cwd, fs.realpathSync.native(dirs.cwd)])) trace(`removed ${removed}`)
  if (tempConfig) fs.rmSync(dirs.config, { recursive: true, force: true, maxRetries: 3 })
  return { row: rowOf(cell, f), run }
}

/** Waits for the end of the job in the log (the last job of two), or the end of the run. */
async function waitJobEnd(cell, jobLog, since, session, sample) {
  const limit = cell.seconds + 200
  for (;;) {
    const j = jobEvents(jobLog)
    const done = j.filter(l => l.event === 'end' || l.event === 'cancel').length
    if (done >= cell.jobs) return
    if (since() > limit) return
    if (session.exited) throw new Error('claude exited before the job ended')
    sample()
    await sleep(1000)
  }
}

// The cap counts every paid line, replaced ones too; readRows (one row per key) is for the verdict only.
let spent = fs.existsSync(rowsFile) ? spentUsd(fs.readFileSync(rowsFile, 'utf8')) : 0
say(`${planText({ cells, maxSpend })}\nspent so far in ${rowsFile}: $${spent.toFixed(3)}`)
for (const cell of cells) {
  if (spent + runEstimateUsd(cell) > maxSpend) {
    say(`stop before ${cell.key}: spent $${spent.toFixed(3)} plus its estimate is over the cap $${maxSpend.toFixed(2)}`)
    break
  }
  say(`\n== ${cell.key} (${new Date().toISOString()})`)
  const { row, run } = await runCell(cell)
  spent += row.totalUsd ?? 0
  fs.appendFileSync(rowsFile, `${JSON.stringify(row)}\n`)
  say(`${JSON.stringify(row)}\nrun folder: ${run}`)
}
printVerdict(readRows())
