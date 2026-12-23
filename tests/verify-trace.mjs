// The table of required cases, the one writer and reader of a verify trace, and the judge (issue #356).
// scripts/verify.mjs and tests/mcp-tasks.e2e.mjs import this file. Node built-ins only.
// A trace line holds no free text: a closed key set for each kind, and every string from a fixed list or fixed-length hex.
import fs from 'node:fs'

export const TRACE_ENV = 'TOOLSCRIPT_VERIFY_TRACE'
export const REAL_TIME_ENV = 'TOOLSCRIPT_TEST_BACKGROUND_REAL_TIME'

const REAL_TIME_TITLE = 'the real 90 s cutoff returns an 88 s exit inline and promotes a 94 s command once'

// `sampling`: the line must carry samplingRequests. `error`: the case expects isError true.
export const CASES = [
  {
    id: 'answer-once',
    mode: 'fast',
    title: 'promotes a live run, polls one stable question, and consumes duplicate answers once',
  },
  {
    id: 'terminal-stable',
    mode: 'fast',
    title: 'a real background exit outlives the run limit and reaches the caller once as a finished command',
    sampling: true,
  },
  {
    id: 'failure-report-once',
    mode: 'fast',
    title: 'Events observes an external failure, verifies it through ToolScript and deduplicates a wire replay',
    sampling: true,
  },
  { id: 'cancel-stops-reads', mode: 'fast', title: 'cancelling the task stops the reads and leaves no result' },
  {
    id: 'refusal-unverified',
    mode: 'fast',
    title: 'the background reader needs its own policy permission',
    error: true,
  },
  {
    id: 'workspace-follow',
    mode: 'fast',
    title: 'a long Workspace task becomes a task that completes with its exit code',
  },
  { id: 'inline-88', mode: 'real-time', title: REAL_TIME_TITLE },
  { id: 'handle-94', mode: 'real-time', title: REAL_TIME_TITLE },
]

export const titleOf = id => {
  const found = CASES.find(c => c.id === id)
  if (!found) throw new Error(`no case ${id}`)
  return found.title
}

// `sampling`: the case saw a sampling request, so the host called a model. It has its own word so that it never reads as `failed`.
export const REASONS = [
  'skipped',
  'unmatched',
  'failed',
  'no-trace',
  'duplicate',
  'invalid-timing',
  'bad-trace',
  'sampling',
]
const METHODS = ['tools/call', 'tasks/get', 'tasks/update', 'tasks/cancel', 'events/poll']
const STEP_STATES = ['none', 'working', 'input_required', 'completed', 'cancelled', 'failed', 'complete', 'task']
const TASK_STATES = ['none', 'working', 'input_required', 'completed', 'cancelled', 'failed']
const COMMANDS = ['passed', 'failed', 'unverified', 'not-finished']
const MODES = ['fast', 'real-time']
const MAX_LINE = 2000
const MAX_STEPS = 8

const isCount = v => Number.isSafeInteger(v) && v >= 0
const oneOf = list => v => list.includes(v)
const hex = length => v => typeof v === 'string' && new RegExp(`^[0-9a-f]{${length}}$`).test(v)
const pattern = re => v => typeof v === 'string' && re.test(v)
const bool = v => typeof v === 'boolean'
const exit = v => v === null || (isCount(v) && v <= 255)
const steps = v =>
  Array.isArray(v) &&
  v.length <= MAX_STEPS &&
  v.every(step => {
    const keys = step !== null && typeof step === 'object' && !Array.isArray(step) ? Object.keys(step).sort() : []
    return (
      keys.join() === 'atMs,method,state' &&
      isCount(step.atMs) &&
      METHODS.includes(step.method) &&
      STEP_STATES.includes(step.state)
    )
  })

