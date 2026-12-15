// npm run verify -- tasks [--real-time] [--out <dir>]
// Runs tests/mcp-tasks.e2e.mjs as a child on a fresh temp home, judges the test events and the trace lines that the
// test wrote, and writes verify-out/<mode>/tasks.jsonl (issue #356). Node built-ins only, no SDK.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CASES, REAL_TIME_ENV, TRACE_ENV, judge, leaks, lineOf, readTrace } from '../tests/verify-trace.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const TASKS_TEST = path.join(ROOT, 'tests', 'mcp-tasks.e2e.mjs')
const REPORTER = pathToFileURL(path.join(ROOT, 'tests', 'verify-reporter.mjs')).href
const USAGE = 'usage: npm run verify -- tasks [--real-time] [--out <dir>]'
const SLOW = 'the runner was too slow for this case; rerun the job'
// Bounds for a hang of the whole child, not budgets of a case. They end before the timeout of the CI job that runs them
// (15 minutes for e2e-a, 10 for tasks real time), so a hang still leaves a trace. The fast run takes 45 to 90 s and the real-time run about 100 s.
const HANG_MS = { fast: 5 * 60_000, 'real-time': 6 * 60_000 }

const shown = file => {
  const rel = path.relative(process.cwd(), file)
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel
}
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The child leads its own process group outside Windows, so one kill ends the runner, the test file, the hosts and the fixtures.
function endTree(child) {
  if (child.pid === undefined) return
  if (process.platform === 'win32')
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
}

function childEnv(scratch, trace, mode) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(TOOLSCRIPT_|CLAUDE|ANTHROPIC)/i.test(name) || name === 'NODE_TEST_CONTEXT') continue
    env[name] = value
  }
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'TMP', 'TEMP', 'TMPDIR']) env[name] = scratch
  env[TRACE_ENV] = trace
  if (mode === 'real-time') env[REAL_TIME_ENV] = '1'
  return env
}

function readEvents(file) {
  const events = []
  let bad = 0
  if (!fs.existsSync(file)) return { events, bad }
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (raw === '') continue
    try {
      events.push(JSON.parse(raw))
    } catch {
      bad++
    }
  }
  return { events, bad }
}

