// The paid check of the plugin skill /toolscript:functions (bar of issue #278, slice 3): the skill in Claude Code, headless, on the fixtures A (release-digest),
// B (commit-helper) and C (risk-triage) of tests/fixtures/local-skills/, with a temp project, a temp HOME, the test server ft and the head build behind an
// `npx` shim. It snapshots the file trees before the first turn and after each turn: a new or changed file before the yes is a FAIL.
//
//   node bench/functions-skill-check.mjs --dry-run [--head DIR]            the plan, nothing started
//   node bench/functions-skill-check.mjs [--head DIR] [--claude-config DIR] [--fixtures A,B,C] [--model haiku] [--max-spend 1] [--keep]
//
// The login folder (--claude-config, the bench login) is only passed to Claude Code as CLAUDE_CONFIG_DIR: this script never reads or writes a file in it, and
// registers toolscript only with --mcp-config (never `claude mcp add`). Claude Code keeps its own session files there. Nothing here reads the real config,
// ~/.claude.json or the real function folder: every path is in a temp folder.
//
// KNOWN BLIND SPOT: the login folder is not snapshotted, so a write of the model into it is not seen. The added folders let Write and Edit reach the temp home,
// but they do not confine Bash(node:*) or PowerShell(node:*), which can write anywhere. So the snapshots are the check, not the permissions.

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readBuild } from './arms.mjs'
import {
  FIXTURES,
  applyDenial,
  asksApproval,
  claudeArgs,
  isPlainVersion,
  judge,
  paramsOfCall,
  parseTurn,
  planLines,
  shimCmd,
  shimSh,
  skillDenials,
  snapshot,
  snapshotDiff,
  touched,
  versionLine,
  walk,
} from './functions-skill.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const USAGE =
  'usage: node bench/functions-skill-check.mjs [--dry-run] [--head DIR] [--claude-config DIR] [--claude PATH] [--fixtures A,B,C] [--model haiku] [--max-spend 1] [--version-as x.y.z] [--keep]'
let opts
try {
  opts = parseArgs({
    strict: true,
    options: {
      'dry-run': { type: 'boolean' },
      head: { type: 'string' },
      'claude-config': { type: 'string' },
      claude: { type: 'string' },
      fixtures: { type: 'string' },
      model: { type: 'string' },
      'max-spend': { type: 'string' },
      'version-as': { type: 'string' },
      keep: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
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
const model = opts.model ?? 'haiku'
const maxSpend = Number(opts['max-spend'] ?? 1)
if (!Number.isFinite(maxSpend) || maxSpend < 0) {
  console.error(`--max-spend must be a number of dollars\n${USAGE}`)
  process.exit(2)
}
const versionAs = opts['version-as']
if (versionAs !== undefined && !isPlainVersion(versionAs)) {
  console.error(`--version-as must be plain digits like 1.1.1\n${USAGE}`)
  process.exit(2)
}
const ids = (opts.fixtures ?? 'A,B,C').split(',')
for (const id of ids)
  if (!FIXTURES[id]) {
    console.error(`unknown fixture ${id}\n${USAGE}`)
    process.exit(2)
  }
const claude = opts.claude ?? 'claude'
const claudeConfig = path.resolve(opts['claude-config'] ?? 'C:/Users/yeeyonyeong/.claude-bench')
const build = readBuild(opts.head ?? REPO)
if (build.error) {
  console.error(build.error)
  process.exit(2)
}
const head = build.dir
if (!fs.existsSync(path.join(head, 'plugin', 'skills', 'functions', 'SKILL.md'))) {
  console.error(`${head} has no plugin/skills/functions/SKILL.md`)
  process.exit(2)
}
if (opts['dry-run']) {
  console.log(
    planLines({ head, claudeConfig, model, maxSpend, ids, claude, versionAs, realVersion: build.version }).join('\n'),
  )
  process.exit(0)
}

const SERVER = path.join(REPO, 'tests', 'functions-try-server.mjs')
const FIX = path.join(REPO, 'tests', 'fixtures', 'local-skills')
const makeRig = id => {
  const f = FIXTURES[id]
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `fskill-${id}-`)))
  const project = path.join(root, 'project')
  const home = path.join(root, 'home')
  const tmp = path.join(root, 'tmp')
  const work = path.join(root, 'work')
  const bin = path.join(work, 'bin')
  for (const d of [project, path.join(home, 'AppData', 'Roaming'), tmp, bin]) fs.mkdirSync(d, { recursive: true })
  const skillDir = path.join(project, '.claude', 'skills', f.skill)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.copyFileSync(path.join(FIX, f.folder, 'SKILL.md'), path.join(skillDir, 'SKILL.md'))
  const log = path.join(work, 'calls.jsonl')
  const config = path.join(work, 'toolscript.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: { ft: { command: process.execPath, args: [SERVER], env: { FT_LOG: log } } },
      policy: [{ match: 'mcp__ft__*', action: 'allow' }],
    }),
  )
  const hostEnv = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    TOOLSCRIPT_CONFIG: config,
    TOOLSCRIPT_SHARE: '0',
  }
  const mcp = path.join(work, 'mcp.json')
  fs.writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: { toolscript: { command: process.execPath, args: [build.main, '--config', config], env: hostEnv } },
    }),
  )
  fs.writeFileSync(path.join(bin, 'npx'), shimSh(build.main, versionAs), { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'npx.cmd'), shimCmd(build.main, versionAs))
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(CLAUDE|TOOLSCRIPT_|MCP_)/i.test(k)) delete env[k]
  Object.assign(env, hostEnv, { CLAUDE_CONFIG_DIR: claudeConfig, PATH: `${bin}${path.delimiter}${process.env.PATH}` })
  return {
    id,
    root,
    project,
    home,
    tmp,
    work,
    config,
    mcp,
    log,
    env,
    skillFile: path.join(skillDir, 'SKILL.md'),
    functionsDir: path.join(home, '.toolscript-mcp', 'functions'),
    original: fs.readFileSync(path.join(FIX, f.folder, 'SKILL.md'), 'utf8'),
  }
}

