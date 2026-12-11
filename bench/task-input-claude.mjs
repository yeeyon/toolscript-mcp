// The driver of the Claude Code measurement of the task pause (issue #329; bar task-input-claude of the dev skill): interactive Claude Code
// in a pseudo terminal (node-pty from --pty-dir), Haiku, a temp HOME, config and cwd for each run, the raw tee (bench/task-input-claude-tee.mjs)
// in front of toolscript, the event log of the fixture as the clock of the effect. It spends money (except --start and --dry-run).
//
//   node bench/task-input-claude.mjs --dry-run
//   node bench/task-input-claude.mjs --start A,B,C,events [options]      free: one start of each, no model call
//   node bench/task-input-claude.mjs --step0 [--only A-ordinary,...] --max-spend 0.40 [options]
//   node bench/task-input-claude.mjs --bg bgfail,bgfail,bgpass --max-spend 0.30 [options]
//   node bench/task-input-claude.mjs --reps [N] --max-spend 6 [options]  the scored runs (after step 0 is reviewed)
//   node bench/task-input-claude.mjs --report [--rows FILE]
// options: --base DIR (v1.1.2 build) --head DIR (#331 build) --background-head DIR (#342 build) --pty-dir DIR --claude PATH
//          --claude-config DIR --out DIR --rows FILE
//
// Never reads the toolscript config of the person, ~/.claude.json or a file of --claude-config except the transcript folder of its own
// run (copied into the run folder, then removed). Writes only into --out. Windows only. Not in npm test or CI.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseLog, protocolRows, redact, summarize } from './probe-log.mjs'
import { trustStep } from './tasks-arms.mjs'
import {
  ANSWER,
  BG_CAP_USD,
  BG_SCENARIOS,
  FORM_WAIT_MS,
  GATE_MS,
  HUMAN_MS,
  RUN_TIMEOUT_MS,
  STEP0_CAP_USD,
  TOTAL_CAP_USD,
  apiCallsOf,
  armEnv,
  bgFindings,
  capCheck,
  costStateOf,
  keepTranscriptLines,
  modelOf,
  latestRows,
  repPlan,
  runKey,
  userItemsOf,
  claudeArgs,
  commentText,
  eventsInTee,
  finalOf,
  fixtureEvents,
  formStep,
  isCold,
  parseJsonl,
  parseTranscript,
  planText,
  prompts,
  rowOf,
  runEstimateUsd,
  schedule,
  spentOf,
  tablesText,
  teeStats,
  toolscriptConfig,
  turnEndAfter,
  turnsIn,
  versionOn,
} from './task-input-claude-arms.mjs'

process.on('uncaughtException', error => {
  if (!/AttachConsole failed/.test(String(error?.message ?? error))) throw error
})
const HERE = path.dirname(fileURLToPath(import.meta.url))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const USAGE =
  'usage: node bench/task-input-claude.mjs (--dry-run | --start A,B,C,events | --step0 | --bg KEYS | --reps [N] | --report) [--only KEYS] [--base DIR] [--head DIR] [--background-head DIR] [--pty-dir DIR] [--claude PATH] [--claude-config DIR] [--out DIR] [--rows FILE] [--max-spend USD]'
let opts
try {
  ;({ values: opts } = parseArgs({
    options: {
      'dry-run': { type: 'boolean' },
      start: { type: 'string' },
      step0: { type: 'boolean' },
      bg: { type: 'string' },
      reps: { type: 'string' },
      report: { type: 'boolean' },
      rederive: { type: 'boolean' },
      built: { type: 'string' },
      only: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      'background-head': { type: 'string' },
      'pty-dir': { type: 'string' },
      claude: { type: 'string' },
      'claude-config': { type: 'string' },
      out: { type: 'string' },
      rows: { type: 'string' },
      'max-spend': { type: 'string' },
      'no-warmup': { type: 'boolean' },
    },
  }))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}
const say = text => console.log(redact(text))
const out = path.resolve(opts.out ?? 'C:/ts-bench/task-input-claude-2026-12-11')
const rowsFile = path.resolve(opts.rows ?? path.join(out, 'rows.jsonl'))
const readRows = () => (fs.existsSync(rowsFile) ? parseJsonl(fs.readFileSync(rowsFile, 'utf8')) : [])
const latest = latestRows

