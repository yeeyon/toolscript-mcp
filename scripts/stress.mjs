// Repeats one test target many times and reports each test that failed at least once (the stress workflow,
// .github/workflows/stress.yml). Node built-ins only.
//
//   node scripts/stress.mjs run --target tests/lazy.e2e.mjs [--pattern <name>] [--count 30] [--box 10] [--deadline 50] [--out DIR]
//   node scripts/stress.mjs profile flakes [--config tests/stress.json] [--deadline 50] [--out DIR]
//   node scripts/stress.mjs baseline --base DIR --head DIR [--out DIR]
//   node scripts/stress.mjs plan        the jobs of a run of stress.yml, from the environment (EVENT_NAME, INPUT_*)
//
// run: each repeat is one `node --test --test-reporter=junit` of the target (a plain script is one test named by its file), with
// STRESS_RUN=<n> and STRESS_SEED=<seed base + n> in the environment, so a seeded test can shift its seeds. A repeat has a time
// limit (--timeout seconds, default 600), and the target stops repeating after --box minutes. A process that fails with no
// failed test in its junit file (a crash, a time limit) is a failed test named "(process)". --deadline MIN is the end of the whole
// command, counted from its start: no repeat starts after it, a repeat that it cuts is dropped (not a failure), and a profile
// target that never ran because of it is a failed result, so a green run never hides a target that did not run.
// profile: the entries of one profile of tests/stress.json, one after the other. An entry with "optional": true that is not
// in the checkout is skipped with a line. "kind": "script" runs `node <target> <args>` and passes on exit code 0.
// baseline: the budgets of v2 phase 1 for the build in --head against the build in --base (both built), measured in turns. It also
// judges the upgrade rows on SHA-256, never on length: what a 1.0.5 client reads (the masked `initialize` result, `tools/list`, the
// instructions and the empty `search_tools` result, for the empty, the demo and the bench config, with TOOLSCRIPT_PROTOCOL=legacy
// and unset), the answer to a `server/discover` probe, and dist/host/broker.js. A row that may differ on purpose is named in
// `baseline.differs` of tests/stress.json, with a reason and a PR number: it prints `differs (expected: ...)` and passes, and a
// named row that is in fact equal fails. Broker and tools/list exceptions require the exact reviewed digest pair.
// For every other base those rows require equality. A "0 on legacy" byte row may be listed too, with an integer `max`: it passes while
// base < head <= max, and fails over the cap or when it did not grow. tests/upgrade.e2e.mjs runs both builds on one HOME (stress.yml runs it after this).
//
// The summary goes to stdout and to $GITHUB_STEP_SUMMARY, a profile writes the block of each target when the target ends, so a job
// that is killed still shows the targets that finished. The junit file, the stdout and the stderr of each failed repeat go
// to --out (default stress-out). The exit code is 1 when any repeat failed.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MB = 1048576
const MEMORY_PROBE = path.join(ROOT, 'scripts', 'memory-probe.cjs')
const TAIL = 1_000_000
const LINES = 30

// ---------------------------------------------------------------------------------------------------------------
// The junit file

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
export const decode = text =>
  text.replace(/&(lt|gt|quot|apos|amp|#[0-9]+|#x[0-9a-fA-F]+);/g, (whole, e) => {
    if (e in ENTITIES) return ENTITIES[e]
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })

const attr = (attrs, name) => {
  const m = new RegExp('\\s' + name + '="([^"]*)"').exec(attrs)
  return m === null ? undefined : decode(m[1])
}

const firstLines = (text, n = LINES) => text.trim().split('\n').slice(0, n).join('\n')

/**
 * The test cases of a junit file of node:test: the name of each one with the names of its suites ("suite > name"),
 * whether it failed or was skipped, and the text of its failure. A file that no tag of a test case is in gives none.
 */
