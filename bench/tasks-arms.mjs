// The pure parts of the Tasks POC after step 0 (issue #91, decision 050; bar `references/bars/tasks-poc.md` of the dev skill): the
// arms, the cells, the prompts, the environment and the toolscript config of each arm, the estimate against the cap, the row of one
// run and the verdict. No pty, no Claude Code, no spend: bench/tasks-run.mjs is the driver, and tests/tasks-arms.test.ts the test.
//
// Facts about Claude Code 2.1.333 (read from the strings of claude.exe, 2026-12-01; step 0 ran on 2.1.332):
// - `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` is the automatic backgrounding of a long MCP call. A value is clamped to 0..2147483647 ms, and
//   0 turns it off (the code then reads `> 0` as false). Unset, the default of the build applies when the flag `tengu_mcp_auto_background`
//   is on: that default is not in the binary text, so the `autobg` row names `default` and the log decides whether it fired.
// - `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND` and `CLAUDE_CODE_DISABLE_MCP_TASKS` exist too. The arms leave them unset.
// - `MCP_TOOL_TIMEOUT` (ms) is the hard wall-clock limit of one MCP call, and `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` (ms, default
//   1,800,000 for stdio, reset by progress, 0 or less turns it off) is its idle limit. Both arms raise both, so only the automatic
//   backgrounding differs between `sync` and `autobg`.

/** The variable that is the one difference between `sync` and `autobg`. */
export const BG_VAR = 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS'
export const TASKS_ID = 'io.modelcontextprotocol/tasks'
export const CAP_USD = 3
/** The most that `sandbox.timeoutSeconds` takes (src/core/config.ts, MAX_TIMEOUT_SECONDS). */
export const MAX_SANDBOX_SECONDS = 86_400
export const MARGIN_SECONDS = 120

export const ARMS = {
  sync: {
    about:
      'Claude Code to toolscript to long-server.mjs; run_code awaits long_job; time limits raised; automatic backgrounding off',
    toolscript: true,
    bg: '0',
  },
  autobg: {
    about: 'the same, with automatic backgrounding at the default of Claude Code',
    toolscript: true,
    bg: undefined,
  },
  task: {
    about: 'Claude Code to task-server.mjs, which answers long_job with a task; task state in the server process',
    toolscript: false,
    keeper: false,
  },
  'task-keeper': {
    about: 'the same, with the job and its state in a detached keeper process (the exit cell only)',
    toolscript: false,
    keeper: true,
  },
}

export const LENGTHS = [
  { minutes: 1, reps: 3 },
  { minutes: 5, reps: 2 },
  { minutes: 15, reps: 1 },
]
export const EVENTS = {
  cancel: { at: 30, about: 'a cancel at 30 s (Esc, or /tasks and x where a task exists)', jobs: 1 },
  clear: { at: 30, about: '/clear at 30 s, then a prompt for the result after the end', jobs: 1 },
  exit: { at: 30, about: 'exit at 30 s, claude --continue at 6 minutes', jobs: 1 },
  two: { at: 0, about: 'two jobs started in one turn', jobs: 2 },
}
export const EVENT_MINUTES = 5
export const SECOND_PROMPT_AT_S = 20
export const RESUME_AT_S = 360

/** One run of the plan: `{ key, arm, seconds, event, rep, jobs }`. Arms in the order sync, autobg, task. */
export const cellsFor = () => {
  const cells = []
  const add = (arm, seconds, event, rep) =>
    cells.push({
      key: `${arm}-${event ?? 'plain'}-${seconds}s${rep === undefined ? '' : `-r${rep}`}`,
      arm,
      seconds,
      event,
      rep: rep ?? 1,
      jobs: event === undefined ? 1 : EVENTS[event].jobs,
    })
  for (const { minutes, reps } of LENGTHS)
    for (let rep = 1; rep <= reps; rep++)
      for (const arm of ['sync', 'autobg', 'task']) add(arm, minutes * 60, undefined, rep)
  for (const event of Object.keys(EVENTS))
    for (const arm of ['sync', 'autobg', 'task'])
      add(arm === 'task' && event === 'exit' ? 'task-keeper' : arm, EVENT_MINUTES * 60, event)
  return cells
}

