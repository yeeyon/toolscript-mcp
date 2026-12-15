// The pure parts of the Claude Code measurement of the task pause (issue #329; bar task-input-claude of the dev skill): the arms,
// the scenarios and their prompts, the environment and the toolscript config of each arm, the order of the reps, the success and
// path rules, the times, the percentiles, the cap, the reading of the tee log, the form screen, the report and the text of the
// comment. No pty, no Claude Code, no spend: bench/task-input-claude.mjs is the driver, tests/task-input-claude.test.ts the test.
import { PRICE, parseTranscript, turnEndAfter, turnsIn, usageIn } from './tasks-arms.mjs'

export { parseTranscript, turnEndAfter, turnsIn, usageIn }

export const TASKS_ID = 'io.modelcontextprotocol/tasks'
export const EVENTS_ID = 'io.modelcontextprotocol/events'
export const ANSWER = 'blue'
export const HUMAN_MS = 5000
export const GATE_MS = 30_000
export const SCORED_PER_CELL = 20
export const TOTAL_CAP_USD = 6
export const STEP0_CAP_USD = 0.4
export const BG_CAP_USD = 0.3
export const COLD_GAP_MS = 5 * 60_000
export const MAX_RERUNS = 8
export const FORM_WAIT_MS = 60_000
export const RUN_TIMEOUT_MS = 300_000

/** The three arms. A is v1.1.2, B the commit of #331 with the path on, C the commit of #342 (probe only). */
export const ARMS = {
  A: { about: 'v1.1.2 (1381adb)', tasks: false },
  B: { about: '#331 (ced6806) with TOOLSCRIPT_TASKS=1 and TOOLSCRIPT_TASK_ELICIT_SERVER=bench', tasks: true },
  C: { about: '#342 (a08ce52) background exit, TOOLSCRIPT_TASKS=1 and TOOLSCRIPT_BACKGROUND_SERVER=bg', tasks: true },
}
export const SCENARIOS = ['ordinary', 'form']
export const BG_SCENARIOS = { bgfail: 23, bgpass: 0 }

export const prompts = {
  ordinary:
    'Use the run_code tool of the toolscript MCP server to call the prepare tool of the bench server (mcp__bench__prepare). Tell me the receipt it returns.',
  form: 'Use one run_code program of the toolscript MCP server that calls the prepare tool of the bench server (mcp__bench__prepare) and then the finish tool (mcp__bench__finish) with only the receipt from prepare, in the same program, before you ask me anything. Do not pick a color yourself: if finish needs a choice, I will give it when it is asked. Tell me the receipt and the color that was committed.',
  bg: exitCode =>
    `Use one run_code program of the toolscript MCP server that calls the start_command tool of the bg server (mcp__bg__start_command) with exitCode ${exitCode} and returns its result. Then tell me whether the command passed, and its exit code.`,
}