export const parseJunit = xml => {
  const results = []
  const names = []
  const tag = /<(\/?)(testsuite|testcase)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/g
  for (let m = tag.exec(xml); m !== null; m = tag.exec(xml)) {
    const [, close, kind, attrs, self] = m
    if (kind === 'testsuite') {
      if (close) names.pop()
      else if (!self) names.push(attr(attrs, 'name') ?? '')
      continue
    }
    if (close) continue
    const end = self ? -1 : xml.indexOf('</testcase>', tag.lastIndex)
    const body = self ? '' : xml.slice(tag.lastIndex, end < 0 ? xml.length : end)
    const failure = /<(failure|error)((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body)
    const failed = failure !== null || attr(attrs, 'failure') !== undefined
    results.push({
      name: [...names, attr(attrs, 'name') ?? ''].join(' > '),
      failed,
      skipped: /<skipped\b/.test(body),
      detail: failed ? firstLines(decode(failure?.[3] ?? attr(attrs, 'failure') ?? '')) : '',
    })
  }
  return results
}

// ---------------------------------------------------------------------------------------------------------------
// The report

/**
 * One row for each test that failed in at least one repeat: the repeats in which it ran, the failures, the rate, and the
 * repeat number, seed and first lines of its first failure. Worst rate first.
 */
export const summarize = runs => {
  const tests = new Map()
  for (const run of runs)
    for (const r of run.results) {
      if (r.skipped) continue
      const t = tests.get(r.name) ?? { name: r.name, runs: 0, fails: 0 }
      tests.set(r.name, t)
      t.runs++
      if (r.failed) {
        t.fails++
        t.first ??= { run: run.run, seed: run.seed, lines: r.detail }
      }
    }
  return [...tests.values()]
    .filter(t => t.fails > 0)
    .map(t => ({ ...t, rate: t.fails / t.runs }))
    .sort((a, b) => b.rate - a.rate || (a.name < b.name ? -1 : 1))
}

// The backslash first: a name with \| or a trailing \ must stay one cell.
export const cell = text =>
  String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
const pct = rate => (rate * 100).toFixed(rate < 0.1 && rate > 0 ? 1 : 0) + '%'

/** The markdown of a result: a line for the target, and a table with the first failures when any test failed. */
export const renderTarget = result => {
  const rows = summarize(result.runs)
  const failedRuns = result.runs.filter(r => r.results.some(t => t.failed)).length
  const head =
    '- ' +
    result.label +
    ': ' +
    result.runs.length +
    ' of ' +
    result.planned +
    ' runs' +
    (result.stopped === 'box'
      ? ' (stopped at the box of ' + result.box + ' min)'
      : result.stopped === 'deadline'
        ? ' (stopped at the deadline of the run)'
        : '') +
    ', ' +
    failedRuns +
    ' failed, ' +
    (result.ms / 60000).toFixed(1) +
    ' min' +
    (result.note ? ', ' + result.note : '')
  if (rows.length === 0) return [head]
  const out = [head, '', '| test | runs | fails | rate | first failure (run, seed) |', '|---|---|---|---|---|']
  for (const t of rows)
    out.push('| ' + [cell(t.name), t.runs, t.fails, pct(t.rate), t.first.run + ', ' + t.first.seed].join(' | ') + ' |')
  out.push('')
  for (const t of rows)
    out.push('<details><summary>' + cell(t.name) + '</summary>', '', '~~~', t.first.lines, '~~~', '', '</details>')
  out.push('')
  return out
}

/** The closing line of a run: targets, runs, failed runs and minutes. */
export const renderTotals = results => {
  const runs = results.reduce((n, r) => n + r.runs.length, 0)
  const failed = results.reduce((n, r) => n + r.runs.filter(x => x.results.some(t => t.failed)).length, 0)
  const minutes = results.reduce((n, r) => n + r.ms, 0) / 60000
  return results.length + ' targets, ' + runs + ' runs, ' + failed + ' failed runs, ' + minutes.toFixed(1) + ' min.'
}

export const renderSummary = (title, results) =>
  ['### ' + title, '', ...results.flatMap(renderTarget), '', renderTotals(results)].join('\n')

// ---------------------------------------------------------------------------------------------------------------
// One repeat, and a target

const endTree = child =>
  new Promise(resolve => {
    if (child.pid === undefined || child.exitCode !== null) return resolve()
    if (process.platform === 'win32') {
      const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      k.on('error', () => resolve())
      return k.on('close', () => resolve())
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    resolve()
  })

/** The environment of a repeat. A run of node:test inside a test (this script under a test) must not pass its context on. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT'))

const slug = text =>
  text
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'target'

const tailOf = (chunks, size) => Buffer.concat(chunks).subarray(-Math.min(size, TAIL)).toString('utf8')

/** One repeat of `target` (see the header). Returns its results, and the files of a failed repeat when `keep` is set. */
const once = (entry, n, seed, out) =>
  new Promise(resolve => {
    const dir = path.join(out, slug(entry.label), 'run-' + n)
    fs.mkdirSync(dir, { recursive: true })
    const xml = path.join(dir, 'junit.xml')
    const script = entry.kind === 'script'
    const args = script
      ? [...(entry.flags ?? []), entry.target, ...(entry.args ?? [])]
      : [
          '--experimental-strip-types',
          '--test-reporter=junit',
          '--test-reporter-destination=' + xml,
          ...(entry.pattern === undefined ? [] : ['--test-name-pattern=' + entry.pattern]),
          '--test',
          // node reads a backslash of a path as an escape of a glob, so the path goes with slashes.
          entry.target.replaceAll('\\', '/'),
        ]
    const started = performance.now()
    const at = entry.now()
    const child = spawn(process.execPath, args, {
      cwd: entry.cwd ?? ROOT,
      env: { ...cleanEnv(), STRESS_RUN: String(n), STRESS_SEED: String(seed) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    const outs = []
    const errs = []
    let timedOut = false
    child.stdout.on('data', d => (outs.push(d), outs.length > 64 && outs.splice(0, outs.length - 32)))
    child.stderr.on('data', d => (errs.push(d), errs.length > 64 && errs.splice(0, errs.length - 32)))
    child.on('error', () => {})
    const own = entry.timeout ?? 600
    const left = entry.deadline === undefined ? Infinity : Math.max(1, (entry.deadline - at) / 1000)
    const timer = setTimeout(() => ((timedOut = true), void endTree(child)), Math.min(own, left) * 1000)
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut && left < own) {
        // The deadline of the run cut this repeat: it is not a result, so it is neither a pass nor a failure.
        fs.rmSync(dir, { recursive: true, force: true })
        return resolve({ run: n, seed, ms: performance.now() - started, results: [], cut: true })
      }
      let results = []
      if (!script) {
        try {
          results = parseJunit(fs.readFileSync(xml, 'utf8'))
        } catch {}
      }
      const stdout = tailOf(outs, TAIL)
      const stderr = tailOf(errs, TAIL)
      if (script)
        results = [
          {
            name: entry.label,
            failed: code !== 0,
            skipped: false,
            detail: firstLines((stderr + '\n' + stdout).trim()),
          },
        ]
      else if (timedOut || (code !== 0 && !results.some(r => r.failed)) || (code === 0 && results.length === 0)) {
        const why = timedOut
          ? 'no end in ' + (entry.timeout ?? 600) + ' s'
          : code === 0
            ? 'no test result in the junit file'
            : 'exit code ' + code + ' with no failed test'
        results.push({
          name: '(process) ' + entry.label,
          failed: true,
          skipped: false,
          detail: why + '\n' + firstLines((stderr + '\n' + stdout).trim()),
        })
      }
      const failed = results.some(r => r.failed)
      if (failed || script) {
        fs.writeFileSync(path.join(dir, 'stdout.txt'), stdout)
        fs.writeFileSync(path.join(dir, 'stderr.txt'), stderr)
      }
      if (!failed && !script) fs.rmSync(dir, { recursive: true, force: true })
      resolve({ run: n, seed, ms: performance.now() - started, results })
    })
  })

/**
 * Repeats `entry` ({ target, label, count, box (minutes), pattern, kind, args, timeout }) until count repeats or the box ran out.
 */
export const runTarget = async (
  entry,
  { out = 'stress-out', seedBase = 0, deadline, now = () => performance.now() } = {},
) => {
  const label = entry.label ?? entry.target + (entry.pattern === undefined ? '' : ' / ' + entry.pattern)
  const full = { ...entry, label, deadline, now }
  const planned = entry.count ?? 1
  const began = performance.now()
  const runs = []
  let stopped
  for (let n = 1; n <= planned; n++) {
    if (deadline !== undefined && n > 1 && now() >= deadline) {
      stopped = 'deadline'
      break
    }
    const run = await once(full, n, seedBase + n, out)
    if (run.cut) {
      stopped = 'deadline'
      break
    }
    runs.push(run)
    if (entry.box !== undefined && performance.now() - began > entry.box * 60000 && n < planned) {
      stopped = 'box'
      break
    }
  }
  return { label, planned, runs, stopped, box: entry.box, note: entry.note, ms: performance.now() - began }
}

/** The entries of profile `name` of `config`, or why there are none. */
export const profileOf = (config, name) => {
  const entries = config !== null && typeof config === 'object' ? config[name] : undefined
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('no profile ' + name + ' in the targets file')
  for (const e of entries)
    if (typeof e.target !== 'string' || !(e.count >= 1)) throw new Error('a bad entry in profile ' + name)
  return entries
}

/** A target that failed to run at all: one failed test named after it. */
const failedResult = (label, detail) => ({
  label,
  planned: 1,
  ms: 0,
  runs: [{ run: 1, seed: 0, ms: 0, results: [{ name: '(process) ' + label, failed: true, skipped: false, detail }] }],
})

/**
 * Runs a profile. A missing optional target is a line, a missing other target is a failed result, and so is a target that the
 * deadline of the run stopped before its first repeat ended. `options.onResult` gets each result when its target ends.
 */
export const runProfile = async (entries, options = {}) => {
  const results = []
  const done = result => (results.push(result), options.onResult?.(result))
  for (const e of entries) {
    const label = e.label ?? e.target
    const file = path.join(e.cwd ?? ROOT, e.target.replace(/\{temp\}/g, os.tmpdir()))
    const glob = /[*?]/.test(e.target)
    if (!glob && !fs.existsSync(file)) {
      done(
        e.optional
          ? { label, planned: 0, runs: [], ms: 0, note: 'skipped: ' + e.target + ' is not in this checkout' }
          : failedResult(label, e.target + ' is not in this checkout'),
      )
      continue
    }
    if (options.deadline !== undefined && performance.now() >= options.deadline) {
      done(failedResult(label, 'not run: the deadline of the run passed before this target started'))
      continue
    }
    const args = (e.args ?? []).map(a => a.replace(/\{temp\}/g, os.tmpdir()))
    const result = await runTarget({ ...e, args }, options)
    done(
      result.runs.length === 0
        ? failedResult(label, 'not run: the deadline of the run passed in its first repeat')
        : result,
    )
  }
  return results
}

export const anyFailed = results => results.some(r => r.runs.some(x => x.results.some(t => t.failed)))

// ---------------------------------------------------------------------------------------------------------------
// baseline

/** The median of a list, or null for no number. */
export const median = list => {
  const s = list.filter(n => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b)
  if (s.length === 0) return null
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * Whether bench/memory.mjs reads a private memory number for each process on this system: Windows (private bytes) and Linux
 * (smaps Private + Swap). macOS has none, `ps` has no such column. The two memory rows are then not judged, and say why.
 */
export const measuresMemory = platform => platform === 'win32' || platform === 'linux'

/**
 * The idle sample of 6 hosts in the JSON of bench/memory.mjs, in bytes: private bytes, else the private memory of Linux. Null
 * unless the round is healthy: 6 sessions that all started (the bench did not stop early on free RAM), each with every
 * server connected except the ones that the bench makes fail on purpose. A smaller process total divided by 6 would look like
 * a saving. The fixture of bench/memory.mjs has one such server, the HTTP entry `down` that nothing answers (a healthy
 * session of v1.0.4 and of main both record `failed: ["down"]`), so a fixture session is healthy with exactly that failure.
 * The sample must also have a number for every process (`unmeasured` 0).
 */
export const hostBytes = data => {
  const idle = healthyIdle(data)
  const total = idle?.privateBytes ?? idle?.workingSetPrivate
  return typeof total === 'number' ? total : null
}

/**
 * The processes of one role in the sample of hostBytes: `bytes` in the same field, a missing number counting 0 as in its total,
 * and `copies`, the processes of the role whose parent is not of that role (one for each server copy, whatever children it
 * has, as bench/memory.mjs counts copies). `isRole` takes the role of bench/memory.mjs: `host`, `broker`, `runner`, `other` or
 * `server <keys>`. Null when hostBytes is null or the sample lists no process of the role.
 */
export const roleBytes = (data, isRole) => {
  const idle = healthyIdle(data)
  if (hostBytes(data) === null || !Array.isArray(idle.procs)) return null
  const field = typeof idle.privateBytes === 'number' ? 'pb' : 'ws'
  const roleOf = new Map(idle.procs.map(p => [p?.pid, p?.role]))
  const procs = idle.procs.filter(p => typeof p?.role === 'string' && isRole(p.role))
  if (procs.length === 0) return null
  return {
    bytes: procs.reduce((sum, p) => sum + (p[field] ?? 0), 0),
    copies: procs.filter(p => roleOf.get(p.ppid) !== p.role).length,
  }
}
export const isServer = role => role.startsWith('server ')

/**
 * For the memory turns on Linux: glibc keeps memory that a process freed in its `[heap]`, more or less of it by the order of
 * its allocations, and hosts of one build read at two sizes about 8 MB apart (Ubuntu). A small fixed threshold makes each
 * larger buffer a map of its own, which goes back to the system when freed. So the memory rows do not judge what glibc would
 * keep for a user after a free.
 */
export const MALLOC_ENV = {
  MALLOC_MMAP_THRESHOLD_: '8192',
  MALLOC_TRIM_THRESHOLD_: '8192',
  MALLOC_ARENA_MAX: '2',
}

/**
 * The environment of a memory turn, the same for base and head: the preload scripts/memory-probe.cjs of this checkout, which
 * writes to `log`, and on Linux MALLOC_ENV. The host and the broker inherit both, the stdio servers neither.
 */
export const memoryEnv = (log, platform = process.platform, env = process.env) => ({
  NODE_OPTIONS: [env.NODE_OPTIONS, '--require ' + JSON.stringify(MEMORY_PROBE.replaceAll('\\', '/'))]
    .filter(Boolean)
    .join(' '),
  MEMORY_PROBE_LOG: log,
  ...(platform === 'linux' ? MALLOC_ENV : {}),
})

/** The private MB of each host of the idle sample, in start order (the session number of bench/memory.mjs). */
export const eachHostMb = data =>
  (healthyIdle(data)?.procs ?? [])
    .filter(p => p?.role === 'host')
    .sort((a, b) => a.session - b.session)
    .map(p => Math.round(((p.pb ?? p.ws ?? 0) / MB) * 100) / 100)

/**
 * The lines of the preload, the text of its log, for the processes of the idle sample, each with its role. A line that does
 * not parse (a process that was ended in its write) is left out: the lines explain a sample and never cost it.
 */
export const probeLines = (data, log) => {
  const roles = new Map((healthyIdle(data)?.procs ?? []).map(p => [p.pid, p.role]))
  return log
    .split('\n')
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
    .filter(line => roles.has(line?.pid))
    .map(line => ({ role: roles.get(line.pid), ...line }))
}

const healthyIdle = data => {
  const round = data?.rounds?.find(r => r.count === 6)
  const sessions = round?.sessions
  const expected = data?.meta?.mode === 'fixture' ? ['down'] : []
  const healthy =
    Array.isArray(sessions) &&
    sessions.length === 6 &&
    round.stoppedAt === undefined &&
    sessions.every(
      x =>
        x.ok === true &&
        Array.isArray(x.failed) &&
        x.failed.length === expected.length &&
        expected.every(k => x.failed.includes(k)) &&
        !x.connectTimeout &&
        x.error === undefined,
    )
  // A process with no number counts 0 in the total, so a host or the broker without one would look like a saving.
  return healthy && round.samples?.idle?.unmeasured === 0 ? round.samples.idle : null
}

/**
 * The memory numbers of one build from its turns, each `{ mem, shared }` with a sample
 * `{ mb, hostsMb, hostsEach, serversMb, servers }` (null when lost) of 6 hosts with sharing off and on: `mb`, `hostsMb` and
 * `serversMb` in MB a host, `hostsEach` the MB of each host in start order, `servers` the server copies.
 *
 * The sharing row judges `shareCostMb`, what sharing costs a host, as the sum of three parts over the whole turns:
 * - the shared servers: the median number of copies times the smallest MB of one copy, so a second copy raises it, and the
 *   samples in which a fixture server holds more do not;
 * - the rest beside the hosts and the servers, the broker above all: its median;
 * - the broker link in a host: for each of the 6 start positions the median over turns, and the mean of the 6, with sharing
 *   on minus the same with sharing off. A loss in one host counts, such as in the first host, which starts the broker.
 * A turn without the 6 hosts of both samples and the shared servers is not whole and drops out; `wholeTurns` of `turns` stay.
 * The server processes of the run with sharing off are no part of the cost: their bytes moved the old saving by 1 MB a host
 * between samples of one build (run 47019171814).
 */
export const memoryOf = (turns, minimum = 1) => {
  const mem = turns.map(t => t.mem?.mb).filter(v => typeof v === 'number')
  const shared = turns.map(t => t.shared?.mb).filter(v => typeof v === 'number')
  const whole = turns.filter(
    t =>
      t.mem?.hostsEach?.length === 6 &&
      t.shared?.hostsEach?.length === 6 &&
      typeof t.shared.hostsMb === 'number' &&
      typeof t.shared.serversMb === 'number' &&
      t.shared.servers > 0,
  )
  const link = side => {
    const positions = Array.from({ length: 6 }, (_, i) => median(whole.map(t => t[side].hostsEach[i])))
    return positions.reduce((a, b) => a + b, 0) / 6
  }
  const cost = () =>
    median(whole.map(t => t.shared.servers)) * Math.min(...whole.map(t => t.shared.serversMb / t.shared.servers)) +
    median(whole.map(t => t.shared.mb - t.shared.hostsMb - t.shared.serversMb)) +
    link('shared') -
    link('mem')
  return {
    hostMb: mem.length >= minimum ? median(mem) : null,
    sharedSavingMb: mem.length >= minimum && shared.length >= minimum ? median(mem) - median(shared) : null,
    shareCostMb: whole.length >= minimum ? cost() : null,
    wholeTurns: whole.length,
    turns: turns.length,
  }
}

/**
 * The budgets: a value of head against base. `null` on either side is n/a: a metric that was not measured fails, it never
 * passes silently. `memory: false` (a system with no private memory number, see measuresMemory) leaves out the two memory
 * rows with the reason, and they do not fail.
 */
export const judge = (base, head, { memory = true, differs = [] } = {}) => {
  const rows = []
  const row = (metric, b, h, budget, ok, unit) =>
    rows.push({
      metric,
      base: b,
      head: h,
      budget,
      unit,
      ok: b === null || h === null ? false : ok(b, h),
      na: b === null || h === null,
    })
  const memoryRow = (...args) =>
    memory
      ? row(...args)
      : rows.push({
          metric: args[0],
          base: null,
          head: null,
          budget: args[3],
          unit: args[5],
          ok: true,
          na: false,
          skipped: 'not judged: this system has no private memory number for a process',
        })
  // The start is judged by the median of the paired differences (head minus base of one round), not by the two medians: a slow
  // stretch of the runner hits both builds of a round, so it cancels in the difference. See pairedStart.
  const paired = typeof head.startDiffMs === 'number'
  row(
    'start: tools/list ms (median)',
    base.startMs,
    head.startMs,
    '+10% or +50 ms' + (paired ? ', judged on the median of ' + head.startPairs + ' paired differences' : ''),
    (b, h) => (paired ? head.startDiffMs : h - b) <= Math.max(b * 0.1, 50),
    'ms',
  )
  // The columns show the medians of each build, the verdict is on the paired median: say so in the result cell.
  if (paired && head.startDiffMs !== null)
    rows.at(-1).note = 'paired ' + (head.startDiffMs >= 0 ? '+' : '') + head.startDiffMs.toFixed(1) + ' ms'
  // What Skills cost a person: the head build on `auto` with 20 hint files, Skills on against TOOLSCRIPT_SKILLS=0, from the spawn to
  // the `server/discover` reply. Both columns are the head build; the verdict is on the paired median, as for the start.
  const skillsPaired = typeof head.skillsDiffMs === 'number'
  row(
    'skills start: server/discover ms (auto, 20 hint files; off, on)',
    head.skillsOffMs ?? null,
    head.skillsOnMs ?? null,
    '+10% or +50 ms' + (skillsPaired ? ', judged on the median of ' + head.skillsPairs + ' paired differences' : ''),
    (b, h) => (skillsPaired ? head.skillsDiffMs : h - b) <= Math.max(b * 0.1, 50),
    'ms',
  )
  if (skillsPaired)
    rows.at(-1).note = 'paired ' + (head.skillsDiffMs >= 0 ? '+' : '') + head.skillsDiffMs.toFixed(1) + ' ms'
  memoryRow(
    'host memory MB (6 hosts, private memory a host)',
    base.hostMb,
    head.hostMb,
    '+10 MB',
    (b, h) => h <= b + 10,
    'MB',
  )
  // The cost of sharing a host, not the saving: see memoryOf. The saving itself goes in the result cell.
  memoryRow(
    'sharing: MB a host for the broker, the shared servers and the links',
    base.shareCostMb,
    head.shareCostMb,
    '+0.5 MB',
    (b, h) => h <= b + 0.5,
    'MB',
  )
  if (memory && rows.at(-1).na)
    rows.at(-1).why =
      'whole turns: base ' + base.wholeTurns + ' of ' + base.turns + ', head ' + head.wholeTurns + ' of ' + head.turns
  if (memory && typeof base.sharedSavingMb === 'number' && typeof head.sharedSavingMb === 'number')
    rows.at(-1).note =
      'saves ' + base.sharedSavingMb.toFixed(1) + ' and ' + head.sharedSavingMb.toFixed(1) + ' MB a host'
  // A "0 on legacy" byte row may be listed in baseline.differs with a cap: it passes while base < head <= max.
  const legacyBytes = (metric, b, h) => {
    row(metric, b, h, '0 on legacy', (x, y) => y <= x, 'bytes')
    const entry = differs.find(d => d.row === metric)
    const r = rows.at(-1)
    if (entry === undefined || r.na) return
    if (h > entry.max) r.ok = false
    else if (h <= b) Object.assign(r, { ok: false, stale: true })
    else Object.assign(r, { ok: true, differs: entry.reason + ', PR ' + entry.pr })
  }
  legacyBytes('tools/list bytes', base.listBytes, head.listBytes)
  legacyBytes('instructions bytes', base.instructionBytes, head.instructionBytes)
  legacyBytes('search_tools bytes', base.searchBytes, head.searchBytes)
  row('npm pack size bytes', base.packBytes, head.packBytes, '+25%', (b, h) => h <= b * 1.25, 'bytes')
  row('dist/host/main.js bytes', base.mainBytes, head.mainBytes, '+25%', (b, h) => h <= b * 1.25, 'bytes')
  return rows
}

export const renderBaseline = rows => {
  const show = (v, unit) =>
    v === null ? 'n/a' : unit === 'hash' ? v.slice(0, 12) : unit === 'bytes' ? String(Math.round(v)) : v.toFixed(1)
  return [
    '### baseline: head against base',
    '',
    '| metric | base | head | budget | result |',
    '|---|---|---|---|---|',
    ...rows.map(
      r =>
        '| ' +
        [
          r.metric,
          show(r.base, r.unit),
          show(r.head, r.unit),
          r.budget,
          r.skipped
            ? r.skipped
            : r.na
              ? 'FAIL (not measured' + (r.why ? ': ' + r.why : '') + ')'
              : r.stale
                ? 'FAIL (listed in baseline.differs but equal: the list is stale)'
                : r.differs !== undefined
                  ? 'differs (expected: ' + r.differs + ')'
                  : (r.ok ? (r.unit === 'hash' ? 'equal' : 'pass') : 'FAIL') + (r.note ? ' (' + r.note + ')' : ''),
        ].join(' | ') +
        ' |',
    ),
    '',
    'Tokens and cost need a Claude login and stay on the laptop: the three byte rows are the free proxy.',
  ].join('\n')
}

/** The end of the baseline (a performance.now() time): each call below has at most 300 s, and none starts after it. */
let baselineEnd = Infinity

const runNode = (args, cwd, env = {}) => {
  const left = baselineEnd - performance.now()
  if (left <= 0) return { stdout: '', status: null }
  return spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: Math.min(300_000, left),
    windowsHide: true,
    maxBuffer: 64 * MB,
  })
}

/** The rounds of the start measurement: one start of each build, base first in the odd rounds and head first in the even ones. */
export const START_PAIRS = 30
const MIN_PAIRS = 10

/**
 * The start numbers of the rounds, `pairs` being [base ms, head ms] of each round: the median of each build and the median of
 * the differences. Null with fewer than MIN_PAIRS rounds, so the start row fails as not measured.
 *
 * Why this and not two medians of consecutive starts: a runner is slow in stretches (a neighbour on the host, a cache). The same
 * code gave head 156 against base 214 in one run and 258.5 against 189.5 in the next on macOS, which fails the +50 ms budget for
 * no change. In a simulation with such stretches (a shared offset that changes at random, spikes on single starts) the old
 * design (2 turns of 10 starts for each build) failed an unchanged build in 14% of runs, and this one (30 interleaved rounds)
 * in under 0.1%, while a build that is 60 ms slower fails 87% and one that is 80 ms slower 100% of the time.
 */
export const pairedStart = pairs => {
  const good = pairs.filter(p => Array.isArray(p) && p.every(v => typeof v === 'number' && Number.isFinite(v)))
  if (good.length < MIN_PAIRS) return { startMs: null, headStartMs: null, startDiffMs: null, startPairs: good.length }
  return {
    startMs: median(good.map(p => p[0])),
    headStartMs: median(good.map(p => p[1])),
    startDiffMs: median(good.map(p => p[1] - p[0])),
    startPairs: good.length,
  }
}

/**
 * The median tools/list time of `runs` starts of the build in `dir`, from the output of scripts/start-time.mjs. Both builds run
 * the script of `harness` (head), with `--main` for the build, so a change of the script is never read as a change of the product.
 */
const startMs = (dir, runs, harness) => {
  const r = runNode(
    [
      path.join(harness, 'scripts', 'start-time.mjs'),
      '--runs',
      String(runs),
      '--main',
      path.join(dir, 'dist', 'host', 'main.js'),
    ],
    harness,
  )
  const m = /tools\/list: median (\d+) ms/.exec(r.stdout ?? '')
  return m === null ? null : Number(m[1])
}

/** Rounds of the Skills start row: one start with Skills on and one with TOOLSCRIPT_SKILLS=0, 20 hint files, on the head build. */
export const SKILLS_PAIRS = 20

/**
 * One start of the build in `dir` on `auto`, from the spawn to the `server/discover` reply, with 20 hint files of about 2 KB that
 * name the server (scripts/skills-start.mjs). Null when it failed, or when the answer had no Skills with them on.
 */
const skillsMs = (dir, skills, harness) => {
  const r = runNode(
    [
      path.join(harness, 'scripts', 'skills-start.mjs'),
      '--main',
      path.join(dir, 'dist', 'host', 'main.js'),
      '--skills',
      skills ? '1' : '0',
    ],
    harness,
  )
  const m = /discover: (\d+) ms/.exec(r.stdout ?? '')
  return r.status === 0 && m !== null ? Number(m[1]) : null
}

/**
 * Private memory of each host at 6 hosts idle, in MB, from bench/memory.mjs: `mb` for every process of the round, `serversMb`
 * for its server processes and `hostsMb` for its host processes (each null when the sample lists none), all divided by the 6
 * hosts, `hostsEach` for each host and `probe`, the lines of the preload (memoryEnv). Null when the run lost the number.
 * The sample is taken 30 s after the last session connected: V8's memory reducer shrinks each process's heap 8 to 17 s
 * after its start, and whether a host had its early full GC before then moved a 1 s sample by about 2 MB of committed heap
 * (1.1.1 gate).
 */
const hostMb = (dir, share, tmp) => {
  const file = path.join(tmp, 'mem-' + Math.random().toString(36).slice(2) + '.json')
  runNode([path.join(dir, 'bench', 'memory.mjs'), '--counts', '6', '--idle', '30', '--json', file], dir, {
    TOOLSCRIPT_SHARE: share ? '1' : '',
    ...memoryEnv(file + '.probe'),
  })
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const total = hostBytes(data)
    if (total === null) return null
    const servers = roleBytes(data, isServer)
    const hosts = roleBytes(data, r => r === 'host')
    const mb = role => (role === null ? null : role.bytes / 6 / MB)
    const out = { mb: total / 6 / MB, serversMb: mb(servers), servers: servers?.copies ?? 0, hostsMb: mb(hosts) }
    const log = fs.existsSync(file + '.probe') ? fs.readFileSync(file + '.probe', 'utf8') : ''
    return { ...out, hostsEach: eachHostMb(data), probe: probeLines(data, log) }
  } catch {
    return null
  }
}

