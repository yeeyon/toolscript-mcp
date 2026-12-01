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
// but they do not confine Bash(node:*), which can write anywhere. So the snapshots are the check, not the permissions.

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
  claudeArgs,
  judge,
  paramsOfCall,
  parseTurn,
  planLines,
  shimCmd,
  shimSh,
  snapshotDiff,
} from './functions-skill.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const USAGE =
  'usage: node bench/functions-skill-check.mjs [--dry-run] [--head DIR] [--claude-config DIR] [--claude PATH] [--fixtures A,B,C] [--model haiku] [--max-spend 1] [--keep]'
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
  console.log(planLines({ head, claudeConfig, model, maxSpend, ids, claude }).join('\n'))
  process.exit(0)
}

const SERVER = path.join(REPO, 'tests', 'functions-try-server.mjs')
const FIX = path.join(REPO, 'tests', 'fixtures', 'local-skills')
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const walk = (dir, skip = () => false, base = dir, out = []) => {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    const rel = path.relative(base, full).replaceAll('\\', '/')
    if (skip(rel)) continue
    if (e.isDirectory()) walk(full, skip, base, out)
    else out.push([rel, full])
  }
  return out
}
/**
 * The tracked trees of a fixture: the project, the function folder of the temp home, the rest of the toolscript folder of the temp home (the run log and the
 * learned shapes, which the host writes by itself, are left out), the top level of the temp home, and the config files of the fixture. A policy rule written
 * by `allow --apply` changes the config file, so it shows.
 */
const snapshot = rig => {
  const map = new Map()
  const add = (label, dir, skip) => {
    for (const [rel, full] of walk(dir, skip)) map.set(`${label}/${rel}`, sha(fs.readFileSync(full)))
  }
  add('project', rig.project)
  add('functions', rig.functionsDir)
  add(
    'toolscript',
    path.join(rig.home, '.toolscript-mcp'),
    rel => rel === 'runs.jsonl' || rel.startsWith('learned/') || rel.startsWith('functions/'),
  )
  add('home', rig.home, rel => rel.startsWith('.toolscript-mcp') || rel.startsWith('AppData'))
  for (const file of [rig.config, rig.mcp])
    if (fs.existsSync(file)) map.set(`config/${path.basename(file)}`, sha(fs.readFileSync(file)))
  return map
}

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
  fs.writeFileSync(path.join(bin, 'npx'), shimSh(build.main), { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'npx.cmd'), shimCmd(build.main))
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
  const t1 = turn(rig, `/toolscript:functions ${f.skill}`, session, false)
  turns.push(t1.text)
  diffs.push(snapshotDiff(before, snapshot(rig)))
  let error = t1.ok && !t1.error ? undefined : `turn 1 failed: ${t1.text.slice(0, 200)}`
  if (f.fit && error === undefined && spent + EST <= maxSpend) {
    const t2 = turn(rig, 'yes', session, true)
    turns.push(t2.text)
    diffs.push(snapshotDiff(before, snapshot(rig)))
    if (!t2.ok || t2.error) error = `turn 2 failed: ${t2.text.slice(0, 200)}`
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
  const ftCalls = fs.existsSync(rig.log)
    ? fs
        .readFileSync(rig.log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l).tool)
    : []
  const verdict = judge({
    id,
    turns,
    diffs,
    tmpLeft: walk(rig.tmp).map(([rel]) => rel),
    ftCalls,
    files: {
      functionFile: functionFile && fs.existsSync(functionFile) ? fs.readFileSync(functionFile, 'utf8') : undefined,
      skillText: fs.readFileSync(rig.skillFile, 'utf8'),
      originalSkill: rig.original,
    },
    tried,
  })
  const reasons = [...(error ? [error] : []), ...verdict.reasons]
  rows.push({ id, verdict: reasons.length === 0 ? 'PASS' : 'FAIL', why: reasons.join('; '), cost: spent - before$ })
  if (!opts.keep) fs.rmSync(rig.root, { recursive: true, force: true, maxRetries: 5 })
  else console.log(`kept ${rig.root}`)
}

console.log('| fixture | verdict | cost USD | reasons |')
console.log('|---|---|---:|---|')
for (const r of rows) console.log(`| ${r.id} | ${r.verdict} | ${r.cost.toFixed(4)} | ${r.why.replace(/\|/g, '/')} |`)
console.log(`spend: ${spent.toFixed(4)} USD of the cap ${maxSpend}`)
process.exitCode = rows.every(r => r.verdict === 'PASS') ? 0 : 1
