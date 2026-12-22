// Pure checks and paired summaries. No CLI, authentication or provider access in this file.
export const cliVersion = '2.1.355'
export const lengths = [30, 90, 180, 300]
export const schedule = rep =>
  lengths.flatMap(seconds => (rep % 2 ? ['poll', 'auto'] : ['auto', 'poll']).map(arm => ({ seconds, arm })))

export const matchesVersion = stdout => stdout?.trim().split(/\s/)[0] === cliVersion

export function measure({ arm, seconds, sent, answered, calls, log }) {
  const starts = calls.filter(r => r.event === 'start')
  const exits = calls.filter(r => r.event === 'exit')
  const handles = log.filter(r => r.for === 'tools/call' && r.resultType === 'task')
  const handle = handles[0]
  const firstTaskMs = handle ? Date.parse(handle.t) - starts[0]?.at : null
  const completed = log.some(r => r.for === 'tasks/get' && r.taskStatus === 'completed' && r.taskId === handle?.taskId)
  const gets = log.filter(r => r.method === 'tasks/get')
  const tools = log.filter(r => r.method === 'tools/call')
  const capable =
    tools.length > 0 &&
    tools.every(
      r => r.version === '2026-07-28' && r.clientCapabilities?.extensions?.['io.modelcontextprotocol/tasks'] != null,
    )
  const terminal = exits[0]
  const exitToAnswerMs = answered - terminal?.at
  const wallMs = answered - sent
  // The 90 s fixture can finish on either side of the status read. Never count an early promotion.
  const shape = handle
    ? arm === 'auto' &&
      seconds >= 90 &&
      handles.length === 1 &&
      !!handle.taskId &&
      completed &&
      firstTaskMs >= 90_000 &&
      gets.length > 0 &&
      gets.every(r => r.taskId === handle.taskId)
    : (arm === 'poll' || seconds <= 90) && gets.length === 0
  // Require a read after the recorded exit, even for the poll arm. An answer guessed from the prompt cannot qualify.
  const verified =
    starts.length === 1 &&
    exits.length === 1 &&
    terminal.exitCode === 23 &&
    starts[0].at >= sent &&
    terminal.at >= starts[0].at &&
    exitToAnswerMs >= 0 &&
    calls.slice(calls.indexOf(terminal) + 1).some(r => r.event === 'read' && r.at <= answered)
  return {
    wallMs,
    exitToAnswerMs,
    starts: starts.length,
    exits: exits.length,
    handles: handles.length,
    firstTaskMs,
    completed,
    taskGets: gets.length,
    toolCalls: tools.length,
    capable,
    // An extra call that starts nothing is a cost of the arm, not an invalid run: `toolCalls` reports it. To drop such runs would
    // leave only the good sessions of the auto arm.
    valid: verified && shape && tools.length > 0 && (arm === 'poll' || capable),
  }
}

const count = n => Number.isSafeInteger(n) && n >= 0
export const usageOf = entries => {
  if (
    !entries.length ||
    entries.some(
      u =>
        !count(u.input_tokens) ||
        !count(u.output_tokens) ||
        !count(u.cache_read_input_tokens ?? 0) ||
        !count(u.cache_creation_input_tokens ?? 0),
    )
  )
    return null
  const sum = key => entries.reduce((total, u) => total + (u[key] ?? 0), 0)
  const input = sum('input_tokens')
  const cacheRead = sum('cache_read_input_tokens')
  const cacheWrite = sum('cache_creation_input_tokens')
  const output = sum('output_tokens')
  const promptTokens = input + cacheRead + cacheWrite
  if (!promptTokens || !output) return null
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    promptTokens,
    totalTokens: promptTokens + output,
    apiCalls: entries.length,
  }
}

const metrics = [
  'promptTokens',
  'output',
  'totalTokens',
  'apiCalls',
  'toolCalls',
  'wallMs',
  'exitToAnswerMs',
  'taskGets',
]
function stats(rows, key) {
  const a = rows.map(r => r[key]).sort((x, y) => x - y)
  if (!a.every(count)) throw new Error('Missing benchmark measurement.')
  const median = (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2
  return { median, p95: a[Math.ceil(a.length * 0.95) - 1] }
}

export function compare(rows, reps) {
  const expected = schedule(1)
  if (
    !Number.isInteger(reps) ||
    reps < 1 ||
    rows.length !== reps * expected.length ||
    rows.some(r => !r.correct || r.version !== cliVersion || !r.model || r.model !== rows[0].model)
  )
    throw new Error('Incomplete or inconsistent Claude Code comparison.')
  const summary = expected.map(({ seconds, arm }) => {
    const group = rows.filter(r => r.seconds === seconds && r.arm === arm)
    if (group.length !== reps || !group.every((r, i) => r.rep === i + 1))
      throw new Error('Missing or duplicate benchmark cell.')
    return {
      seconds,
      arm,
      promoted: group.filter(r => r.handles === 1).length,
      ...Object.fromEntries(metrics.map(key => [key, stats(group, key)])),
    }
  })
  const deltas = lengths.map(seconds => {
    const [poll, auto] = summary.filter(r => r.seconds === seconds)
    return { seconds, ...Object.fromEntries(metrics.map(key => [key, auto[key].median - poll[key].median])) }
  })
  return { version: cliVersion, model: rows[0].model, reps, summary, autoMinusPoll: deltas }
}