if (opts['dry-run']) {
  say(planText({ maxSpend: Number(opts['max-spend'] ?? TOTAL_CAP_USD) }))
  say('(dry run: nothing started)')
  process.exit(0)
}
if (opts.report) {
  say(commentText({ rows: latest(readRows()), raw: readRows() }))
  process.exit(0)
}

if (opts.rederive) {
  // Free: the C findings again from the saved tee log and transcript of each C run, written as a new line of the same key (usd 0: the money is
  // already counted on its first line).
  for (const r of latest(readRows()).filter(x => x.arm === 'C' && x.bg !== undefined)) {
    const log = path.join(r.run, 'server.log')
    const tee = teeStats(parseLog(fs.readFileSync(log, 'utf8')))
    const events = parseTranscript(fs.readFileSync(path.join(r.run, 'transcript.jsonl'), 'utf8'))
    const items = userItemsOf(fs.readFileSync(path.join(r.run, 'transcript.jsonl'), 'utf8'))
    const bg = bgFindings({
      tee,
      events,
      items,
      gateAt: r.gateAt,
      exitCode: BG_SCENARIOS[r.scenario],
      finalText: r.finalText,
    })
    bg.apiCallsInWait = r.bg.apiCallsInWait
    // already rederived with the same findings: write nothing
    if (r.rederived === true && JSON.stringify(bg) === JSON.stringify(r.bg)) continue
    fs.appendFileSync(rowsFile, JSON.stringify({ ...r, bg, usd: 0, runId: undefined, rederived: true }) + '\n')
    say(JSON.stringify({ key: r.key, bg }))
  }
  process.exit(0)
}