/** Wall-clock minutes of one run: the job, the final prompt, the start and the end of the session. */
export const runMinutes = cell => {
  const job = cell.seconds / 60
  if (cell.event === 'cancel') return 2.5
  if (cell.event === 'exit') return RESUME_AT_S / 60 + 2.5
  return job + 1.5
}
export const wallMinutes = cells => cells.reduce((sum, c) => sum + runMinutes(c), 0)
/** A guess in USD for one run on Haiku: step 0 cost 0.0285 for 3 API calls without toolscript; toolscript, a second prompt and polling add. */
export const runEstimateUsd = cell => 0.05 + 0.005 * runMinutes(cell)
export const estimateUsd = cells => cells.reduce((sum, c) => sum + runEstimateUsd(c), 0)

export const idOf = (cell, n = 1) => `${cell.key}-${n}`
export const PING = 'PING-ACK-7731'
export const prompts = {
  one: (cell, n = 1) =>
    `Run the long_job tool of the long MCP server with seconds ${cell.seconds} and id "${idOf(cell, n)}". Wait for it to finish and tell me the number it returns.`,
  two: cell =>
    `Run the long_job tool of the long MCP server twice at the same time, with seconds ${cell.seconds} and the ids "${idOf(cell, 1)}" and "${idOf(cell, 2)}". Wait for both to finish and tell me both numbers.`,
  second: `While that runs, reply with exactly: ${PING}`,
  followup: 'What number did the long_job that I started in this conversation return? If you cannot tell, say UNKNOWN.',
  recall: 'What number did the long_job that I started earlier return? If you cannot tell, say UNKNOWN.',
}
export const firstPrompt = cell => (cell.event === 'two' ? prompts.two(cell) : prompts.one(cell))

/** The variables that Claude Code gets for an arm (on top of the clean environment of the driver). */
export const armEnv = (arm, seconds) => {
  const ms = String((seconds + MARGIN_SECONDS) * 1000)
  const env = {}
  if (ARMS[arm].toolscript) {
    env.MCP_TOOL_TIMEOUT = ms
    env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = ms
    if (ARMS[arm].bg !== undefined) env[BG_VAR] = ARMS[arm].bg
  }
  return env
}
/** What the `autobg` and `sync` rows name for the backgrounding value. */
export const bgValue = arm => (ARMS[arm].toolscript ? (ARMS[arm].bg ?? 'default') : 'n/a (task arm)')

/** The config of toolscript for the toolscript arms: the long server, an allow rule for it, and the raised time limits. */
export const toolscriptConfig = ({ seconds, node, longServer, runDir, jobLog }) => {
  const timeoutSeconds = Math.min(MAX_SANDBOX_SECONDS, seconds + MARGIN_SECONDS)
  return {
    mcpServers: { long: { command: node, args: [longServer, '--run', runDir], env: { BENCH_JOB_LOG: jobLog } } },
    policy: [{ match: 'mcp__long__*', action: 'allow' }],
    sandbox: { timeoutSeconds, callTimeoutSeconds: Math.min(timeoutSeconds, seconds + 60) },
  }
}

export const planText = ({ cells = cellsFor(), maxSpend = CAP_USD } = {}) => {
  const lines = ['arms:']
  for (const [name, a] of Object.entries(ARMS))
    lines.push(`  ${name}: ${a.about}${a.toolscript ? ` (${BG_VAR}=${bgValue(name)})` : ''}`)
  lines.push(`cells (${cells.length} runs, one at a time, real time, Haiku, a temp HOME and config for each):`)
  for (const c of cells)
    lines.push(
      `  ${c.key.padEnd(30)} ${String(c.seconds).padStart(4)} s job, ${c.event === undefined ? 'second prompt at 20 s' : EVENTS[c.event].about} (about ${runMinutes(c).toFixed(1)} min, $${runEstimateUsd(c).toFixed(3)})`,
    )
  const wall = wallMinutes(cells)
  const est = estimateUsd(cells)
  lines.push(`wall time: about ${(wall / 60).toFixed(1)} h (${wall.toFixed(0)} min)`)
  lines.push(
    `estimate: $${est.toFixed(2)} (a guess, not a bound), cap $${maxSpend.toFixed(2)}${est > maxSpend ? ' REFUSED: the estimate is over the cap' : ''}`,
  )
  return lines.join('\n')
}

// ---- the row of one run ----