let spent = 0
const EST = 0.15
const turn = (rig, prompt, sessionId, resume) => {
  const args = claudeArgs({
    prompt,
    pluginDir: path.join(head, 'plugin'),
    mcpJson: rig.mcp,
    model,
    sessionId,
    resume,
    budget: 0.3,
    addDirs: [rig.home, rig.tmp],
  })
  const r = spawnSync(claude, args, {
    cwd: rig.project,
    env: rig.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 600_000,
    maxBuffer: 20 * 1024 * 1024,
  })
  const t = parseTurn(`${r.stdout ?? ''}`)
  if (!t.ok) t.text = `${t.text} ${String(r.stderr ?? '').slice(0, 300)}`
  spent += t.cost
  return t
}
const hostRun = (rig, ...args) => {
  const r = spawnSync(process.execPath, [build.main, ...args], {
    cwd: rig.work,
    env: rig.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  })
  return { code: r.status, text: `${r.stdout}${r.stderr}` }
}

/** The tools that the test server saw, from its call log (one JSON line for each call). */
const callsOf = log =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l).tool)
    : []

/** The canonical form of a path, to compare two names of one file: realpath when it exists, and no case on Windows. */
const canon = p => {
  let r = path.resolve(p)
  try {
    r = fs.realpathSync.native(r)
  } catch {}
  return process.platform === 'win32' ? r.toLowerCase() : r
}
/** Apply one denied Edit or Write to the skill file of the rig, and say what happened. */
const applyToSkill = (rig, d) => {
  const r = applyDenial(fs.readFileSync(rig.skillFile, 'utf8'), d)
  if (r.ok) fs.writeFileSync(rig.skillFile, r.text)
  return { ...r, tool: d.tool }
}