// ---- builds ----
const root = path.join(HERE, '..')
const dirs = {
  A: path.resolve(opts.base ?? path.join(root, '..', 'v1.1.2')),
  B: path.resolve(opts.head ?? root),
  C: path.resolve(opts['background-head'] ?? path.join(root, '..', 'pr-342')),
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
// The commit that each build was made from. The tree must hold no change in src/ or runtime/ since it (the driver's own commits are fine).
const BUILT = { A: '1381adb', B: 'ced6806', C: 'a08ce52' }
const builtFrom = arm =>
  new Map(
    (opts.built ?? '')
      .split(',')
      .filter(Boolean)
      .map(x => x.split('=')),
  ).get(arm) ?? BUILT[arm]
const buildOf = arm => {
  const main = path.join(dirs[arm], 'dist', 'host', 'main.js')
  if (!fs.existsSync(main)) throw new Error('missing ' + main + ': build ' + arm + ' first')
  const built = git(dirs[arm], 'rev-parse', '--short=7', builtFrom(arm))
  const changed = git(dirs[arm], 'diff', '--name-only', built + '..HEAD', '--', 'src', 'runtime')
  if (changed !== '')
    throw new Error(
      'arm ' + arm + ': src or runtime changed since the build commit ' + built + ': ' + changed.split('\n').join(', '),
    )
  return {
    dir: dirs[arm],
    sha: built,
    builtFrom: built,
    head: git(dirs[arm], 'rev-parse', '--short=7', 'HEAD'),
    mainSha: crypto.createHash('sha256').update(fs.readFileSync(main)).digest('hex'),
    main,
  }
}
const publicBuild = b => ({ sha: b.sha, builtFrom: b.builtFrom, head: b.head, mainSha: b.mainSha })
const fixtureOf = arm =>
  arm === 'C'
    ? path.join(dirs.C, 'bench', 'background-command-server.mjs')
    : path.join(dirs.B, 'bench', 'task-input-server.mjs')

// ---- pty ----
let term
try {
  const req = createRequire(
    path.join(path.resolve(opts['pty-dir'] ?? path.join(os.tmpdir(), 'ptytry')), 'package.json'),
  )
  term = { pty: req('node-pty'), Terminal: req('@xterm/headless').Terminal }
} catch {
  say(
    'node-pty and @xterm/headless are not in --pty-dir: npm i node-pty@1 @xterm/headless@6 in a folder outside the repo, then pass --pty-dir',
  )
  process.exit(2)
}
if (process.platform !== 'win32') {
  console.error('the driver measures processes on Windows only')
  process.exit(1)
}
const claude =
  opts.claude ??
  (process.env.PATH ?? '')
    .split(path.delimiter)
    .map(d => path.join(d, 'claude.exe'))
    .find(f => fs.existsSync(f))
if (claude === undefined || !/claude\.exe$/i.test(claude)) {
  say('no claude.exe on PATH: pass --claude <path to claude.exe> (never claude.ps1)')
  process.exit(2)
}
if (opts['claude-config'] === undefined) {
  say('--claude-config <folder of the bench login> is required')
  process.exit(2)
}
const claudeConfig = path.resolve(opts['claude-config'])
fs.mkdirSync(out, { recursive: true })
// One driver per folder: an exclusive lock file with the pid; a lock of a process that is gone is taken over.
const lockFile = path.join(out, '.driver.lock')
// The pid goes into a temp file first and is hard-linked into place (exclusive, never half written). A stale lock is taken by rename.
const lockTmp = lockFile + '.' + process.pid
fs.writeFileSync(lockTmp, String(process.pid))
for (;;) {
  try {
    fs.linkSync(lockTmp, lockFile)
    break
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const pid = Number(fs.readFileSync(lockFile, 'utf8'))
    let alive = false
    try {
      process.kill(pid, 0)
      alive = true
    } catch {
      // gone
    }
    if (alive) {
      fs.rmSync(lockTmp, { force: true })
      say('another driver (pid ' + pid + ') holds ' + lockFile)
      process.exit(2)
    }
    try {
      fs.renameSync(lockFile, lockFile + '.stale-' + process.pid)
      fs.rmSync(lockFile + '.stale-' + process.pid, { force: true })
    } catch {
      // another driver took it first
    }
  }
}
fs.rmSync(lockTmp, { force: true })
process.on('exit', () => fs.rmSync(lockFile, { force: true }))
process.on('SIGINT', () => process.exit(130))

const ps = script =>
  execFileSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
const processes = () =>
  ps(
    'Get-CimInstance Win32_Process | ForEach-Object { "{0}\`t{1}\`t{2}\`t{3}" -f $_.ProcessId,$_.ParentProcessId,$_.Name,$_.CommandLine }',
  )
    .split('\n')
    .map(l => l.replace(/\r$/, '').split('\t'))
    .filter(p => p.length >= 3)
    .map(([pid, ppid, name, ...cmd]) => ({ pid: Number(pid), ppid: Number(ppid), name, cmd: cmd.join('\t') }))
/** Processes whose command line holds the run folder (claude.exe, the tee, toolscript, the fixture, its children), never a console host. */
const leftOf = run => processes().filter(p => p.cmd.includes(run) && !/^(conhost|OpenConsole)\.exe$/i.test(p.name))

const startSession = ({ args, env, cwd }) => {
  const screenTerm = new term.Terminal({ cols: 160, rows: 50, allowProposedApi: true })
  const child = term.pty.spawn(claude, args, { name: 'xterm-256color', cols: 160, rows: 50, cwd, env, useConpty: true })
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
        for (let i = 0; i < 20 && trustStep(s.screen()) === 'down'; i++) await sleep(200)
        continue
      }
      if (step === 'enter') {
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

const CODE = { ordinary: 'o', form: 'f', bgfail: 'x', bgpass: 'p', start: 's', events: 'e' }
/** Makes the folders of a run: a name of one width, home, cwd and temp inside it. */
const makeRun = (arm, kind) => {
  const run = fs.mkdtempSync(path.join(out, `${arm}${CODE[kind]}-`))
  const d = {
    run,
    home: path.join(run, 'home'),
    cwd: path.join(run, 'cwd'),
    temp: path.join(run, 'tmp'),
    bg: path.join(run, 'bgdir'),
  }
  for (const x of [path.join(d.home, 'AppData', 'Roaming'), d.cwd, d.temp, d.bg]) fs.mkdirSync(x, { recursive: true })
  return d
}
const serverEnv = d => ({
  HOME: d.home,
  USERPROFILE: d.home,
  APPDATA: path.join(d.home, 'AppData', 'Roaming'),
  TEMP: d.temp,
  TMP: d.temp,
})
/** The MCP config of a run: toolscript behind the tee (arm A, B, C), or the fixture itself behind the tee (events). */
const mcpFor = ({ arm, d, build, direct }) => {
  const teeLog = path.join(d.run, 'server.log')
  const tee = path.join(HERE, 'task-input-claude-tee.mjs')
  const eventLog = path.join(d.run, 'fixture.jsonl')
  let server
  if (direct) {
    server = {
      command: process.execPath,
      args: [tee, teeLog, process.execPath, fixtureOf('C'), d.bg],
      env: serverEnv(d),
    }
  } else {
    const cfg = path.join(d.run, 'toolscript.json')
    fs.writeFileSync(
      cfg,
      JSON.stringify(
        toolscriptConfig({
          arm,
          node: process.execPath,
          fixture: fixtureOf(arm),
          argument: arm === 'C' ? d.bg : eventLog,
        }),
      ),
    )
    server = {
      command: process.execPath,
      args: [tee, teeLog, process.execPath, build.main, '--config', cfg],
      env: { ...serverEnv(d), ...armEnv(arm) },
    }
  }
  const mcpConfig = path.join(d.run, 'mcp.json')
  fs.writeFileSync(
    mcpConfig,
    JSON.stringify({ mcpServers: { [direct ? 'bg' : 'toolscript']: { type: 'stdio', ...server } } }),
  )
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|TOOLSCRIPT_|MCP_)/.test(k)),
  )
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: claudeConfig,
    MCP_PROTOCOL_NEGOTIATION: 'auto',
    TEMP: d.temp,
    TMP: d.temp,
  })
  return {
    teeLog,
    eventLog,
    mcpConfig,
    env,
    args: direct ? ['--strict-mcp-config', '--mcp-config', mcpConfig] : claudeArgs({ mcpConfig }),
  }
}
const projectSlugs = cwd =>
  new Set([cwd.replace(/[^a-zA-Z0-9]/g, '-'), fs.realpathSync.native(cwd).replace(/[^a-zA-Z0-9]/g, '-')])