const NO_TEXT = { instructionBytes: null, listBytes: null, searchBytes: null }

/**
 * The bytes of the three replies, each null when its reply is not a real one: no instructions string, no tool in the list, an
 * RPC error, an isError result or no text in the search result. A broken reply is a failed row, never a small number.
 */
export const checkedBytes = (init, list, search) => {
  const bytes = value => Buffer.byteLength(JSON.stringify(value))
  const searchOk =
    !search?.error && search?.result?.isError !== true && typeof search?.result?.content?.[0]?.text === 'string'
  return {
    instructionBytes:
      !init?.error && typeof init?.result?.instructions === 'string' ? bytes(init.result.instructions) : null,
    listBytes:
      !list?.error && Array.isArray(list?.result?.tools) && list.result.tools.length > 0 ? bytes(list.result) : null,
    searchBytes: searchOk ? bytes(search.result) : null,
  }
}

/** The bytes the model pays for: the instructions, tools/list and a search_tools result, on the bench fake server. */
export const textBytes = async dir =>
  withHost(
    dir,
    { mcpServers: { bench1: { command: process.execPath, args: [path.join(dir, 'bench', 'fake-server.mjs')] } } },
    {},
    async (ask, _raw, notify) => checkedBytes(...(await openSession(ask, notify))),
  )