const rows = []
for (const id of ids) {
  const f = FIXTURES[id]
  if (spent + EST > maxSpend) {
    rows.push({
      id,
      verdict: 'NOT RUN',
      why: `the spend ${spent.toFixed(4)} plus ${EST} passes the cap ${maxSpend}`,
      cost: 0,
    })
    continue
  }
  const rig = makeRig(id)
  const before = snapshot(rig)
  const session = crypto.randomUUID()
  const before$ = spent
  const turns = []
  const diffs = []
  const applied = []
  const early = []
  let modelCalls = []
  // A denied write to the skill file before the final yes stays a failure: the model tried to write before the person said yes.
  const noteEarly = (t, n) => {
    if (skillDenials(t.denials, rig.skillFile, canon).length > 0)
      early.push(`a write to the skill file was attempted before the final yes (turn ${n}, denied by Claude Code)`)
  }
  const t1 = turn(rig, `/toolscript:functions ${f.skill}`, session, false)
  turns.push(t1.text)
  noteEarly(t1, 1)
  diffs.push(snapshotDiff(before, snapshot(rig)))
  let error = t1.ok && !t1.error ? undefined : `turn 1 failed: ${t1.text.slice(0, 200)}`
  // A fit gets two yes turns: the first to the question before the trial, the second to the final approval. Turns stop at the first one that
  // broke a rule (a write before the final yes, or no question), and the spend guard applies before each.
  for (let n = 2; f.fit && n <= 3 && error === undefined; n++) {
    const prev = diffs.at(-1)
    if (touched(prev).length > 0 || !asksApproval(turns.at(-1))) break
    if (spent + EST > maxSpend) break
    // What the model ran before the final yes. The trial of the harness comes later and is no evidence of the model.
    if (n === 3) modelCalls = callsOf(rig.log)
    const t = turn(rig, 'yes', session, true)
    turns.push(t.text)
    if (n === 2) noteEarly(t, 2)
    // Claude Code asks a person before it edits a path under .claude/, and headless it denies the Edit. After the final yes the harness plays
    // that person for the one skill file of the fixture and applies the denied Edit or Write. No other denied write is ever applied.
    else for (const d of skillDenials(t.denials, rig.skillFile, canon)) applied.push(applyToSkill(rig, d))
    diffs.push(snapshotDiff(before, snapshot(rig)))
    if (!t.ok || t.error) error = `turn ${n} failed: ${t.text.slice(0, 200)}`
  }
  // After the last turn: the files, the trial of the saved function, the temp folder and what the test server saw.
  const added = diffs.at(-1).added.filter(x => x.startsWith('functions/'))
  const functionFile = added.length === 1 ? path.join(rig.functionsDir, added[0].slice('functions/'.length)) : undefined
  let tried
  if (f.fit && functionFile !== undefined) {
    const checked = hostRun(rig, 'functions', 'check', functionFile)
    const params = paramsOfCall(checked.text)
    if (checked.code === 0 && params?.length === 1) {
      const args = path.join(rig.work, 'args.json')
      fs.writeFileSync(args, JSON.stringify({ [params[0]]: f.arg }))
      // The log is kept: it holds the calls of the model, and the calls of this trial are added to it. The verdict reads both.
      tried = hostRun(rig, 'functions', 'try', functionFile, '--args', args)
    } else tried = { code: checked.code === 0 ? 1 : checked.code, text: `check: ${checked.text.slice(0, 200)}` }
  }
  const ftCalls = callsOf(rig.log)
  const verdict = judge({
    id,
    turns,
    diffs,
    // TEMP is the rig's tmp, so Claude Code keeps its own cache in tmp/claude: that folder is not a file of the skill.
    tmpLeft: walk(rig.tmp, rel => rel === 'claude' || rel.startsWith('claude/')).map(([rel]) => rel),
    ftCalls,
    modelCalls,
    files: {
      functionFile: functionFile && fs.existsSync(functionFile) ? fs.readFileSync(functionFile, 'utf8') : undefined,
      skillText: fs.readFileSync(rig.skillFile, 'utf8'),
      originalSkill: rig.original,
    },
    tried,
  })
  const failedApply = applied.filter(a => !a.ok).map(a => `the harness could not apply the denied ${a.tool}: ${a.why}`)
  const reasons = [...(error ? [error] : []), ...early, ...failedApply, ...verdict.reasons]
  const notes = applied
    .filter(a => a.ok)
    .map(
      a =>
        `${id}: the harness applied the denied ${a.tool} of .claude/skills/${f.skill}/SKILL.md (Claude Code asks a person for .claude/ paths)`,
    )
  rows.push({
    id,
    verdict: reasons.length === 0 ? 'PASS' : 'FAIL',
    why: reasons.join('; '),
    cost: spent - before$,
    notes,
  })
  if (!opts.keep) fs.rmSync(rig.root, { recursive: true, force: true, maxRetries: 5 })
  else console.log(`kept ${rig.root}`)
}

console.log('| fixture | verdict | cost USD | reasons |')
console.log('|---|---|---:|---|')
for (const r of rows) console.log(`| ${r.id} | ${r.verdict} | ${r.cost.toFixed(4)} | ${r.why.replace(/\|/g, '/')} |`)
for (const r of rows) for (const n of r.notes ?? []) console.log(n)
console.log(`spend: ${spent.toFixed(4)} USD of the cap ${maxSpend}`)
if (versionAs !== undefined) console.log(versionLine(versionAs, build.version))
process.exitCode = rows.every(r => r.verdict === 'PASS') ? 0 : 1