const specs = ids => ({
  run: {
    kind: oneOf(['run']),
    schema: v => v === 1,
    suite: oneOf(['tasks']),
    mode: oneOf(MODES),
    commit: hex(40),
    dirty: bool,
    bundle: hex(64),
    runner: hex(64),
    node: pattern(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
    platform: pattern(/^[a-z0-9]{3,10}$/),
    arch: pattern(/^[a-z0-9_]{2,10}$/),
  },
  scenario: {
    kind: oneOf(['scenario']),
    id: oneOf(ids),
    ok: bool,
    reason: oneOf(REASONS),
    elapsedMs: isCount,
    steps,
    task: oneOf(TASK_STATES),
    command: oneOf(COMMANDS),
    exitCode: exit,
    isError: bool,
    starts: isCount,
    exits: isCount,
    reads: isCount,
    commits: isCount,
    reports: isCount,
    samplingRequests: isCount,
  },
  verdict: {
    kind: oneOf(['verdict']),
    ok: bool,
    required: isCount,
    passed: isCount,
    badTrace: isCount,
    reasons: v =>
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.entries(v).every(([id, word]) => ids.includes(id) && REASONS.includes(word)),
  },
})

const ALL_IDS = CASES.map(c => c.id)

// The one check. It throws on anything outside the closed sets and returns the line as a string.
export function lineOf(line, ids = ALL_IDS) {
  if (line === null || typeof line !== 'object' || Array.isArray(line)) throw new TypeError('trace line: not an object')
  const spec = specs(ids)[line.kind]
  if (!spec) throw new TypeError('trace line: unknown kind')
  for (const [key, value] of Object.entries(line)) {
    const accepts = spec[key]
    if (!accepts) throw new TypeError(`trace line: unknown key ${key}`)
    if (!accepts(value)) throw new TypeError(`trace line: bad value for ${key}`)
  }
  if (line.kind === 'scenario' && Array.isArray(line.steps)) {
    let last = 0
    for (const step of line.steps) {
      if (step.atMs < last) throw new TypeError('trace line: steps go back in time')
      last = step.atMs
    }
    if (line.elapsedMs !== undefined && last > line.elapsedMs)
      throw new TypeError('trace line: a step is after elapsedMs')
  }
  const text = JSON.stringify(line)
  if (text.length > MAX_LINE) throw new TypeError('trace line: too long')
  return text
}

// The helper of the test file. It does nothing when the variable is unset, so a plain run writes no trace.
export function trace(id, facts, ids = ALL_IDS) {
  const file = process.env[TRACE_ENV]
  if (!file) return
  fs.appendFileSync(file, lineOf({ kind: 'scenario', id, ok: true, ...facts }, ids) + '\n')
}

export function invalidTiming(id, facts, ids = ALL_IDS) {
  const file = process.env[TRACE_ENV]
  if (!file) return
  fs.appendFileSync(file, lineOf({ kind: 'scenario', id, ok: false, reason: 'invalid-timing', ...facts }, ids) + '\n')
}

// Reads a trace file as untrusted: a line that fails the check, or has the wrong kind, counts in `bad`.
export function readTrace(text, ids = ALL_IDS, kinds = ['scenario']) {
  const lines = []
  let bad = 0
  for (const raw of text.split('\n')) {
    if (raw === '') continue
    try {
      const line = JSON.parse(raw)
      lineOf(line, ids)
      if (!kinds.includes(line.kind)) throw new TypeError('trace line: kind not expected here')
      lines.push(line)
    } catch {
      bad++
    }
  }
  return { lines, bad }
}

// Every string that a valid line can hold is a fixed word, an id of the table or fixed-length hex, so a leak cannot pass
// `lineOf`. This is the second check, on the lines as read back. A path is found as a part of a value. The user name is
// found only as a whole value that is not a fixed word: a user named `ed`, `fail` or `dad` must not turn every run red.
export const VOCABULARY = new Set([
  ...ALL_IDS,
  ...REASONS,
  ...METHODS,
  ...STEP_STATES,
  ...TASK_STATES,
  ...COMMANDS,
  ...MODES,
  'run',
  'scenario',
  'verdict',
  'tasks',
  process.platform,
  process.arch,
  process.versions.node,
])

export function leaks(lines, { paths = [], name = '' } = {}) {
  const where = paths.filter(n => typeof n === 'string' && n !== '')
  const walk = v => {
    if (typeof v === 'string')
      return where.some(n => v.includes(n)) || (name !== '' && v === name && !VOCABULARY.has(v))
    return v !== null && typeof v === 'object' && Object.values(v).some(walk)
  }
  return lines.some(walk)
}

// True when the job was still running at a read that began at or after 90 s from the send of the call, by the order of
// the fixture records. The host counts its 90 s from the receipt, which is never earlier than the send, so a read in this
// window is one that the host took for a read after its cutoff, also when the job started late.
export function runningAtCutoff(records, sent) {
  for (const r of records) {
    if (r.event === 'exit') return false
    if (r.event === 'read' && r.at >= sent + 90_000) return true
  }
  return false
}

// What the first answer of a real-time case means: 'ok' when it is the expected type, 'invalid-timing' when the runner was
// too slow to make the case meaningful (an 88 s job promoted while still running at the cutoff, or a 94 s job answered
// inline with no read in the window), else 'failed', a real bug.
export function cutoffVerdict({ expected, resultType, records, sent }) {
  if (resultType === expected) return 'ok'
  return (expected === 'complete') === runningAtCutoff(records, sent) ? 'invalid-timing' : 'failed'
}

// events: { type: 'test:pass' | 'test:fail', name, nesting, skip, todo }. Returns a word for each required case.
export function judge(required, events, lines) {
  const known = new Set(required.map(c => c.id))
  const stray = lines.filter(line => !known.has(line.id)).length
  const words = {}
  for (const c of required) {
    const found = events.filter(e => e.name === c.title && e.nesting === 0)
    const mine = lines.filter(line => line.id === c.id)
    words[c.id] = wordOf(c, found, mine)
  }
  const reasons = Object.fromEntries(Object.entries(words).filter(([, word]) => word !== 'ok'))
  return { words, reasons, badTrace: stray, ok: stray === 0 && Object.keys(reasons).length === 0 }
}

function wordOf(c, found, mine) {
  if (found.length === 0) return 'unmatched'
  if (found.length > 1) return 'duplicate'
  const [event] = found
  if (event.skip || event.todo) return 'skipped'
  if (mine.some(line => line.reason === 'invalid-timing')) return 'invalid-timing'
  if (event.type !== 'test:pass') return 'failed'
  if (mine.length === 0) return 'no-trace'
  if (mine.length > 1) return 'duplicate'
  const [line] = mine
  if (line.ok !== true) return 'failed'
  if (line.task === 'failed' || (line.isError === true && c.error !== true)) return 'failed'
  if (line.samplingRequests !== undefined && line.samplingRequests !== 0) return 'sampling'
  if (c.sampling === true && line.samplingRequests === undefined) return 'bad-trace'
  return 'ok'
}