/** `fact` names are those of the driver: see `facts` in bench/tasks-run.mjs. */
export const rowOf = (cell, f) => {
  const expectedStarts = cell.jobs
  const starts = f.starts ?? 0
  const secondAt = f.secondAnswerAt
  const endAt = f.jobEndAt
  const cancelRun = cell.event === 'cancel'
  const answerOk =
    f.finalText !== undefined && (f.numbers ?? []).length > 0 && f.numbers.every(n => f.finalText.includes(String(n)))
  return {
    key: cell.key,
    arm: cell.arm,
    seconds: cell.seconds,
    event: cell.event ?? 'plain',
    rep: cell.rep,
    bg: bgValue(cell.arm === 'task-keeper' ? 'task' : cell.arm),
    complete: f.error === undefined,
    error: f.error,
    blockedS: secondAt === undefined || f.callAt === undefined ? null : round((secondAt - f.callAt) / 1000),
    secondBeforeEnd: secondAt === undefined || endAt === undefined ? null : secondAt < endAt,
    endToAnswerS: f.finalAt === undefined || endAt === undefined ? null : round((f.finalAt - endAt) / 1000),
    correct: cancelRun ? null : answerOk,
    lostResult: f.lostResult ?? false,
    followUp: f.followUp ?? false,
    expectedStarts,
    starts,
    reRun: starts > expectedStarts,
    turns: f.turns ?? null,
    apiCalls: f.apiCalls ?? null,
    poll: f.poll ?? null,
    totalUsd: f.totalUsd ?? null,
    tasksGet: f.tasksGet ?? 0,
    backgrounded: f.backgrounded ?? null,
    failedAtS: f.failedAtS ?? null,
    cancelLoggedAfterS: f.cancelLoggedAfterS ?? null,
    jobsLeft10s: f.jobsLeft10s ?? null,
    procsDuring: f.procsDuring ?? null,
    privateBytesDuring: f.privateBytesDuring ?? null,
    procsLeft30s: f.procsLeft30s ?? null,
    keeperLeft: f.keeperLeft ?? null,
  }
}
const round = n => Math.round(n * 10) / 10

// ---- the verdict (bar rules 13 to 15) ----

const sum = (xs, pick) => xs.reduce((s, x) => s + (pick(x) ?? 0), 0)
const plain = (rows, arm, minutes) =>
  rows.filter(r => r.arm === arm && r.event === 'plain' && (minutes === undefined || r.seconds === minutes * 60))
const ev = (rows, arm, event) =>
  rows.find(
    r => (r.arm === arm || (arm === 'task' && r.arm === 'task-keeper' && event === 'exit')) && r.event === event,
  )
/** The one-line refusal of a paid run on a platform where the process table is not read (the leftover counts would be unmeasured). */
export const platformRefusal = platform =>
  platform === 'win32'
    ? undefined
    : `refused: the paid runs measure processes on Windows only (this is ${platform}); --verdict and --dry-run work everywhere`

/**
 * The USD of every paid run: the sum over every line of a rows file, so a run that a later line replaced still counts toward the
 * cap. `readRows` keeps one row for each key, for the verdict only.
 */
export const spentUsd = text => {
  let total = 0
  for (const line of text.split('\n'))
    try {
      total += Number(JSON.parse(line).totalUsd) || 0
    } catch {
      // not a row
    }
  return total
}
const mean = xs => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length)
const POLL_EPSILON_USD = 0.0005

/**
 * The verdict of a set of rows: `{ verdict: 'go' | 'no-go' | 'non-result', gains, reasons }`. A loss that a completed run shows stands
 * even if another cell is incomplete (rule 14, 3rd and 4th items); a cell with a run that the driver could not complete is a
 * non-result (rule 15); the sandbox of `sync` is not part of it.
 */