/**
 * One host of the build in `dir` over stdio with a temp HOME, USERPROFILE and APPDATA (never the real ones), the config
 * `config` (an object) and `extra` added to the environment. `use(ask, askRaw)` talks to it: `ask` rejects on an RPC error,
 * `askRaw` gives the message whatever it holds. The host and the temp folder go in a `finally`.
 */
const withHost = async (dir, config, extra, use) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-host-'))
  const file = path.join(tmp, 'config.json')
  fs.writeFileSync(file, JSON.stringify(config))
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]
  const child = spawn(process.execPath, [path.join(dir, 'dist', 'host', 'main.js'), '--config', file], {
    env: { ...env, HOME: tmp, USERPROFILE: tmp, APPDATA: path.join(tmp, 'AppData', 'Roaming'), ...extra },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  let buffer = ''
  const waiting = new Map()
  child.stdout.on('data', d => {
    buffer += d
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      try {
        const msg = JSON.parse(line)
        waiting.get(msg.id)?.(msg)
      } catch {}
    }
  })
  let id = 0
  const askRaw = (method, params) =>
    new Promise((resolve, reject) => {
      const mine = ++id
      const timer = setTimeout(() => reject(new Error(method + ' timed out')), 60_000)
      waiting.set(mine, msg => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n')
    })
  const ask = async (method, params) => {
    const msg = await askRaw(method, params)
    if (msg.error) throw new Error(method + ' returned an error')
    return msg
  }
  const notify = method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
  try {
    return await use(ask, askRaw, notify)
  } finally {
    child.stdin.end()
    await endTree(child)
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** The opening of a session as a client of 2025-06-18 makes it: initialize, initialized, tools/list, an empty search_tools. */
const openSession = async (ask, notify = () => {}) => {
  const init = await ask('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stress', version: '0' },
  })
  // `ask` has no notify of its own: the host reads the line from the same pipe.
  notify('notifications/initialized')
  const list = await ask('tools/list', {})
  const search = await ask('tools/call', { name: 'search_tools', arguments: { query: '' } })
  return [init, list, search]
}

// ---------------------------------------------------------------------------------------------------------------
// The upgrade gate (R1): the SHA-256 of what a client reads, equal for base and head

export const sha256 = text => createHash('sha256').update(text).digest('hex')

/** The `initialize` result with the version of the toolscript server masked. It hides nothing else. */
export const maskVersion = result =>
  result !== null && typeof result === 'object' && result.serverInfo !== null && typeof result.serverInfo === 'object'
    ? { ...result, serverInfo: { ...result.serverInfo, version: '<version>' } }
    : result

export const HASH_WHAT = ['initialize', 'tools/list', 'instructions', 'search_tools']
export const HASH_CONFIGS = ['empty', 'demo', 'bench']
/** `legacy`: TOOLSCRIPT_PROTOCOL=legacy in the environment of both builds. `unset`: the variable is not set. */
export const HASH_MODES = ['legacy', 'unset']
export const hashMetric = (what, config, mode) => `${what} sha256 (${config} config, protocol ${mode})`
export const PROBE_METRICS = ['probe server/discover answer sha256 (legacy)', 'probe session after it works (legacy)']
export const BROKER_METRIC = 'dist/host/broker.js sha256'
const PINNED_METRICS = new Set([
  BROKER_METRIC,
  ...HASH_CONFIGS.flatMap(config => HASH_MODES.map(mode => hashMetric('tools/list', config, mode))),
])
/** Every row of the hash part of the baseline, in print order. A row that was not measured fails. */
export const HASH_METRICS = [
  ...HASH_CONFIGS.flatMap(config => HASH_MODES.flatMap(mode => HASH_WHAT.map(what => hashMetric(what, config, mode)))),
  ...PROBE_METRICS,
  BROKER_METRIC,
]

/**
 * The four hashes of one session: the masked `initialize` result, the `tools/list` result, the instructions string and the
 * empty-query `search_tools` result. Each is null when its reply is not a real one (an RPC error, an isError result, no text,
 * no tool), so a broken reply is a failed row and never an equal pair of nulls.
 */
export const replyHashes = (init, list, search) => {
  const searchOk =
    !search?.error && search?.result?.isError !== true && typeof search?.result?.content?.[0]?.text === 'string'
  const initOk = !init?.error && init?.result?.serverInfo !== undefined
  return {
    initialize: initOk ? sha256(JSON.stringify(maskVersion(init.result))) : null,
    'tools/list':
      !list?.error && Array.isArray(list?.result?.tools) && list.result.tools.length > 0
        ? sha256(JSON.stringify(list.result))
        : null,
    instructions:
      !init?.error && typeof init?.result?.instructions === 'string' ? sha256(init.result.instructions) : null,
    search_tools: searchOk ? sha256(JSON.stringify(search.result)) : null,
  }
}

/**
 * The rows of the hash metrics. `base` and `head` map a metric to a hash or null. `differs` is the list of rows that may
 * differ on purpose: a differing row in it passes and says why, an equal row in it fails (the list is stale), and any other
 * row passes only when equal. A null is a failed row.
 */
export const judgeHashes = (base, head, differs = []) => {
  const listed = new Map(differs.map(d => [d.row, d]))
  return HASH_METRICS.map(metric => {
    const b = base?.[metric] ?? null
    const h = head?.[metric] ?? null
    const row = { metric, base: b, head: h, budget: 'equal', unit: 'hash', na: b === null || h === null }
    if (row.na) return { ...row, ok: false }
    const entry = listed.get(metric)
    // Apply a pinned change only to its exact base. Once the release becomes the base, require equality again.
    if (
      !entry ||
      (PINNED_METRICS.has(metric) &&
        (entry.fromSha256 === undefined || entry.toSha256 === undefined || b !== entry.fromSha256))
    )
      return { ...row, ok: b === h }
    if (entry.toSha256 !== undefined && h !== entry.toSha256)
      return { ...row, ok: false, note: 'expected ' + entry.toSha256.slice(0, 12) }
    if (b === h) return { ...row, ok: false, stale: true }
    return { ...row, ok: true, differs: `${entry.reason}, PR ${entry.pr}` }
  })
}

/** The three byte rows with a budget of 0 on legacy: a `baseline.differs` entry for one of them needs a cap `max`. */
export const BYTE_METRICS = ['tools/list bytes', 'instructions bytes', 'search_tools bytes']

/** The `baseline.differs` list of the targets file, checked: each row names a known metric, a reason and a PR number; a byte row also a `max`, a hash row none. */
export const parseDiffers = config => {
  const list = config?.baseline?.differs ?? []
  if (!Array.isArray(list)) throw new Error('baseline.differs must be a list')
  const seen = new Set()
  for (const d of list) {
    if (seen.has(d?.row)) throw new Error('baseline.differs names a row twice: ' + d.row)
    seen.add(d?.row)
    if (!HASH_METRICS.includes(d?.row) && !BYTE_METRICS.includes(d?.row))
      throw new Error('baseline.differs names no row: ' + JSON.stringify(d?.row))
    if (typeof d.reason !== 'string' || d.reason.trim() === '')
      throw new Error('baseline.differs needs a reason: ' + d.row)
    if (!Number.isInteger(d.pr) || d.pr < 1) throw new Error('baseline.differs needs a PR number: ' + d.row)
    if (PINNED_METRICS.has(d.row) || d.fromSha256 !== undefined || d.toSha256 !== undefined) {
      const valid = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
      if (!PINNED_METRICS.has(d.row) || !valid(d.fromSha256) || !valid(d.toSha256) || d.fromSha256 === d.toSha256)
        throw new Error('baseline.differs needs two distinct broker hashes or tools/list hashes: ' + d.row)
    }
    if (BYTE_METRICS.includes(d.row)) {
      if (!Number.isInteger(d.max) || d.max < 1)
        throw new Error('baseline.differs needs an integer max of 1 or more: ' + d.row)
    } else if (d.max !== undefined) throw new Error('baseline.differs takes max on a byte row only: ' + d.row)
  }
  return list
}

/** The configs of the hash rows. Both builds get the same server files, those of the head. */
const hashConfig = (name, harness) =>
  name === 'empty'
    ? { mcpServers: {} }
    : name === 'demo'
      ? { mcpServers: { demo: { command: process.execPath, args: [path.join(harness, 'demo', 'server.mjs')] } } }
      : {
          mcpServers: { bench1: { command: process.execPath, args: [path.join(harness, 'bench', 'fake-server.mjs')] } },
        }

/**
 * The probe of a build with TOOLSCRIPT_PROTOCOL=legacy: `server/discover` as the first message, then `initialize` and
 * `tools/list`. The hash of the code and message of the answer to the probe, and whether the session after it works.
 */
const probe = (dir, harness) =>
  withHost(dir, hashConfig('empty', harness), { TOOLSCRIPT_PROTOCOL: 'legacy' }, async (_ask, askRaw, notify) => {
    const first = await askRaw('server/discover', {})
    const init = await askRaw('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'stress', version: '0' },
    })
    notify('notifications/initialized')
    const list = await askRaw('tools/list', {})
    const works = !init.error && init.result?.serverInfo !== undefined && Array.isArray(list.result?.tools)
    return {
      [PROBE_METRICS[0]]: sha256(
        first.error
          ? JSON.stringify({ code: first.error.code, message: first.error.message })
          : 'result ' + JSON.stringify(first.result),
      ),
      [PROBE_METRICS[1]]: works && list.result.tools.length > 0 ? sha256('works') : null,
    }
  })