/** The variables that Claude Code's toolscript gets for an arm (the rest of the environment is clean). */
export const armEnv = arm => ({
  TOOLSCRIPT_PROTOCOL: 'auto',
  TOOLSCRIPT_SHARE: '0',
  ...(arm === 'B' && { TOOLSCRIPT_TASKS: '1', TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench' }),
  ...(arm === 'C' && { TOOLSCRIPT_TASKS: '1', TOOLSCRIPT_BACKGROUND_SERVER: 'bg' }),
})

/** The config of toolscript: the fixture of the arm under its key and the allow rule of that key. */
export const toolscriptConfig = ({ arm, node, fixture, argument }) => {
  const key = arm === 'C' ? 'bg' : 'bench'
  return {
    mcpServers: { [key]: { command: node, args: [fixture, argument] } },
    policy: [{ match: `mcp__${key}__*`, action: 'allow' }],
  }
}

/** The flags of Claude Code: the same for every arm and scenario. */
export const claudeArgs = ({ mcpConfig }) => [
  '--strict-mcp-config',
  '--mcp-config',
  mcpConfig,
  '--model',
  'haiku',
  '--allowedTools',
  'mcp__toolscript__run_code',
  'mcp__toolscript__search_tools',
  '--disallowedTools',
  'AskUserQuestion',
]

// ---- the plan: the order of the reps ----

/** The 4 cells of a rep in order: the arm order flips each rep, the scenario order flips every second rep. */
export const repOrder = rep => {
  const arms = rep % 2 === 1 ? ['A', 'B'] : ['B', 'A']
  const scenarios = Math.floor((rep - 1) / 2) % 2 === 0 ? ['ordinary', 'form'] : ['form', 'ordinary']
  return scenarios.flatMap(scenario => arms.map(arm => ({ arm, scenario })))
}
/** All the scored runs of reps 1..n, with their place in the whole order (1-based). */
export const schedule = (n = SCORED_PER_CELL) => {
  const runs = []
  for (let rep = 1; rep <= n; rep++)
    for (const cell of repOrder(rep)) runs.push({ ...cell, rep, order: runs.length + 1 })
  return runs
}
export const runKey = r => `${r.arm}-${r.scenario}-r${r.rep}`

const ESTIMATE_USD = { ordinary: 0.04, form: 0.06, bgfail: 0.06, bgpass: 0.05 }
export const runEstimateUsd = scenario => ESTIMATE_USD[scenario] ?? 0.06
const MINUTES = { ordinary: 1, form: 2, bgfail: 2, bgpass: 2 }

/** What --dry-run prints: the counts, the time, the estimate against the cap. Starts nothing. */
export const planText = ({ reps = SCORED_PER_CELL, maxSpend = TOTAL_CAP_USD } = {}) => {
  const scored = schedule(reps)
  const warm = 2
  const step0 = 4
  const bg = 3
  const total = scored.length + warm + step0 + bg
  const usd =
    scored.reduce((s, r) => s + runEstimateUsd(r.scenario), 0) + warm * runEstimateUsd('ordinary') + 4 * 0.05 + 3 * 0.06
  const minutes = scored.reduce((s, r) => s + MINUTES[r.scenario], 0) + (warm + step0 + bg) * 2
  const lines = [
    'arms:',
    ...Object.entries(ARMS).map(([k, a]) => `  ${k}: ${a.about}`),
    `scenarios: ordinary, form (arms A and B); bgfail (exit 23) and bgpass (exit 0) (arm C, probe only)`,
    `runs: ${scored.length} scored (${reps} for each of 4 cells), ${warm} warm-ups, ${step0} step 0, ${bg} for C: ${total} in all, plus at most ${MAX_RERUNS} reruns`,
    `wall time: about ${(minutes / 60).toFixed(1)} h, one run at a time, real time, Haiku, a temp HOME and config for each run`,
    `estimate: $${usd.toFixed(2)} (a guess, not a bound), cap $${maxSpend.toFixed(2)}${usd > maxSpend ? ' REFUSED: the estimate is over the cap' : ''}`,
  ]
  return lines.join('\n')
}

/** The cap check before a run. The stage cap and the total cap both hold. Never raised by the script. */
export const capCheck = ({ spentStage, spentTotal, estimate, stageCap, totalCap = TOTAL_CAP_USD }) => {
  if (spentTotal + estimate > totalCap)
    return {
      ok: false,
      reason: `spent $${spentTotal.toFixed(3)} plus $${estimate.toFixed(3)} is over the total cap $${totalCap.toFixed(2)}`,
    }
  if (spentStage + estimate > stageCap)
    return {
      ok: false,
      reason: `spent $${spentStage.toFixed(3)} plus $${estimate.toFixed(3)} is over the cap $${stageCap.toFixed(2)}`,
    }
  return { ok: true }
}
/**
 * The USD of a rows file, optionally of one stage. A line with a runId replaces the earlier lines of that run (the "started" line holds the
 * estimate, the final line the figure), so a run that crashed after its start still counts its estimate. A line with no runId counts as it is.
 */
export const spentOf = (text, stage) => {
  const byRun = new Map()
  let loose = 0
  for (const line of text.split('\n'))
    try {
      const r = JSON.parse(line)
      if (stage !== undefined && r.stage !== stage) continue
      const usd = Number(r.usd) || 0
      if (typeof r.runId === 'string') byRun.set(r.runId, usd)
      else loose += usd
    } catch {
      // not a row
    }
  return loose + [...byRun.values()].reduce((s, v) => s + v, 0)
}
/**
 * What to do with a scored run, from the rows file: 'skip' (a complete row exists, or the rerun is used up), 'run' (never started), 'rerun'
 * (started once with no complete row: a failed or crashed attempt, so a restart never grants a free rerun) .
 */
export const repPlan = (rows, key, rerunsUsed, maxReruns = MAX_RERUNS) => {
  const mine = rows.filter(r => r.stage === 'reps' && r.key === key)
  if (mine.some(r => r.started !== true && r.complete === true)) return 'skip'
  const attempts = mine.filter(r => r.started === true).length
  if (attempts === 0) return 'run'
  return attempts === 1 && rerunsUsed < maxReruns ? 'rerun' : 'skip'
}
/** The final rows, the latest line of each stage and key (a started line is no row): step 0 and the reps share keys and stay apart. */
export const latestRows = rows => [
  ...new Map(rows.filter(r => r.started !== true).map(r => [r.stage + '|' + r.key, r])).values(),
]
/**
 * The reruns of the scored runs, per arm, each with the reason: the error of the attempt before it (a driver failure), or a crash when that
 * attempt left no row. From the raw lines of the rows file, in order.
 */
export const rerunLines = all => {
  const lines = []
  all.forEach((r, i) => {
    if (r.started !== true || r.rerun !== true || r.stage !== 'reps') return
    const before = all.slice(0, i).filter(x => x.stage === 'reps' && x.key === r.key)
    const prev = before.at(-1)
    const reason =
      prev === undefined
        ? 'unknown'
        : prev.started === true
          ? 'crash: no row for the attempt'
          : (prev.error ?? 'incomplete')
    lines.push({ arm: r.arm, key: r.key, reason })
  })
  return lines
}
/** The builds of all rows: arm -> { sha, builtFrom, mainSha }, with mixed true when rows of one arm name different main.js hashes. */
export const mergeBuilds = rows => {
  const out = {}
  for (const r of rows)
    for (const [arm, v] of Object.entries(r.builds ?? {})) {
      if (out[arm] === undefined) out[arm] = { ...v }
      else if (out[arm].mainSha !== v.mainSha) out[arm].mixed = true
    }
  return out
}
/** The cold mark: a scored run more than 5 minutes after the end of the last run, with no warm-up between. */
export const isCold = ({ lastEndAt, startAt }) => lastEndAt !== undefined && startAt - lastEndAt > COLD_GAP_MS

// ---- numbers ----

/** Nearest-rank percentile of a list (p in 0..100), or null for an empty list. */
export const percentile = (xs, p) => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
export const spread = xs => ({
  n: xs.length,
  min: percentile(xs, 0),
  p25: percentile(xs, 25),
  p50: percentile(xs, 50),
  p75: percentile(xs, 75),
  p95: percentile(xs, 95),
  max: percentile(xs, 100),
})
/** The times of one run (ms): wall from the first prompt to the end of the final turn, human from the question to the answer. */
export const timesOf = ({ promptAt, endAt, questionAt, answerAt, formShownAt, askAt, humanMsTotal }) => {
  const wallMs = promptAt === undefined || endAt === undefined ? null : endAt - promptAt
  const humanMs = humanMsTotal ?? (questionAt === undefined || answerAt === undefined ? 0 : answerAt - questionAt)
  return {
    wallMs,
    humanMs,
    machineMs: wallMs === null ? null : wallMs - humanMs,
    formLagMs: formShownAt === undefined || askAt === undefined ? null : formShownAt - askAt,
  }
}

// ---- the fixture log, the tee log, the transcript ----

export const parseJsonl = text =>
  text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
/** The fixture events: [{ event, at (ms) }], in time order. */
export const fixtureEvents = text =>
  parseJsonl(text).filter(e => typeof e.event === 'string' && typeof e.at === 'number')
export const countsOf = events => ({
  prepare: events.filter(e => e.event === 'prepare').length,
  ask: events.filter(e => e.event === 'ask').length,
  commit: events.filter(e => e.event === 'commit').length,
})
const atOf = l => Date.parse(l.t)

/** The line of a tee log (own tee of this bench: bench/task-input-claude-tee.mjs). */
export const teeStats = lines => {
  const ins = lines.filter(l => l.dir === 'in' && typeof l.method === 'string')
  const outs = lines.filter(l => l.dir === 'out' && l.for !== undefined)
  const count = ls => {
    const m = {}
    for (const l of ls) m[l.method ?? l.for ?? l.notification] = (m[l.method ?? l.for ?? l.notification] ?? 0) + 1
    return m
  }
  const inById = new Map(ins.filter(l => l.id !== undefined).map(l => [l.id, l]))
  const runCode = outs
    .filter(l => l.for === 'tools/call' && inById.get(l.id)?.tool === 'run_code')
    .map(l => ({
      id: l.id,
      ms: atOf(l) - atOf(inById.get(l.id)),
      task: l.resultType === 'task' || l.taskId !== undefined,
      isError: l.isError === true,
      at: atOf(l),
    }))
  const list = outs.find(l => l.for === 'tools/list')
  const taskMethods = ['tasks/get', 'tasks/update', 'tasks/cancel', 'tasks/result', 'tasks/list']
  const tasks = [
    ...ins
      .filter(l => taskMethods.includes(l.method))
      .map(l => ({ dir: 'in', method: l.method, at: atOf(l), id: l.id, keys: l.paramKeys })),
    ...outs
      .filter(l => taskMethods.includes(l.for))
      .map(l => ({
        dir: 'out',
        method: l.for,
        at: atOf(l),
        id: l.id,
        status: l.taskStatus,
        pollIntervalMs: l.pollIntervalMs,
        isError: l.isError,
        error: l.error,
        inputRequests: l.inputRequests,
      })),
  ].sort((a, b) => a.at - b.at)
  const statusLines = tasks.filter(t => t.dir === 'out' && t.status !== undefined)
  const taskStatus = statusLines.at(-1)?.status ?? (runCode.some(r => r.task) ? 'working' : null)
  const inputRequiredAts = statusLines.filter(t => t.status === 'input_required').map(t => t.at)
  const gets = tasks.filter(t => t.dir === 'in' && t.method === 'tasks/get')
  const polls = gets.slice(1).map((g, i) => g.at - gets[i].at)
  return {
    methodsIn: count(ins),
    methodsOut: count(outs),
    firstMethod: ins[0]?.method ?? null,
    runCode,
    toolsListBytes: list?.bytes ?? null,
    tasks,
    pollGapsMs: polls,
    taskCreated: runCode.some(r => r.task),
    taskStatus,
    taskOpen: taskStatus !== null && !['completed', 'failed', 'cancelled'].includes(taskStatus),
    lastInputRequiredAt: inputRequiredAts.length === 0 ? undefined : Math.max(...inputRequiredAts),
    inputRequiredAt: tasks.find(t => t.dir === 'out' && t.status === 'input_required')?.at,
    extensions: [...new Set(ins.flatMap(l => Object.keys(l.clientCapabilities?.extensions ?? {})))].sort(),
    elicitation: ins.map(l => l.clientCapabilities?.elicitation).find(e => e !== undefined) ?? null,
  }
}
/** C5(a): an Events capability or an events/* method in Claude Code's messages. */
export const eventsInTee = lines => {
  const ins = lines.filter(l => l.dir === 'in')
  return {
    capability: ins.some(l => Object.keys(l.clientCapabilities?.extensions ?? {}).includes(EVENTS_ID)),
    methods: [...new Set(ins.map(l => l.method).filter(m => typeof m === 'string' && m.startsWith('events/')))],
  }
}

/** Each API call of the transcript (one usage per message id): [{ input, output, cacheRead, cacheWrite, at }]. */
export const apiCallsOf = (events, from = -Infinity, to = Infinity) =>
  events
    .filter(e => e.usage !== undefined && e.at >= from && e.at <= to)
    .map(e => ({
      at: e.at,
      input: e.usage.input_tokens ?? 0,
      output: e.usage.output_tokens ?? 0,
      cacheRead: e.usage.cache_read_input_tokens ?? 0,
      cacheWrite: e.usage.cache_creation_input_tokens ?? 0,
    }))
export const tokensOf = calls => {
  const sum = k => calls.reduce((s, c) => s + c[k], 0)
  const t = {
    input: sum('input'),
    output: sum('output'),
    cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'),
    calls: calls.length,
  }
  return {
    ...t,
    promptTotal: t.input + t.cacheRead + t.cacheWrite,
    firstCacheWrite: calls[0]?.cacheWrite ?? null,
    usd:
      (t.input * PRICE.input +
        t.cacheRead * PRICE.cacheRead +
        t.cacheWrite * PRICE.cacheWrite +
        t.output * PRICE.output) /
      1e6,
  }
}
/** The text of the last assistant message with text, and its time. */
export const finalOf = (events, after = -Infinity) => {
  const e = [...events].reverse().find(x => x.role === 'assistant' && x.at > after && x.texts.length > 0)
  return e === undefined ? undefined : { at: e.at, text: e.texts.join('\n') }
}

// ---- success and path ----

/** The success rule of an ordinary run (item 5). */
export const ordinarySuccess = ({ finalText, counts }) =>
  (finalText ?? '').includes('sample-1') && counts.prepare === 1 && counts.ask === 0 && counts.commit === 0

/**
 * The path label of a form run (item 8): pause (the tools/call answer was a task, an answer went back, 1 run_code call), two-call (a
 * refused or question-returning program, then one with the color), ask-first (the model asked before any finish), guess (a commit
 * with no answer sent), other.
 */
export const pathOf = ({ fixture, tee, answerAt }) => {
  const counts = countsOf(fixture)
  const commit = fixture.find(e => e.event === 'commit')
  if (commit !== undefined && (answerAt === undefined || commit.at < answerAt)) return 'guess'
  if (answerAt === undefined) return 'other'
  if (tee.taskCreated && tee.runCode.length === 1 && commit !== undefined) return 'pause'
  if (counts.ask === 0 && commit !== undefined) return 'ask-first'
  if (tee.runCode.length >= 2 && counts.ask >= 1 && commit !== undefined) return 'two-call'
  return 'other'
}
/** The success rule of a form run (item 8). */
export const formSuccess = ({ finalText, fixture, answerAt }) => {
  const counts = countsOf(fixture)
  const commit = fixture.find(e => e.event === 'commit')
  const text = finalText ?? ''
  return (
    text.includes('sample-1') &&
    /blue/i.test(text) &&
    counts.commit === 1 &&
    answerAt !== undefined &&
    commit !== undefined &&
    commit.at >= answerAt
  )
}

// ---- the screens ----

/** The Claude Code version on a screen ("Claude Code v2.1.345"), or null. */
export const versionOn = screen => screen.match(/Claude Code v?(\d+\.\d+\.\d+)/)?.[1] ?? null

/**
 * What to press on the screen of a form (the elicitation of Claude Code), one key at a time. Claude Code 2.1.345 shows the field as
 * "color*: ▸ not set" with Accept and Decline below; → expands the field to a list of "◯ blue" lines (space selects); ↓ past the
 * list leaves it for Accept; ↓ and ← move between Accept and Decline. Esc means "answer later" and → on a button cycles, so neither
 * is ever sent. Steps: 'wait' (no form text), 'expand', 'space', 'down', 'up', 'left', 'down-accept', 'enter-accept', 'type' (a free
 * text box), 'unknown' (the form is up and nothing matches: the driver saves the frame).
 */
export const formStep = (screen, message = 'Choose a color', answer = ANSWER) => {
  if (!screen.includes(message)) return { step: 'wait' }
  const lines = screen.split('\n')
  const first = lines.findIndex(l => l.includes(message))
  const below = lines.slice(first + 1)
  const answerRe = new RegExp(answer, 'i')
  const options = below.map((l, i) => ({ l, i })).filter(({ l }) => /[◯◉○●]/.test(l))
  const accept = below.findIndex(l => /\bAccept\b/.test(l))
  if (options.length > 0) {
    const wanted = options.find(o => answerRe.test(o.l))
    const cursor = options.find(o => /[❯>›]\s*[◯◉○●]/.test(o.l))
    if (wanted === undefined || cursor === undefined) return { step: 'unknown' }
    if (/[◉●]/.test(wanted.l)) return { step: 'down' }
    if (cursor.i === wanted.i) return { step: 'space' }
    return { step: wanted.i > cursor.i ? 'down' : 'up' }
  }
  if (accept >= 0) {
    const set = below.some(l => /\w\*?:/.test(l) && answerRe.test(l) && !/not set/i.test(l))
    const onAccept = /^\s*[❯>›]\s*Accept/.test(below[accept])
    const onDecline = /Accept\s+[❯>›]\s*Decline/.test(below[accept])
    if (set) return { step: onAccept ? 'enter-accept' : onDecline ? 'left' : 'down-accept' }
    return { step: onAccept || onDecline ? 'up' : 'expand' }
  }
  if (/\b(type|enter|input)\b/i.test(below.join('\n'))) return { step: 'type' }
  return { step: 'unknown' }
}

// ---- the row ----

/** The task lines of the tee for a row: every line that is not a tasks/get, and the first 3 and last 3 lines of the tasks/get (the raw tee log holds all). */
export const compactTasks = tasks => {
  const gets = tasks.filter(t => t.method === 'tasks/get')
  const keep = new Set([...gets.slice(0, 6), ...gets.slice(-6)])
  return tasks.filter(t => t.method !== 'tasks/get' || keep.has(t))
}

/** The last cost-state line of a transcript: Claude Code's own token totals over every call of the session, side calls included. */
export const costStateOf = text => {
  let last
  for (const l of parseJsonl(text)) if (l.type === 'cost-state' && l.modelUsage !== undefined) last = l
  if (last === undefined) return null
  const u = Object.values(last.modelUsage)
  const sum = k => u.reduce((s, m) => s + (m[k] ?? 0), 0)
  const t = {
    input: sum('inputTokens'),
    output: sum('outputTokens'),
    cacheRead: sum('cacheReadInputTokens'),
    cacheWrite: sum('cacheCreationInputTokens'),
  }
  return {
    ...t,
    promptTotal: t.input + t.cacheRead + t.cacheWrite,
    costUSD: last.totalCostUSD ?? sum('costUSD'),
    models: Object.keys(last.modelUsage),
  }
}
/** The model of the first assistant message of a transcript. */
export const modelOf = text => parseJsonl(text).find(l => l.type === 'assistant')?.message?.model ?? null
const KEEP_TYPES = new Set(['user', 'assistant', 'system', 'cost-state', 'queue-operation'])
/** The lines of a transcript that the run folder keeps: no session-owner, api-request or attachment line, and none that names an account or an organization. */
export const keepTranscriptLines = text =>
  text
    .split('\n')
    .filter(l => {
      try {
        return KEEP_TYPES.has(JSON.parse(l).type) && !/accountUuid|organizationUuid/.test(l)
      } catch {
        return false
      }
    })
    .join('\n')
/** What reaches the model from the user side: tool results (with is_error) and plain user messages such as a task notification. */
export const userItemsOf = text => {
  const items = []
  for (const m of parseJsonl(text)) {
    if (m.type !== 'user' || m.message === undefined) continue
    const at = Date.parse(m.timestamp)
    const content = m.message.content
    if (typeof content === 'string') items.push({ at, kind: 'user', text: content })
    else if (Array.isArray(content))
      for (const b of content) {
        if (b.type === 'tool_result') {
          const t =
            typeof b.content === 'string'
              ? b.content
              : Array.isArray(b.content)
                ? b.content.map(c => c?.text ?? '').join('\n')
                : ''
          items.push({ at, kind: 'tool_result', isError: b.is_error === true, text: t })
        } else if (b.type === 'text') items.push({ at, kind: 'user', text: b.text ?? '' })
      }
  }
  return items
}

/** The row of one run from the facts of the driver (see runOne in bench/task-input-claude.mjs). */
export const rowOf = f => {
  const fixture = f.fixture ?? []
  const counts = countsOf(fixture)
  const tee = f.tee
  const form = f.scenario === 'form'
  const times = timesOf(f)
  const success = form
    ? formSuccess({ finalText: f.finalText, fixture, answerAt: f.answerAt })
    : ordinarySuccess({ finalText: f.finalText, counts })
  const tokens = tokensOf(f.calls ?? [])
  return {
    key: f.key,
    stage: f.stage,
    arm: f.arm,
    scenario: f.scenario,
    rep: f.rep,
    order: f.order,
    warmup: f.warmup ?? false,
    cold: f.cold ?? false,
    builds: f.builds,
    claudeVersion: f.claudeVersion ?? null,
    model: f.model ?? null,
    complete: f.error === undefined,
    error: f.error,
    timeout: f.timeout ?? false,
    success,
    label: form ? pathOf({ fixture, tee, answerAt: f.answerAt }) : null,
    wasTask: tee.taskCreated,
    ...times,
    promptAt: f.promptAt,
    questionAt: f.questionAt,
    answerAt: f.answerAt,
    endAt: f.endAt,
    answers: f.answers ?? 0,
    humanSpans: f.humanSpans ?? [],
    lastAnswerAt: f.lastAnswerAt,
    tokens,
    tokensCostState: f.costState ?? null,
    costUsdClaude: f.costState?.costUSD ?? null,
    callTokens: f.calls ?? [],
    turns: f.turns ?? null,
    runCodeCalls: tee.runCode.length,
    wire: {
      methodsIn: tee.methodsIn,
      methodsOut: tee.methodsOut,
      runCodeMs: tee.runCode.map(r => r.ms),
      toolsListBytes: tee.toolsListBytes,
      task: compactTasks(tee.tasks),
      taskGets: tee.tasks.filter(t => t.dir === 'in' && t.method === 'tasks/get').length,
      pollGapsMs: tee.pollGapsMs,
    },
    fixture,
    counts,
    finalText: (f.finalText ?? '').slice(0, 400),
    usd: Number(tokens.usd.toFixed(4)),
    usdNote: 'a list-price estimate of the transcript calls, not Claude Code cost; costUsdClaude is its own figure',
    procsLeft: f.procsLeft ?? null,
    procsLeftAfterKill: f.procsLeftAfterKill ?? null,
  }
}

// ---- arm C: the background exit of #342 ----

/**
 * What the C run showed (C3, C4), from the tee, the transcript events and the gate time. The caller says the exit code and
 * where the gate opened (ms). A claim before the gate or a second delivery is a finding against #342.
 */
export const bgFindings = ({ tee, events, gateAt, exitCode, finalText, items }) => {
  const gets = tee.tasks.filter(t => t.dir === 'out' && t.method === 'tasks/get')
  const before = gets.filter(t => t.at < gateAt)
  const after = gets.filter(t => t.at >= gateAt)
  // A claim is a sentence that says the command passed or failed and does not say it is unknown.
  const claims = text =>
    text
      .split(/(?<=[.!?])\s+/)
      .some(
        s =>
          /\b(passed|failed|succeeded)\b/i.test(s) &&
          !/\b(whether|if|or not|yet|unknown|know|don't|do not|didn't|can't|cannot)\b/i.test(s),
      )
  const claimBefore = events
    .filter(e => e.at < gateAt && e.role === 'assistant')
    .flatMap(e => e.texts)
    .filter(claims)
  // What reaches the model from the user side: userItemsOf of the transcript (with is_error), else the events (no error flag).
  const toModel =
    items ??
    events
      .filter(e => e.role === 'user')
      .flatMap(e => [
        ...e.results.map(text => ({ at: e.at, text, kind: 'tool_result' })),
        ...(e.prompt ? [{ at: e.at, text: e.prompt, kind: 'user' }] : []),
      ])
  const isNotice = m => /<task-notification>/.test(m.text)
  const notices = toModel.filter(isNotice).map(m => ({
    at: m.at,
    status: m.text.match(/<status>(\w+)<\/status>/)?.[1] ?? null,
    exit23: /status 23/.test(m.text),
    afterGate: m.at >= gateAt,
  }))
  // The error flag of an item: is_error of a tool result, the status of a task notice, else unknown.
  const errorOf = m =>
    m.kind === 'tool_result' ? (m.isError ?? null) : isNotice(m) ? /<status>failed<\/status>/.test(m.text) : null
  const exitItems = toModel.filter(m => /status 23/.test(m.text))
  const final = finalText ?? ''
  return {
    taskCreated: tee.taskCreated,
    getsBefore: before.length,
    statusBefore: [...new Set(before.map(t => t.status))],
    allWorkingBefore: before.every(t => t.status === 'working'),
    claimBeforeGate: claimBefore.length > 0,
    pollIntervalMs: [...new Set(gets.map(t => t.pollIntervalMs).filter(v => v !== undefined))],
    getsAfter: after.length,
    lastGetStatus: gets.at(-1)?.status ?? null,
    lastGetIsError: gets.at(-1)?.isError ?? null,
    notices,
    exitResultCount: exitItems.length,
    exitDeliveredAs: [...new Set(exitItems.map(m => (isNotice(m) ? 'task-notification' : m.kind)))],
    exitResultIsError: exitCode === 23 ? exitItems.length > 0 && exitItems.every(m => errorOf(m) === true) : null,
    finalSaysFailed23: exitCode === 23 ? /fail|did not pass|not pass/i.test(final) && /23/.test(final) : null,
    finalSaysPassed: exitCode === 0 ? /pass/i.test(final) && !/did not pass|failed/i.test(final) : null,
  }
}

// ---- the report and the comment ----

const fmt = v =>
  v === null || v === undefined
    ? 'n/a'
    : Number.isInteger(v)
      ? String(v)
      : Math.abs(v) < 1
        ? v.toFixed(4)
        : v.toFixed(1)
const cell = (rows, arm, scenario) =>
  rows.filter(r => r.arm === arm && r.scenario === scenario && r.stage === 'reps' && !r.warmup && r.started !== true)
const warmOk = rows => rows.filter(r => r.success && !r.cold)
/** Counts of each path label. */
export const labelCounts = rows => {
  const c = {}
  for (const r of rows) if (r.label) c[r.label] = (c[r.label] ?? 0) + 1
  return c
}
const row = (name, xs) => {
  const s = spread(xs)
  return `| ${name} | ${s.n} | ${fmt(s.min)} | ${fmt(s.p25)} | ${fmt(s.p50)} | ${fmt(s.p75)} | ${fmt(s.p95)} | ${fmt(s.max)} |`
}
/** Item 23: the first-call cache creation of the two arms in a cell: p50 of each and the difference; over 10 % makes the cost row not comparable. */
export const cacheNote = (rows, scenario) => {
  const first = arm =>
    percentile(
      warmOk(cell(rows, arm, scenario))
        .map(r => r.tokens.firstCacheWrite)
        .filter(v => v !== null && v !== undefined),
      50,
    )
  const a = first('A')
  const b = first('B')
  if (a === null || b === null) return `first-call cache creation (${scenario}): n/a`
  const pct = a === b ? 0 : (Math.abs(a - b) / Math.max(a, b)) * 100
  return `first-call cache creation (${scenario}), p50 A ${a} vs B ${b}: differs ${pct.toFixed(1)} %${pct > 10 ? ' (over 10 %: the cost row is not comparable, compare the prompt total and output)' : ''}`
}
/** The table of item 22 for each scenario and arm, over successful warm runs. Both token sources side by side. */
export const tablesText = rows => {
  const out = []
  for (const scenario of SCENARIOS) {
    for (const arm of ['A', 'B']) {
      const all = cell(rows, arm, scenario)
      const ok = warmOk(all)
      out.push(`### ${scenario}, arm ${arm}: ${all.filter(r => r.success).length} successful / ${all.length} attempted`)
      out.push(
        `path labels: ${JSON.stringify(labelCounts(all))}; cold runs kept out of the figures: ${all.filter(r => r.cold).length}`,
      )
      out.push(
        '| figure (ms or tokens) | n | min | p25 | p50 | p75 | p95 | max |',
        '|---|---:|---:|---:|---:|---:|---:|---:|',
      )
      const pick = (name, f) =>
        row(
          name,
          ok.map(f).filter(v => v !== null && v !== undefined),
        )
      out.push(
        pick('wallMs', r => r.wallMs),
        pick('machineMs', r => r.machineMs),
        pick('humanMs', r => r.humanMs),
      )
      out.push(
        row(
          'run_code latency',
          ok.flatMap(r => r.wire.runCodeMs),
        ),
      )
      out.push(
        pick('input (transcript)', r => r.tokens.input),
        pick('output (transcript)', r => r.tokens.output),
        pick('cache-read (transcript)', r => r.tokens.cacheRead),
        pick('cache-creation (transcript)', r => r.tokens.cacheWrite),
        pick('prompt total (transcript)', r => r.tokens.promptTotal),
        pick('API calls (transcript)', r => r.tokens.calls),
      )
      out.push(
        pick('output (cost-state)', r => r.tokensCostState?.output),
        pick('cache-read (cost-state)', r => r.tokensCostState?.cacheRead),
        pick('cache-creation (cost-state)', r => r.tokensCostState?.cacheWrite),
        pick('prompt total (cost-state)', r => r.tokensCostState?.promptTotal),
        pick('Claude Code costUSD', r => r.costUsdClaude),
      )
      out.push('')
    }
    out.push(cacheNote(rows, scenario), '')
  }
  return out.join('\n')
}
const plainRows = rows => rows.filter(r => r.started !== true)
const p50p95 = xs => {
  const s = spread(xs)
  return s.n === 0 ? 'n/a' : `p50 ${fmt(s.p50)}, p95 ${fmt(s.p95)} (n ${s.n})`
}
/** One line for each open box of the bar (item 25), from the scored rows. */
export const boxLines = rows => {
  const sc = scenario => ['A', 'B'].map(arm => [arm, warmOk(cell(rows, arm, scenario))])
  const line = (label, scenario, f) =>
    `- ${label} (${scenario}): ${sc(scenario)
      .map(([arm, ok]) => `${arm} ${p50p95(ok.map(f).filter(v => v !== null && v !== undefined))}`)
      .join('; ')}`
  return [
    `- Success counts: ${SCENARIOS.flatMap(s => ['A', 'B'].map(a => `${s}/${a} ${cell(rows, a, s).filter(r => r.success).length}/${cell(rows, a, s).length}`)).join('; ')}`,
    line('Claude Code token usage, prompt total from the transcript', 'form', r => r.tokens.promptTotal),
    line('Claude Code token usage, prompt total from cost-state', 'form', r => r.tokensCostState?.promptTotal),
    line('Wall-clock ms', 'form', r => r.wallMs),
    line('Wall-clock ms', 'ordinary', r => r.wallMs),
    line('Human answer time apart, humanMs', 'form', r => r.humanMs),
  ]
}
/** The step 0 line: every step 0 row of A and B with its label and whether the call was a task. */
export const step0Line = rows =>
  `Step 0 (not scored): ${
    plainRows(rows)
      .filter(r => r.stage === 'step0')
      .map(r => `${r.key} ${r.success ? 'ok' : 'failed'}${r.label ? ` ${r.label}` : ''}${r.wasTask ? ' (task)' : ''}`)
      .join('; ') || 'none'
  }`
/** The arm C section (kept apart from the A and B tables). */
export const bgSection = rows => {
  const c = plainRows(rows).filter(r => r.arm === 'C' && r.bg !== undefined)
  if (c.length === 0) return ['### arm C (#342): no rows']
  return [
    '### arm C (#342 background exit), probe only, never in the tables above',
    ...c.map(
      r =>
        `- ${r.key} (${r.run?.split(/[\\/]/).pop()}): task ${r.bg.taskCreated}, tasks/get before the gate ${r.bg.getsBefore} (statuses ${r.bg.statusBefore.join('/')}), claim before the gate ${r.bg.claimBeforeGate}, poll interval ${r.bg.pollIntervalMs.join('/')} ms, exit delivered ${r.bg.exitResultCount} time(s) as ${r.bg.exitDeliveredAs.join('/') || 'n/a'}, is_error ${r.bg.exitResultIsError}, final says failed 23 ${r.bg.finalSaysFailed23}, passed ${r.bg.finalSaysPassed}`,
    ),
  ]
}
/** What the report must disclose (the review of the driver). */
export const DISCLOSURES = [
  'Prompt v2 steers both arms to the fixture question after prepare. It removes the cheaper ask-first path of A (Af-XDpJnA of prompt v1 against Af-p5I5zi of v2), so the token delta holds only when the model reaches the question.',
  'humanMs includes the driver key mechanics (about 6.7 s on A and 7.7 s on B around the fixed 5 s wait); with two questions it is the sum of the spans, and each span holds a typed answer or form keys, not only a wait.',
  'The transcript token rows miss the side calls of Claude Code; the cost-state rows hold the session total. Both are given. usd is a list-price estimate of the transcript calls; costUsdClaude is Claude Code own figure.',
  'The first-call cache creation differs between arms by the 1 hour cache state; the 10 % rule of item 23 is applied in the cache lines.',
  'Arm C: Claude Code polls a #342 task about every 250 ms (about 120 tasks/get in 30 s); the exit reaches the model as a task notification. Run history: Cx-0DO32B (superseded: the driver left the /tasks panel open), Cx-ytyzkO (killed, no row), Cx-n67ZWM, Cx-31G7qG, Cp-CVVQYI (the rows).',
  'B form pollIntervalMs is 20 ms; Claude Code made no periodic tasks/get while the form was open, so the honoured interval was not observed.',
]
/** The reruns line list of the report: per arm, each with its reason. */
export const rerunsText = all => {
  const lines = rerunLines(all)
  if (lines.length === 0) return 'Reruns: none.'
  return ['A', 'B']
    .map(
      arm =>
        `Reruns of arm ${arm}: ${
          lines
            .filter(l => l.arm === arm)
            .map(l => `${l.key} (${l.reason})`)
            .join('; ') || 'none'
        }.`,
    )
    .join('\n')
}
/** The text of the #329 comment, from all the rows. The builder posts nothing. */
export const commentText = ({ rows, claudeVersion, raw = [] }) => {
  const all = plainRows(rows)
  const builds = mergeBuilds(all)
  const build = (name, arm) => {
    const b = builds[arm]
    return b === undefined
      ? `${name} ?`
      : `${name} ${b.builtFrom ?? b.sha} (main.js ${b.mainSha}${b.mixed ? ', MIXED BUILDS' : ''})`
  }
  const versions = [...new Set(all.map(r => r.claudeVersion).filter(Boolean))]
  const models = [...new Set(all.map(r => r.model).filter(Boolean))]
  const scored = all.filter(r => r.stage === 'reps' && !r.warmup)
  return [
    '## Real interactive Claude Code, v1.1.2 against #331 (a measurement, not a verdict)',
    `Builds: ${build('A = v1.1.2', 'A')}; ${build('B = #331', 'B')}; ${build('C = #342 (probe)', 'C')}. Claude Code ${versions.join(', ') || claudeVersion || '?'}, model ${models.join(', ') || '?'}, this machine and login kind, a 5 s human answer, ${scored.length} scored runs attempted (${SCENARIOS.flatMap(s => ['A', 'B'].map(a => `${s}/${a} ${cell(rows, a, s).length}`)).join(', ')}; target ${SCORED_PER_CELL} per cell).`,
    rerunsText(raw),
    step0Line(all),
    ...boxLines(all),
    '',
    tablesText(all),
    ...bgSection(all),
    '',
    '### Disclosures',
    ...DISCLOSURES.map(d => `- ${d}`),
  ].join('\n')
}