// Runs the suite and judges it. `table`, `testFile` and `meta` are parameters for the control test; the command line has none.
export async function runVerify({ mode, outDir, meta, table = CASES, testFile = TASKS_TEST, stderr = process.stderr }) {
  const required = table.filter(c => c.mode === mode)
  const ids = table.map(c => c.id)
  const file = path.join(outDir, mode, 'tasks.jsonl')
  fs.rmSync(file, { force: true })
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-verify-')))
  const onSignal = { child: null }
  // process.exit skips the finally block, so a signal ends the group and removes the temp folder itself.
  const stop = code => () => {
    if (onSignal.child) endTree(onSignal.child)
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
    process.exit(code)
  }
  const handlers = { SIGINT: stop(130), SIGTERM: stop(143), SIGHUP: stop(129) }
  for (const [signal, handler] of Object.entries(handlers)) process.once(signal, handler)
  try {
    const trace = path.join(scratch, 'scenarios.jsonl')
    const eventsFile = path.join(scratch, 'events.jsonl')
    fs.writeFileSync(trace, '')
    const args = [
      '--test',
      `--test-reporter=${REPORTER}`,
      `--test-reporter-destination=${eventsFile}`,
      '--test-reporter=spec',
      '--test-reporter-destination=stderr',
    ]
    if (mode === 'real-time') {
      const titles = [...new Set(required.map(c => c.title))]
      for (const title of titles) args.push(`--test-name-pattern=^${escapeRegExp(title)}$`)
    }
    args.push(testFile)
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: childEnv(scratch, trace, mode),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    onSignal.child = child
    child.stderr.on('data', data => stderr.write(data))
    const timer = setTimeout(() => endTree(child), HANG_MS[mode])
    const code = await new Promise(resolve => {
      child.once('error', () => resolve(1))
      child.once('close', c => resolve(c ?? 1))
    })
    clearTimeout(timer)
    onSignal.child = null

    const { events, bad: badEvents } = readEvents(eventsFile)
    const read = readTrace(fs.readFileSync(trace, 'utf8'), ids)
    const leaked = leaks(read.lines, { paths: [scratch], name: os.userInfo().username })
    const scenarios = leaked ? [] : read.lines.filter(line => required.some(c => c.id === line.id))
    const judged = judge(required, events, leaked ? [] : read.lines)
    const badTrace = judged.badTrace + read.bad + badEvents + (leaked ? 1 : 0)
    const passed = Object.values(judged.words).filter(word => word === 'ok').length
    const green = judged.ok && badTrace === 0 && code === 0
    const verdict = {
      kind: 'verdict',
      ok: green,
      required: required.length,
      passed,
      badTrace,
      reasons: judged.reasons,
    }
    const final = [
      {
        kind: 'run',
        schema: 1,
        suite: 'tasks',
        mode,
        commit: meta.commit,
        dirty: meta.dirty,
        bundle: meta.bundle,
        runner: meta.runner,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
      },
      ...scenarios,
      verdict,
    ]
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, final.map(line => lineOf(line, ids)).join('\n') + '\n')
    const back = readTrace(fs.readFileSync(file, 'utf8'), ids, ['run', 'scenario', 'verdict'])
    const backBad = back.bad > 0 || leaks(back.lines, { paths: [scratch], name: os.userInfo().username })

    const lines = required.map(c => `${c.id} ${judged.words[c.id]}`)
    if (leaked) lines.push('bad-trace: a trace line holds the temp path or the user name; no scenario line was written')
    if (read.bad + judged.badTrace + badEvents > 0)
      lines.push(`bad-trace: ${read.bad + judged.badTrace + badEvents} unreadable or unexpected line(s)`)
    if (backBad) lines.push('bad-trace: the written file failed the read-back check')
    if (Object.values(judged.words).includes('invalid-timing')) lines.push(SLOW)
    if (code !== 0) lines.push(`the test run exited with code ${code}`)
    const ok = green && !backBad
    lines.push(`tasks ${mode}: ${ok ? 'ok' : 'red'} ${passed}/${required.length} (${shown(file)})`)
    return { code: ok ? 0 : 1, words: judged.words, lines }
  } finally {
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler)
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
  }
}

// A problem has the exit code of the command: 2 for a missing build, 1 for no commit.
function buildMeta(root) {
  const main = path.join(root, 'dist', 'host', 'main.js')
  if (!fs.existsSync(main)) return { problem: 'dist/host/main.js is missing: run npm run build first', code: 2 }
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  const head = git('rev-parse', 'HEAD')
  const commit = head.status === 0 ? head.stdout.trim() : ''
  if (!/^[0-9a-f]{40}$/.test(commit)) return { problem: 'no git commit: the trace names the commit it ran on', code: 1 }
  const status = git('status', '--porcelain')
  return {
    commit,
    dirty: status.status !== 0 || status.stdout.trim() !== '',
    bundle: sha256(main),
    runner: sha256(path.join(root, 'runtime', 'runner.mjs')),
  }
}

export async function cli(argv, io = { out: s => console.log(s), err: s => console.error(s) }, root = ROOT) {
  const [first, ...flags] = argv
  let suite = first
  let mode = 'fast'
  let out = path.join(root, 'verify-out')
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--real-time') mode = 'real-time'
    else if (flags[i] === '--out' && flags[i + 1] !== undefined && !flags[i + 1].startsWith('--'))
      out = path.resolve(flags[++i])
    else suite = null
  }
  if (suite !== 'tasks') {
    io.err(USAGE)
    return 2
  }
  const meta = buildMeta(root)
  if (meta.problem) {
    io.err(meta.problem)
    return meta.code
  }
  const result = await runVerify({ mode, outDir: out, meta })
  for (const line of result.lines) io.out(line)
  return result.code
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = await cli(process.argv.slice(2))