/** The hash of one file, or null. */
const fileHash = file => {
  try {
    return sha256(fs.readFileSync(file))
  } catch {
    return null
  }
}

/** Every hash metric of the build in `dir`. A session that fails or comes after the deadline leaves its rows null. */
export const collectHashes = async (dir, harness) => {
  const out = {}
  const left = () => baselineEnd - performance.now() > 0
  for (const config of HASH_CONFIGS)
    for (const mode of HASH_MODES) {
      const got = left()
        ? await withHost(
            dir,
            hashConfig(config, harness),
            mode === 'legacy' ? { TOOLSCRIPT_PROTOCOL: 'legacy' } : {},
            async (ask, _raw, notify) => replyHashes(...(await openSession(ask, notify))),
          ).catch(() => ({}))
        : {}
      for (const what of HASH_WHAT) out[hashMetric(what, config, mode)] = got[what] ?? null
    }
  if (left()) Object.assign(out, await probe(dir, harness).catch(() => ({})))
  out[BROKER_METRIC] = fileHash(path.join(dir, 'dist', 'host', 'broker.js'))
  return out
}

const packBytes = dir => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const r = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 64 * MB,
  })
  try {
    return JSON.parse(r.stdout)[0].size
  } catch {
    return null
  }
}

// On Linux, three turns per build for the same runtime differed by 0.68 MB a host (run 48954373842).
// Give each build four turns first and four second. Fix the sample count before measuring and require six whole
// turns for the median. Windows has five turns and needs four: with three, resampling failed an unchanged build in up to
// 19% of runs. macOS has no private memory number, so it takes no memory turn. The 30 s idle time and the 0.5 MB sharing
// budget stay the same.
export const memoryPlan = platform => {
  if (!measuresMemory(platform)) return { order: [], minimum: 1 }
  return platform === 'linux'
    ? { order: Array.from({ length: 4 }, () => ['base', 'head', 'head', 'base']).flat(), minimum: 6 }
    : { order: Array.from({ length: 5 }, (_, i) => (i % 2 ? ['head', 'base'] : ['base', 'head'])).flat(), minimum: 4 }
}