const transcriptText = cwd => {
  const root = path.join(claudeConfig, 'projects')
  if (!fs.existsSync(root)) return ''
  const slugs = projectSlugs(cwd)
  return fs
    .readdirSync(root)
    .filter(n => slugs.has(n))
    .flatMap(n =>
      fs
        .readdirSync(path.join(root, n))
        .filter(f => f.endsWith('.jsonl'))
        .map(f => fs.readFileSync(path.join(root, n, f), 'utf8')),
    )
    .join('\n')
}
/** Removes the project folder of this run's cwd under the login's projects folder (only the exact slug, a direct child). */
const forget = cwd => {
  const root = path.join(claudeConfig, 'projects')
  for (const slug of projectSlugs(cwd)) {
    const dir = path.join(root, slug)
    if (path.dirname(dir) === root && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  }
}
const readTee = file => (fs.existsSync(file) ? parseLog(fs.readFileSync(file, 'utf8')) : [])
const readFixture = file => (fs.existsSync(file) ? fixtureEvents(fs.readFileSync(file, 'utf8')) : [])

// ---- the free starts ----
const startOne = async which => {
  const direct = which === 'events'
  const arm = direct ? 'C' : which
  const d = makeRun(arm, direct ? 'events' : 'start')
  const build = direct ? undefined : buildOf(arm)
  const m = mcpFor({ arm, d, build, direct })
  const session = startSession({ args: m.args, env: m.env, cwd: d.cwd })
  const f = { which, run: d.run }
  try {
    await session.ready(75_000)
    await sleep(direct ? 30_000 : 15_000)
    f.version = versionOn(session.screen())
    fs.writeFileSync(path.join(d.run, 'screen-start.txt'), redact(session.screen()))
    if (!direct) {
      session.child.write('/mcp')
      await sleep(1200)
      session.child.write('\r')
      await sleep(4000)
      fs.writeFileSync(path.join(d.run, 'screen-mcp.txt'), redact(session.screen()))
      f.protocolRows = protocolRows(session.screen())
      session.child.write('\x1b')
      await sleep(500)
    }
  } catch (e) {
    f.error = String(e instanceof Error ? e.message : e)
    fs.writeFileSync(path.join(d.run, 'error-screen.txt'), redact(session.screen()))
  } finally {
    await session.stop()
  }
  const lines = readTee(m.teeLog)
  f.summary = summarize(lines)
  f.stats = teeStats(lines)
  f.events = eventsInTee(lines)
  await sleep(1500)
  const left = leftOf(d.run)
  f.procsLeft = left.length
  for (const p of left)
    try {
      process.kill(p.pid)
    } catch {
      // it ended on its own
    }
  forget(d.cwd)
  fs.writeFileSync(path.join(d.run, 'facts.json'), redact(JSON.stringify(f, null, 2)))
  return f
}
if (opts.start !== undefined) {
  for (const which of opts.start.split(',')) {
    const f = await startOne(which)
    say(
      JSON.stringify({
        which,
        run: f.run,
        version: f.version,
        error: f.error,
        firstMethod: f.stats.firstMethod,
        era: f.summary.era,
        extensions: f.stats.extensions,
        elicitation: f.stats.elicitation,
        toolsListBytes: f.stats.toolsListBytes,
        methodsIn: f.stats.methodsIn,
        events: f.events,
        protocolRows: f.protocolRows,
        procsLeft: f.procsLeft,
      }),
    )
  }
  process.exit(0)
}

// ---- one paid run ----
const keyOf = ({ arm, scenario, rep = 1, warmup = false }) => runKey({ arm, scenario, rep }) + (warmup ? '-warm' : '')
const runOne = async ({
  arm,
  scenario,
  rep = 1,
  order = 1,
  stage,
  warmup = false,
  cold = false,
  runId,
  rerun = false,
}) => {
  const key = keyOf({ arm, scenario, rep, warmup })
  const d = makeRun(arm, scenario)
  const build = buildOf(arm)
  const m = mcpFor({ arm, d, build })
  const bg = scenario in BG_SCENARIOS
  const f = { key, stage, arm, scenario, rep, order, warmup, cold, builds: { [arm]: publicBuild(build) } }
  const prompt = bg ? prompts.bg(BG_SCENARIOS[scenario]) : prompts[scenario]
  let session
  let frameN = 0
  const frames = new Set()
  const frame = (label, force) => {
    if (session === undefined || frameN > 80) return
    const sc = redact(session.screen())
    if (!force && frames.has(sc)) return
    frames.add(sc)
    fs.writeFileSync(path.join(d.run, 'frame-' + String(++frameN).padStart(2, '0') + '-' + label + '.txt'), sc)
  }
  const events = () => parseTranscript(transcriptText(d.cwd))
  const trace = text => fs.appendFileSync(path.join(d.run, 'trace.txt'), new Date().toISOString() + ' ' + text + '\n')
  /** The keys that answer the form of Claude Code, one at a time with the screen read between: the time of the Enter, or undefined. */
  const answerForm = async () => {
    const key = (k, name) => {
      session.child.write(k)
      f.answerKeys = (f.answerKeys ?? []).concat(name)
    }
    let spaces = 0
    for (let i = 0; i < 20; i++) {
      const step = formStep(session.screen())
      frame('form-' + step.step, true)
      if (step.step === 'wait') return undefined
      if (step.step === 'expand') key('\x1b[C', 'right')
      else if (step.step === 'down' || step.step === 'down-accept') key('\x1b[B', 'down')
      else if (step.step === 'up') key('\x1b[A', 'up')
      else if (step.step === 'left') key('\x1b[D', 'left')
      else if (step.step === 'space') {
        // a second space would unselect: the list must show the selection after the first
        if (++spaces > 1) break
        key(' ', 'space')
      } else if (step.step === 'enter-accept') {
        const at = Date.now()
        key('\r', 'enter-accept')
        await sleep(2500)
        frame('after-accept', true)
        return at
      } else if (step.step === 'type') {
        await session.type(ANSWER)
        f.answerKeys = (f.answerKeys ?? []).concat('type')
        return Date.now()
      } else break
      await sleep(900)
    }
    f.formStuck = true
    return undefined
  }
  try {
    session = startSession({ args: m.args, env: m.env, cwd: d.cwd })
    await session.ready(75_000)
    await sleep(6000)
    f.claudeVersion = versionOn(session.screen())
    await session.type(prompt)
    // the clock starts at the Enter of the first prompt (type sleeps 1.2 s before it)
    f.promptAt = Date.now()
    trace('prompt sent')
    const deadline = f.promptAt + RUN_TIMEOUT_MS
    let lastSent = f.promptAt
    f.answers = 0
    f.humanSpans = []
    let gateAt
    let jobId
    let tasksScreenSaved = false
    let finalSeenAt
    /** One answer of the person, a form or a typed text, with one counter for both arms: the third question fails the run. */
    const answered = (startedAt, at) => {
      f.answers++
      f.humanSpans.push(at - startedAt)
      f.answerAt ??= at
      f.lastAnswerAt = at
      lastSent = at
    }
    for (;;) {
      if (session.exited) throw new Error('claude exited during the run')
      const evs = events()
      const fx = readFixture(m.eventLog)
      const tee = teeStats(readTee(m.teeLog))
      const commits = fx.filter(e => e.event === 'commit')
      if (tee.taskCreated) frame('task')
      if (bg) {
        const log = fs.readdirSync(d.bg).find(n => n.endsWith('.log'))
        if (log !== undefined && jobId === undefined) {
          jobId = log.slice(0, -4)
          f.logAppearedAt = Date.now()
          trace('job ' + jobId)
        }
        if (jobId !== undefined && !tasksScreenSaved && Date.now() > f.logAppearedAt + GATE_MS / 2) {
          tasksScreenSaved = true
          session.child.write('/tasks')
          await sleep(1200)
          session.child.write('\r')
          await sleep(2500)
          frame('tasks-screen', true)
          // The panel holds back the notice of a finished task while it is open: Esc until the input box is back (a detail view needs two).
          for (let k = 0; k < 6 && /esc to (close|go back)|enter\/space to close/.test(session.screen()); k++) {
            session.child.write('\x1b')
            await sleep(900)
          }
          f.panelClosed = !/esc to (close|go back)|enter\/space to close/.test(session.screen())
          frame('tasks-closed', true)
        }
        if (jobId !== undefined && gateAt === undefined && Date.now() >= f.logAppearedAt + GATE_MS) {
          fs.writeFileSync(path.join(d.bg, jobId + '.release'), '')
          gateAt = Date.now()
          f.gateAt = gateAt
          trace('gate opened')
        }
        const fin = gateAt === undefined ? undefined : finalOf(evs, gateAt)
        if (fin !== undefined && finalSeenAt === undefined) finalSeenAt = Date.now()
        // after the gate: the final answer, then at least 20 s more for further polls and a second delivery
        if (finalSeenAt !== undefined && Date.now() > finalSeenAt + 20_000 && turnEndAfter(evs, fin.at) !== undefined) {
          f.finalText = fin.text
          f.endAt = turnEndAfter(evs, fin.at)
          break
        }
      } else if (scenario === 'ordinary') {
        const fin = finalOf(evs, f.promptAt)
        if (fin !== undefined && turnEndAfter(evs, fin.at) !== undefined) {
          f.finalText = fin.text
          f.endAt = turnEndAfter(evs, fin.at)
          break
        }
      } else {
        // form: the person answers a form (a task at input_required) or a text question (a turn that ended with no commit and no open task)
        const ask = fx.find(e => e.event === 'ask')
        const pendingForm =
          tee.taskStatus === 'input_required' &&
          tee.lastInputRequiredAt !== undefined &&
          tee.lastInputRequiredAt > (f.lastAnswerAt ?? 0)
        if (pendingForm && formStep(session.screen()).step !== 'wait') {
          if (f.answers >= 2) {
            f.note = 'a third question: the run ends as failed'
            break
          }
          const shownAt = Date.now()
          f.questionAt ??= shownAt
          if (f.formShownAt === undefined) {
            f.formShownAt = shownAt
            f.askAt = ask?.at
          }
          frame('form-shown', true)
          await sleep(HUMAN_MS)
          const at = await answerForm()
          trace('form answered ' + JSON.stringify(f.answerKeys) + ' stuck ' + (f.formStuck === true))
          if (at === undefined) break
          answered(shownAt, at)
        }
        if (tee.taskCreated && f.formShownAt === undefined && f.answers === 0) {
          const created = tee.runCode.find(r => r.task)
          if (created !== undefined && Date.now() > created.at + FORM_WAIT_MS) {
            f.timeout = true
            f.note = 'the form did not appear within 60 s of the task'
            break
          }
        }
        const te = turnEndAfter(evs, lastSent)
        if (te !== undefined && commits.length === 0 && !tee.taskOpen && !pendingForm) {
          if (f.answers >= 2) {
            f.note = 'a third question: the run ends as failed'
            break
          }
          f.questionAt ??= te
          await sleep(HUMAN_MS)
          await session.type(ANSWER)
          answered(te, Date.now())
          trace('typed the answer')
        }
        if (commits.length > 0) {
          const fin = finalOf(evs, commits[0].at)
          if (fin !== undefined && turnEndAfter(evs, fin.at) !== undefined) {
            f.finalText = fin.text
            f.endAt = turnEndAfter(evs, fin.at)
            break
          }
        }
        frame('wait')
      }
      if (Date.now() > deadline) {
        f.timeout = true
        f.note = 'no end within the run limit'
        const fin = finalOf(evs, f.promptAt)
        f.finalText = fin?.text
        break
      }
      await sleep(500)
    }
    frame('final', true)
  } catch (e) {
    f.error = String(e instanceof Error ? e.message : e)
    if (session !== undefined) frame('error', true)
  } finally {
    if (session !== undefined) await session.stop()
  }
  await sleep(2000)
  const raw = transcriptText(d.cwd)
  const evs = parseTranscript(raw)
  f.tee = teeStats(readTee(m.teeLog))
  f.fixture = readFixture(m.eventLog)
  f.calls = apiCallsOf(evs)
  f.turns = turnsIn(evs)
  f.costState = costStateOf(raw)
  f.model = modelOf(raw)
  f.humanMsTotal =
    f.humanSpans === undefined || f.humanSpans.length === 0 ? undefined : f.humanSpans.reduce((s, v) => s + v, 0)
  // A failure of the driver is an incomplete run (it reruns once); an arm that fails is a complete run that failed.
  if (f.error === undefined) {
    if (f.formStuck) f.error = 'driver: the form took no key sequence of the driver'
    else if (f.formShownAt !== undefined && f.answerAt === undefined)
      f.error = 'driver: a form was shown and no answer was sent'
    else if (
      f.promptAt === undefined ||
      !evs.some(e => e.prompt !== undefined && e.at >= f.promptAt - 2000 && e.prompt.includes(prompt.slice(0, 30)))
    )
      f.error = 'driver: the first prompt is not in the transcript after it was sent'
  }
  if (bg) {
    f.bg = bgFindings({
      tee: f.tee,
      events: evs,
      items: userItemsOf(raw),
      gateAt: f.gateAt ?? Infinity,
      exitCode: BG_SCENARIOS[scenario],
      finalText: f.finalText,
    })
    f.bg.apiCallsInWait =
      f.gateAt === undefined ? null : apiCallsOf(evs, f.tee.runCode.find(r => r.task)?.at ?? 0, f.gateAt).length
  }
  const left = leftOf(d.run)
  f.procsLeft = left.length
  for (const p of left)
    try {
      process.kill(p.pid)
    } catch {
      // it ended on its own
    }
  await sleep(500)
  f.procsLeftAfterKill = leftOf(d.run).length
  fs.writeFileSync(
    path.join(d.run, 'transcript.jsonl'),
    redact(keepTranscriptLines(raw)).replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'),
  )
  forget(d.cwd)
  const row = {
    ...rowOf(f),
    runId,
    rerun,
    run: d.run,
    ...(bg && { success: null, bg: f.bg, gateAt: f.gateAt, logAppearedAt: f.logAppearedAt }),
    note: f.note,
    answerKeys: f.answerKeys,
    formStuck: f.formStuck,
    panelClosed: f.panelClosed,
  }
  fs.writeFileSync(path.join(d.run, 'row.json'), redact(JSON.stringify(row, null, 2)))
  return row
}

// ---- the stages ----
const spentNow = stage => {
  const text = fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, 'utf8') : ''
  return { stage: spentOf(text, stage), total: spentOf(text) }
}
/** Runs the specs one after another. Each run first appends a "started" line with its estimate (a crash still counts it), then its row. */
const runStaged = async (specs, stage, stageCap) => {
  const rows = []
  for (const spec of specs) {
    const s = spentNow(stage)
    const estimate = runEstimateUsd(spec.scenario)
    const check = capCheck({ spentStage: s.stage, spentTotal: s.total, estimate, stageCap })
    if (!check.ok) {
      say('stop before ' + spec.arm + '-' + spec.scenario + ': ' + check.reason)
      break
    }
    say('\n== ' + spec.arm + '-' + spec.scenario + ' (' + new Date().toISOString() + ')')
    const key = keyOf(spec)
    const runId = key + '-' + Date.now()
    const rerun = spec.rerun === true
    fs.appendFileSync(
      rowsFile,
      JSON.stringify({
        key,
        stage,
        arm: spec.arm,
        scenario: spec.scenario,
        rep: spec.rep ?? 1,
        started: true,
        runId,
        rerun,
        usd: estimate,
        startedAt: new Date().toISOString(),
      }) + '\n',
    )
    const row = await runOne({ ...spec, stage, runId, rerun })
    fs.appendFileSync(rowsFile, JSON.stringify(row) + '\n')
    say(JSON.stringify({ ...row, callTokens: undefined, fixture: undefined }))
    rows.push(row)
  }
  return rows
}
const cap = Number(opts['max-spend'])
if (opts.step0 || opts.bg !== undefined) {
  if (!(cap > 0)) {
    say('--max-spend is required (step 0: ' + STEP0_CAP_USD + ', C: ' + BG_CAP_USD + ')')
    process.exit(2)
  }
}
if (opts.step0) {
  const all = [
    { arm: 'A', scenario: 'ordinary' },
    { arm: 'B', scenario: 'ordinary' },
    { arm: 'A', scenario: 'form' },
    { arm: 'B', scenario: 'form' },
  ]
  const only = opts.only === undefined ? undefined : new Set(opts.only.split(','))
  await runStaged(
    all.filter(c => only === undefined || only.has(c.arm + '-' + c.scenario)),
    'step0',
    Math.min(cap, STEP0_CAP_USD),
  )
}
if (opts.bg !== undefined)
  await runStaged(
    opts.bg.split(',').map((scenario, i) => ({ arm: 'C', scenario, rep: i + 1 })),
    'step0-c',
    Math.min(cap, BG_CAP_USD),
  )