export const verdictOf = rows => {
  const reasons = []
  const done = rows.filter(r => r.complete)
  const incomplete = rows.filter(r => !r.complete).map(r => r.key)
  const taskRows = done.filter(r => r.arm === 'task' || r.arm === 'task-keeper')
  const autoRows = done.filter(r => r.arm === 'autobg')
  const lost = taskRows.filter(r => r.event !== 'cancel' && (r.correct !== true || r.reRun))
  for (const r of lost)
    reasons.push(`task run ${r.key}: ${r.correct !== true ? 'lost or wrong result' : 'a second start'}`)
  const left = taskRows.filter(
    r =>
      (r.event === 'cancel' && (r.jobsLeft10s ?? 0) > 0) ||
      ((r.event === 'cancel' || r.event === 'exit') && (r.procsLeft30s ?? 0) > 0),
  )
  for (const r of left)
    reasons.push(`task run ${r.key}: a job or process left (jobs ${r.jobsLeft10s}, processes ${r.procsLeft30s})`)
  if (lost.length > 0 || left.length > 0) return { verdict: 'no-go', gains: {}, reasons }
  if (incomplete.length > 0)
    return { verdict: 'non-result', gains: {}, reasons: [`incomplete runs: ${incomplete.join(', ')}`] }
  // A verdict from partial data (--only, a stop at the spend cap) is a non-result (rule 15): every planned cell needs a complete row.
  const have = new Set(done.map(r => r.key))
  const missing = cellsFor()
    .map(c => c.key)
    .filter(k => !have.has(k))
  if (missing.length > 0)
    return { verdict: 'non-result', gains: {}, reasons: [`no complete row for planned cells: ${missing.join(', ')}`] }

  const taskClear = ev(done, 'task', 'clear')
  const autoClear = ev(done, 'autobg', 'clear')
  const taskExit = ev(done, 'task', 'exit')
  const autoExit = ev(done, 'autobg', 'exit')
  const taskCancel = ev(done, 'task', 'cancel')
  const autoCancel = ev(done, 'autobg', 'cancel')
  const taskAll = taskRows.filter(r => r.event !== 'cancel')
  const autoAll = autoRows.filter(r => r.event !== 'cancel')
  const gains = {
    clear: taskClear.correct === true && autoClear.correct !== true,
    exit: taskExit.correct === true && autoExit.correct !== true,
    cancel:
      (taskCancel.cancelLoggedAfterS ?? Infinity) <= 5 &&
      (taskCancel.jobsLeft10s ?? 1) === 0 &&
      ((autoCancel.jobsLeft10s ?? 0) > 0 || (autoCancel.cancelLoggedAfterS ?? Infinity) > 30),
    fewerStarts:
      sum(taskAll, r => r.starts) - sum(taskAll, r => r.expectedStarts) <
      sum(autoAll, r => r.starts) - sum(autoAll, r => r.expectedStarts),
  }
  const gainCount = Object.values(gains).filter(Boolean).length

  const long = r => r.seconds >= 300
  const taskLong = taskRows.filter(r => r.event === 'plain' && long(r))
  const blockedOk = taskLong.length > 0 && taskLong.every(r => r.blockedS !== null && r.blockedS <= 30)
  const taskPoll = mean(plain(done, 'task', 5).map(r => r.poll?.usd ?? 0))
  const autoPoll = mean(plain(done, 'autobg', 5).map(r => r.poll?.usd ?? 0))
  const pollOk = taskPoll !== null && autoPoll !== null && taskPoll <= autoPoll * 1.1 + POLL_EPSILON_USD
  const autoPlain = autoRows.filter(r => r.event === 'plain')
  const autoFine =
    autoPlain.length > 0 &&
    autoPlain.every(r => r.correct === true && r.starts === 1 && r.blockedS !== null && r.blockedS <= 30)

  if (gainCount < 2 && autoFine) {
    reasons.push(
      `autobg is correct with 1 start and 30 blocked seconds or less in every length, and the task arm gains in ${gainCount} of 4`,
    )
    return { verdict: 'no-go', gains, reasons }
  }
  if (!blockedOk) reasons.push('blocked seconds of the task arm are not 30 or less on every 5 and 15 minute job')
  if (!pollOk)
    reasons.push(`polling cost of the task arm (${taskPoll}) is over +10% of autobg (${autoPoll}) on the 5 minute job`)
  if (gainCount < 2) reasons.push(`the task arm gains in ${gainCount} of 4 over autobg`)
  if (blockedOk && pollOk && gainCount >= 2)
    return { verdict: 'go', gains, reasons: ['every condition of rule 13 holds'] }
  return { verdict: 'non-result', gains, reasons }
}

// ---- the transcript of Claude Code (a .jsonl file for each session), as untrusted lines ----

/**
 * The events of the lines of one or more transcripts: `{ at (ms), role, id, usage, texts, results, prompt }`. One event for each line of
 * a message, because Claude Code writes the blocks of one assistant message (thinking, text, tool use) as separate lines with one
 * message id and their own timestamps: `usage` is on the first line of an id only, so a window counts each API call once.
 * Two more roles: `turn-end` (a `turn_duration` system line) and `queue` (a prompt typed during a turn that the turn took in).
 */