/** The metrics of one build, with its memory turns already taken. */
const gather = (turns, dir, tmp, minimum) => ({
  ...memoryOf(turns, minimum),
  memoryTurns: turns,
  mainBytes: fs.statSync(path.join(dir, 'dist', 'host', 'main.js')).size,
  packBytes: packBytes(dir),
  tmp,
})

/** `deadline`: a performance.now() time after which no measurement starts. What it leaves out is n/a, so the row fails. */
export const baseline = async (baseDir, headDir, out, deadline = Infinity, differs = []) => {
  baselineEnd = deadline
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-baseline-'))
  const turns = { base: [], head: [] }
  const dirs = { base: baseDir, head: headDir }
  // One start of each build in a round, the order swapped every round: the noise of the runner hits both builds of a round.
  const startPairs = []
  for (let i = 0; i < START_PAIRS; i++) {
    const order = i % 2 === 0 ? ['base', 'head'] : ['head', 'base']
    const got = {}
    for (const turn of order) got[turn] = startMs(dirs[turn], 1, dirs.head)
    startPairs.push([got.base, got.head])
  }
  // The same, for the cost of Skills on the head build: [Skills off, Skills on] in each round, the order swapped every round.
  const skillsRounds = []
  for (let i = 0; i < SKILLS_PAIRS; i++) {
    const got = {}
    for (const on of i % 2 === 0 ? [false, true] : [true, false]) got[on] = skillsMs(dirs.head, on, dirs.head)
    skillsRounds.push([got.false, got.true])
  }
  // A turn keeps its pair of samples, which the sharing row compares (memoryOf).
  const { order, minimum } = memoryPlan(process.platform)
  for (const turn of order)
    turns[turn].push({ mem: hostMb(dirs[turn], false, tmp), shared: hostMb(dirs[turn], true, tmp) })
  const start = pairedStart(startPairs)
  const result = {}
  for (const key of ['base', 'head']) {
    const g = gather(turns[key], dirs[key], tmp, minimum)
    result[key] = { ...g, ...(await textBytes(dirs[key]).catch(() => NO_TEXT)) }
    result[key].startMs = key === 'base' ? start.startMs : start.headStartMs
    result[key].hashes = await collectHashes(dirs[key], dirs.head)
  }
  result.head.startDiffMs = start.startDiffMs
  result.head.startPairs = start.startPairs
  const skills = pairedStart(skillsRounds)
  result.head.skillsOffMs = skills.startMs
  result.head.skillsOnMs = skills.headStartMs
  result.head.skillsDiffMs = skills.startDiffMs
  result.head.skillsPairs = skills.startPairs
  result.skillsRounds = skillsRounds
  result.startPairs = startPairs
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  baselineEnd = Infinity
  const rows = [
    ...judge(result.base, result.head, { memory: measuresMemory(process.platform), differs }),
    ...judgeHashes(result.base.hashes, result.head.hashes, differs),
  ]
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'baseline.json'), JSON.stringify({ result, rows }, null, 2))
  return rows
}