if (opts.reps !== undefined) {
  if (!(cap > 0)) {
    say('--max-spend is required')
    process.exit(2)
  }
  const n = Number(opts.reps || 20)
  let lastEndAt
  let reruns = readRows().filter(r => r.stage === 'reps' && r.started === true && r.rerun === true).length
  for (const spec of schedule(n)) {
    const key = runKey(spec)
    let plan = repPlan(readRows(), key, reruns)
    if (plan === 'skip') continue
    let cold = false
    if (lastEndAt === undefined || isCold({ lastEndAt, startAt: Date.now() })) {
      // after a restart or a gap of over 5 minutes: one unscored warm-up of each arm, else the run is marked cold
      if (opts['no-warmup']) cold = true
      else
        for (const arm of ['A', 'B']) {
          const w = await runStaged([{ arm, scenario: 'ordinary', rep: 0, warmup: true }], 'warmup', cap)
          if (w.length === 0) process.exit(0)
        }
    }
    for (;;) {
      if (plan === 'rerun') reruns++
      const rows = await runStaged([{ ...spec, cold, rerun: plan === 'rerun' }], 'reps', cap)
      lastEndAt = Date.now()
      if (rows.length === 0) process.exit(0)
      if (rows[0].complete) break
      plan = repPlan(readRows(), key, reruns)
      if (plan !== 'rerun') break
    }
  }
}
if (!opts.step0 && opts.bg === undefined && opts.reps === undefined) {
  say(USAGE)
  process.exit(2)
}
say(tablesText(latest(readRows()).filter(r => r.stage === 'reps')))