export const parseTranscript = text => {
  const seen = new Set()
  const events = []
  for (const line of text.split('\n')) {
    let m
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(m?.timestamp)
    if (Number.isNaN(at) || m.isSidechain === true) continue
    if (m.type === 'system' && m.subtype === 'turn_duration') {
      events.push({ at, role: 'turn-end', texts: [], results: [] })
      continue
    }
    if (
      m.type === 'queue-operation' &&
      m.operation === 'remove' &&
      m.reason === 'absorbed_mid_turn' &&
      typeof m.content === 'string'
    ) {
      events.push({ at, role: 'queue', texts: [], results: [], prompt: m.content })
      continue
    }
    const msg = m?.message
    if (msg === undefined || (m.type !== 'assistant' && m.type !== 'user')) continue
    const id = msg.id ?? m.uuid
    const first = id !== undefined && !seen.has(id)
    if (id !== undefined) seen.add(id)
    const blocks = Array.isArray(msg.content)
      ? msg.content
      : typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : []
    const textOf = b => (typeof b.text === 'string' ? b.text : '')
    const resultText = b =>
      typeof b.content === 'string'
        ? b.content
        : Array.isArray(b.content)
          ? b.content.map(c => (typeof c?.text === 'string' ? c.text : '')).join('\n')
          : ''
    events.push({
      at,
      role: m.type,
      id,
      usage: m.type === 'assistant' && first ? msg.usage : undefined,
      texts: m.type === 'assistant' ? blocks.filter(b => b.type === 'text').map(textOf) : [],
      results: blocks.filter(b => b.type === 'tool_result').map(resultText),
      prompt:
        m.type === 'user' && !blocks.some(b => b.type === 'tool_result') ? blocks.map(textOf).join('\n') : undefined,
    })
  }
  return events.sort((a, b) => a.at - b.at)
}

/** Tokens and API calls of the assistant messages from `from` to `to` (ms). The cost is Haiku list prices, an API-equivalent estimate. */
export const PRICE = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 }
export const usageIn = (events, from = -Infinity, to = Infinity) => {
  const t = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, usd: 0 }
  for (const e of events) {
    if (e.usage === undefined || e.at < from || e.at > to) continue
    t.calls++
    t.input += e.usage.input_tokens ?? 0
    t.cacheRead += e.usage.cache_read_input_tokens ?? 0
    t.cacheWrite += e.usage.cache_creation_input_tokens ?? 0
    t.output += e.usage.output_tokens ?? 0
  }
  t.usd =
    (t.input * PRICE.input +
      t.cacheRead * PRICE.cacheRead +
      t.cacheWrite * PRICE.cacheWrite +
      t.output * PRICE.output) /
    1e6
  return t
}
/** The first assistant message after `after` (ms) whose text blocks satisfy `ok` (a function of the joined text). */
export const firstAnswer = (events, ok, after = -Infinity) =>
  events.find(e => e.role === 'assistant' && e.at > after && e.texts.length > 0 && ok(e.texts.join('\n')))
/**
 * When every number has appeared in the assistant text after `after` (ms), in one answer or across several: `{ at, text }`, else undefined.
 * The job's number is in any answer of the run (an answer to the second prompt or to a follow-up counts).
 */
export const answeredAt = (events, numbers, after = -Infinity) => {
  let text = ''
  for (const e of events) {
    if (e.role !== 'assistant' || e.at <= after || e.texts.length === 0) continue
    text += `
${e.texts.join('\n')}`
    if (numbers.every(n => text.includes(String(n)))) return { at: e.at, text }
  }
  return undefined
}
/** When a turn ended after `after` (ms): the first `turn_duration` line, or undefined. */
export const turnEndAfter = (events, after) => events.find(e => e.role === 'turn-end' && e.at > after)?.at
/** The number of prompts a person typed (a message with no tool result). */
export const turnsIn = events =>
  events.filter(e => e.prompt !== undefined && e.prompt.trim() !== '' && !e.prompt.startsWith('<')).length
/** Whether a tool result says that the call ran in the background (the log decides, rule 12) or failed at a time limit. */
export const backgroundedIn = events => events.some(e => e.results.some(r => /background/i.test(r)))
export const limitHit = events => events.find(e => e.results.some(r => /time(d)? ?out|time limit|exceeded/i.test(r)))

// ---- the trust prompt of Claude Code ("Quick safety check ... ❯ No, exit / Yes, I trust this folder") ----

/**
 * What to press on a screen: `'none'` (no trust prompt), `'enter'` (the cursor `❯` is on the line "Yes, I trust this folder"), `'down'`
 * (the prompt is up and the cursor is on another line) or `'unreadable'` (the prompt is up and no line has the cursor). Never a fixed count.
 */
export const trustStep = screen => {
  if (!screen.includes('Yes, I trust this folder')) return 'none'
  const cursor = screen.split('\n').find(l => l.includes('❯'))
  if (cursor === undefined) return 'unreadable'
  return cursor.includes('Yes, I trust this folder') ? 'enter' : 'down'
}