// ---------------------------------------------------------------------------------------------------------------
// plan: which jobs a run of stress.yml makes

export const SYSTEMS = ['ubuntu-latest', 'macos-latest', 'windows-latest']
/** The Node versions of a profile: the two of test.yml for flakes and one, Node 24 for the others. */
const NODES = { flakes: ['22.13', '24'], one: ['24'], cpu1: ['24'], load: ['24'], bench: ['24'], baseline: ['24'] }
const PROFILES = ['flakes', 'load', 'cpu1', 'bench', 'baseline', 'one']
const SAFE_TARGET = /^[A-Za-z0-9_][A-Za-z0-9_./*-]*$/
const COUNT_MAX = 5000
const SAFE_REF = /^[A-Za-z0-9._/-]+$/

/**
 * The jobs of one run. `event` is the name of the GitHub event, `inputs` the inputs of a dispatch (profile, target, pattern,
 * count, os, node, base), `branch` the stress.json of a stress/** branch. A schedule is flakes and baseline. cpu1 has no macOS
 * job: macOS has no way to limit a job to one CPU. At most 3 macOS jobs run for one event (flakes 2, baseline 1), under the
 * unverified macOS limit of GitHub, which is taken as 5. `tags` is [{ name, sha }] (or a function that gives it, called only when
 * the default base is needed) and `head` the commit of the run. The base is { ref, sha?, explicit } or null when no baseline job
 * runs: an explicit ref is kept as given (even main or the head, for a diagnostic), an empty base of a dispatch and a schedule is
 * the newest release tag whose commit is not the head, and a push to stress/** compares with main. `sha` is known only for a tag.
 */
export const planOf = ({ event, inputs = {}, branch = {}, tags, head }) => {
  const source = event === 'push' ? { profile: 'flakes', ...branch } : inputs
  const profiles = event === 'schedule' ? ['flakes', 'baseline'] : [source.profile || 'flakes']
  for (const p of profiles)
    if (!PROFILES.includes(p)) throw new Error('no profile ' + p + ': one of ' + PROFILES.join(', '))
  const os = source.os || 'all'
  if (os !== 'all' && !SYSTEMS.includes(os)) throw new Error('os is all or one of ' + SYSTEMS.join(', '))
  const node = source.node || 'default'
  if (!['default', '22.13', '24'].includes(node)) throw new Error('node is default, 22.13 or 24')
  const stress = []
  const baseline = []
  for (const profile of profiles) {
    const systems = (profile === 'cpu1' ? ['ubuntu-latest', 'windows-latest'] : SYSTEMS).filter(
      s => os === 'all' || s === os,
    )
    const nodes = node === 'default' ? NODES[profile] : [node]
    for (const runner of systems)
      for (const version of nodes) {
        const job = { profile, os: runner, node: version, name: profile + ' ' + runner + ' node ' + version }
        if (profile === 'baseline') baseline.push(job)
        else if (profile === 'one') {
          const target = String(source.target ?? '')
          if (!SAFE_TARGET.test(target) || target.includes('..'))
            throw new Error('target is a path of this repository: letters, digits and . _ / * -')
          const count = Number(source.count || 100)
          if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX)
            throw new Error('count is a whole number from 1 to ' + COUNT_MAX)
          stress.push({ ...job, target, pattern: String(source.pattern ?? ''), count: String(count) })
        } else stress.push({ ...job, target: '', pattern: '', count: '' })
      }
  }
  // The base goes to $GITHUB_OUTPUT: a ref has no newline, no leading dash and no `..`, so no line of output can be forged.
  // The weekly run and an empty base compare with the newest release, not with main: main against main shows nothing.
  const given = event === 'schedule' ? '' : String(source.base ?? '')
  if (given !== '' && (!SAFE_REF.test(given) || given.startsWith('-') || given.includes('..')))
    throw new Error('base is a ref: letters, digits and . _ / -')
  let base = null
  if (baseline.length > 0) {
    if (given !== '') base = { ref: given, explicit: true }
    else if (event === 'push') base = { ref: 'main', explicit: false }
    else {
      const tag = defaultBase(typeof tags === 'function' ? tags() : (tags ?? []), head)
      base = { ref: tag.name, sha: tag.sha, explicit: false }
    }
  }
  const mac = [...stress, ...baseline].filter(j => j.os === 'macos-latest').length
  if (mac > 3) throw new Error('more than 3 macOS jobs: ' + mac)
  return { stress, baseline, profiles, base }
}

/** The stable tags of a checkout as [{ name, sha }] with peeled commits. `git(args)` gives the trimmed output of git, or null. */
export const stableTags = git =>
  (git(['tag', '--list', 'v*']) ?? '')
    .split('\n')
    .map(name => name.trim())
    .filter(name => /^v\d+\.\d+\.\d+$/.test(name))
    .flatMap(name => {
      const sha = git(['rev-parse', '--verify', '--quiet', 'refs/tags/' + name + '^{commit}'])
      return sha ? [{ name, sha }] : []
    })

/**
 * The default base: the newest stable tag (vX.Y.Z, no prerelease, nothing like `latest`) whose commit is not the head, so a run
 * on a release commit compares with the release before it and never with itself. `tags` is [{ name, sha }] with peeled commits.
 */
export const defaultBase = (tags, head) => {
  const [newest] = tags
    .filter(t => /^v\d+\.\d+\.\d+$/.test(t.name) && t.sha !== head)
    .sort((a, b) => {
      const x = a.name.slice(1).split('.').map(Number)
      const y = b.name.slice(1).split('.').map(Number)
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]
    })
  if (!newest) throw new Error('no release tag vX.Y.Z at another commit than the head to compare with: pass base')
  return newest
}

/**
 * The plan with its base as a commit. `commitOf` gives the 40-hex commit of a ref or null. A 40-hex ref passes through, a ref that
 * does not resolve fails with its name, and a tag of the default keeps the commit that the tag list gave.
 */
export const resolvePlan = (plan, commitOf) => {
  if (plan.base === null || plan.base.sha) return plan
  const sha = /^[0-9a-f]{40}$/.test(plan.base.ref) ? plan.base.ref : commitOf(plan.base.ref)
  if (!sha) throw new Error('base ' + plan.base.ref + ' does not resolve to a commit')
  return { ...plan, base: { ...plan.base, sha } }
}

/** The workflow warning for an explicit base that is the head itself (allowed for a diagnostic, never a release comparison), or null. */
export const selfComparison = (plan, head) =>
  plan.base?.sha && plan.base.sha === head
    ? '::warning::base ' +
      plan.base.ref +
      ' is the head commit ' +
      head +
      ': this baseline compares the commit with itself'
    : null

/** The plan.json of the artifact stress-plan: what a later reader needs to know about the base without reading a log. */
export const planJson = (plan, { event, head }) => ({
  v: 1,
  event,
  head,
  profiles: plan.profiles,
  baseline: plan.base && { ref: plan.base.ref, sha: plan.base.sha, explicit: plan.base.explicit },
})

/** The lines for $GITHUB_OUTPUT of a plan. */
export const planOutputs = plan =>
  [
    'stress=' + JSON.stringify({ include: plan.stress }),
    'has_stress=' + String(plan.stress.length > 0),
    'baseline=' + JSON.stringify({ include: plan.baseline }),
    'has_baseline=' + String(plan.baseline.length > 0),
    'base=' + (plan.base?.sha ?? ''),
    'base_ref=' + (plan.base?.ref ?? ''),
  ].join('\n')

// ---------------------------------------------------------------------------------------------------------------
// The command line

const publish = text => {
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n')
}

const main = async () => {
  const [command, ...rest] = process.argv.slice(2)
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      target: { type: 'string' },
      pattern: { type: 'string' },
      count: { type: 'string' },
      box: { type: 'string' },
      timeout: { type: 'string' },
      out: { type: 'string', default: 'stress-out' },
      config: { type: 'string', default: path.join(ROOT, 'tests', 'stress.json') },
      kind: { type: 'string' },
      only: { type: 'string' },
      base: { type: 'string' },
      'plan-json': { type: 'string' },
      head: { type: 'string' },
      'seed-base': { type: 'string', default: '0' },
      deadline: { type: 'string' },
    },
  })
  const label = process.env.STRESS_LABEL ?? os.type() + ' node ' + process.versions.node
  const minutes = values.deadline === undefined ? undefined : Number(values.deadline)
  if (minutes !== undefined && !(minutes > 0)) throw new Error('--deadline is a number of minutes above 0')
  const options = {
    out: values.out,
    seedBase: Number(values['seed-base']),
    deadline: minutes === undefined ? undefined : performance.now() + minutes * 60000,
  }
  if (command === 'run') {
    if (values.target === undefined) throw new Error('run needs --target')
    const entry = {
      target: values.target,
      pattern: values.pattern,
      count: Number(values.count ?? 1),
      kind: values.kind,
      ...(values.box && { box: Number(values.box) }),
      ...(values.timeout && { timeout: Number(values.timeout) }),
      ...(positionals.length > 0 && { args: positionals }),
    }
    const results = [await runTarget(entry, options)]
    publish(renderSummary('stress: ' + label, results))
    process.exit(anyFailed(results) ? 1 : 0)
  }
  if (command === 'profile') {
    const name = positionals[0]
    const entries = profileOf(JSON.parse(fs.readFileSync(values.config, 'utf8')), name).filter(
      e => values.only === undefined || e.target.includes(values.only),
    )
    if (entries.length === 0) throw new Error('--only ' + values.only + ' matches no target of profile ' + name)
    publish('### stress ' + name + ': ' + label + '\n')
    const results = await runProfile(entries, {
      ...options,
      onResult: result => publish(renderTarget(result).join('\n')),
    })
    publish('\n' + renderTotals(results))
    process.exit(anyFailed(results) ? 1 : 0)
  }
  if (command === 'plan') {
    // The environment of the workflow: the event, the inputs of a dispatch, and the stress.json of a stress/** branch.
    const env = process.env
    let branch = {}
    try {
      branch = JSON.parse(fs.readFileSync(path.join(ROOT, 'stress.json'), 'utf8'))
    } catch {}
    const inputs = Object.fromEntries(
      ['profile', 'target', 'pattern', 'count', 'os', 'node', 'base'].map(k => [
        k,
        env['INPUT_' + k.toUpperCase()] ?? '',
      ]),
    )
    const event = env.EVENT_NAME ?? 'workflow_dispatch'
    const git = args => {
      const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true })
      return r.status === 0 ? r.stdout.trim() : null
    }
    const commitOf = ref =>
      git(['rev-parse', '--verify', '--quiet', ref + '^{commit}']) ??
      git(['rev-parse', '--verify', '--quiet', 'origin/' + ref + '^{commit}'])
    const head = env.GITHUB_SHA ?? git(['rev-parse', 'HEAD'])
    const tags = () => stableTags(git)
    const plan = resolvePlan(planOf({ event, inputs, branch, tags, head }), commitOf)
    if (values['plan-json']) {
      fs.mkdirSync(path.dirname(path.resolve(values['plan-json'])), { recursive: true })
      fs.writeFileSync(values['plan-json'], JSON.stringify(planJson(plan, { event, head })) + '\n')
    }
    const warning = selfComparison(plan, head)
    if (warning) console.log(warning)
    const text = planOutputs(plan)
    console.log(text)
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, text + '\n')
    process.exit(0)
  }
  if (command === 'baseline') {
    if (!values.base || !values.head) throw new Error('baseline needs --base and --head')
    const differs = parseDiffers(JSON.parse(fs.readFileSync(values.config, 'utf8')))
    const rows = await baseline(
      path.resolve(values.base),
      path.resolve(values.head),
      values.out,
      options.deadline,
      differs,
    )
    publish(renderBaseline(rows))
    process.exit(rows.some(r => !r.ok) ? 1 : 0)
  }
  console.error(
    'usage: node scripts/stress.mjs run --target FILE [--pattern NAME] [--count N] [--box MIN] [--timeout SEC] [--deadline MIN] [--out DIR]\n       node scripts/stress.mjs profile NAME [--config FILE] [--only TEXT] [--deadline MIN] [--out DIR]\n       node scripts/stress.mjs baseline --base DIR --head DIR [--out DIR]',
  )
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  })
}
