// The free checks of the Claude Code measurement of the task pause (issue #329): the pure parts of bench/task-input-claude-arms.mjs, the tee,
// and the driver with no claude on PATH. No pty, no Claude Code, no spend.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TOOL } from '../src/core/tools.ts'
import {
  ARMS,
  BG_SCENARIOS,
  armEnv,
  bgFindings,
  capCheck,
  claudeArgs,
  cacheNote,
  commentText,
  costStateOf,
  keepTranscriptLines,
  mergeBuilds,
  latestRows,
  repPlan,
  rerunLines,
  rerunsText,
  userItemsOf,
  eventsInTee,
  fixtureEvents,
  formStep,
  formSuccess,
  isCold,
  ordinarySuccess,
  pathOf,
  percentile,
  planText,
  prompts,
  repOrder,
  rowOf,
  schedule,
  spentOf,
  spread,
  tablesText,
  teeStats,
  timesOf,
  toolscriptConfig,
  tokensOf,
  versionOn,
} from '../bench/task-input-claude-arms.mjs'

const BENCH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench')
const fx = (...rows: [string, number][]) => rows.map(([event, at]) => ({ event, at }))
const emptyTee = {
  methodsIn: {},
  methodsOut: {},
  runCode: [],
  toolsListBytes: null,
  tasks: [],
  pollGapsMs: [],
  taskCreated: false,
}
const tee = (o = {}) => ({ ...emptyTee, ...o })
const call = (n: number) => ({ id: n, ms: 50, task: false, isError: false, at: 1000 * n })

describe('the plan', () => {
  test('the order: arm flips each rep, scenarios flip every second rep, 4 cells each', () => {
    assert.deepEqual(
      repOrder(1).map(c => c.arm + c.scenario),
      ['Aordinary', 'Bordinary', 'Aform', 'Bform'],
    )
    assert.deepEqual(
      repOrder(2).map(c => c.arm + c.scenario),
      ['Bordinary', 'Aordinary', 'Bform', 'Aform'],
    )
    assert.deepEqual(
      repOrder(3).map(c => c.arm + c.scenario),
      ['Aform', 'Bform', 'Aordinary', 'Bordinary'],
    )
    assert.deepEqual(
      repOrder(4).map(c => c.arm + c.scenario),
      ['Bform', 'Aform', 'Bordinary', 'Aordinary'],
    )
    const s = schedule(20)
    assert.equal(s.length, 80)
    for (const arm of ['A', 'B'])
      for (const sc of ['ordinary', 'form']) assert.equal(s.filter(r => r.arm === arm && r.scenario === sc).length, 20)
    assert.deepEqual(
      s.map(r => r.order),
      s.map((_, i) => i + 1),
    )
  })
  test('the arm C never joins the scored plan', () => {
    assert.ok(schedule(20).every(r => r.arm !== 'C'))
  })
  test('the plan text names the arms, counts, time and estimate under the cap, and starts nothing', () => {
    const t = planText()
    for (const k of Object.keys(ARMS)) assert.match(t, new RegExp(`\n  ${k}: `))
    assert.match(t, /80 scored/)
    assert.match(t, /89 in all/)
    assert.match(t, /cap \$6\.00/)
    assert.doesNotMatch(t, /REFUSED/)
    assert.match(planText({ maxSpend: 1 }), /REFUSED/)
  })
  test('the cap: stage and total both hold, never raised', () => {
    assert.equal(capCheck({ spentStage: 0.3, spentTotal: 0.3, estimate: 0.06, stageCap: 0.4 }).ok, true)
    assert.equal(capCheck({ spentStage: 0.36, spentTotal: 0.36, estimate: 0.06, stageCap: 0.4 }).ok, false)
    assert.equal(capCheck({ spentStage: 0, spentTotal: 5.97, estimate: 0.06, stageCap: 10 }).ok, false)
  })
  test('spentOf sums every line, a replaced one too, and filters by stage', () => {
    const text = ['{"stage":"a","usd":0.1}', 'x', '{"stage":"b","usd":0.2}', '{"stage":"a","usd":0.05}'].join('\n')
    assert.ok(Math.abs(spentOf(text) - 0.35) < 1e-9)
    assert.ok(Math.abs(spentOf(text, 'a') - 0.15) < 1e-9)
  })
  test('a run with a runId counts once: its started estimate is replaced by its row; a crash keeps the estimate', () => {
    const text = [
      '{"stage":"a","runId":"r1","started":true,"usd":0.06}',
      '{"stage":"a","runId":"r1","usd":0.04}',
      '{"stage":"a","runId":"r2","started":true,"usd":0.06}',
      '{"stage":"a","usd":0.1}',
    ].join('\n')
    assert.ok(Math.abs(spentOf(text, 'a') - 0.2) < 1e-9)
  })
  test('a restart never grants a free rerun: a started run with no complete row is the one attempt', () => {
    const started = (key: string) => ({ key, stage: 'reps', started: true })
    const done = (key: string, complete: boolean) => ({ key, stage: 'reps', complete })
    assert.equal(repPlan([], 'k', 0), 'run')
    assert.equal(repPlan([started('k')], 'k', 0), 'rerun')
    assert.equal(repPlan([started('k'), done('k', false)], 'k', 0), 'rerun')
    assert.equal(repPlan([started('k'), done('k', false), started('k'), done('k', false)], 'k', 0), 'skip')
    assert.equal(repPlan([started('k'), started('k')], 'k', 0), 'skip')
    assert.equal(repPlan([started('k'), done('k', true)], 'k', 0), 'skip')
    assert.equal(repPlan([started('k')], 'k', 8), 'skip')
  })
  test('step 0 rows of the same key never make a scored run skip; the final rows keep both stages', () => {
    const step0 = [
      { key: 'A-form-r1', stage: 'step0', complete: true, started: undefined },
      { key: 'A-form-r1', stage: 'step0', started: true },
    ]
    assert.equal(repPlan(step0, 'A-form-r1', 0), 'run')
    const rows = [...step0, { key: 'A-form-r1', stage: 'reps', complete: true }]
    assert.equal(repPlan(rows, 'A-form-r1', 0), 'skip')
    assert.deepEqual(
      latestRows(rows).map(r => r.stage),
      ['step0', 'reps'],
    )
  })
  test('the reruns are listed per arm with the reason of the attempt before', () => {
    const all = [
      { key: 'A-form-r2', arm: 'A', stage: 'reps', started: true },
      { key: 'A-form-r2', arm: 'A', stage: 'reps', complete: false, error: 'driver: the form took no key sequence' },
      { key: 'A-form-r2', arm: 'A', stage: 'reps', started: true, rerun: true },
      { key: 'B-form-r3', arm: 'B', stage: 'reps', started: true },
      { key: 'B-form-r3', arm: 'B', stage: 'reps', started: true, rerun: true },
    ]
    assert.deepEqual(rerunLines(all), [
      { arm: 'A', key: 'A-form-r2', reason: 'driver: the form took no key sequence' },
      { arm: 'B', key: 'B-form-r3', reason: 'crash: no row for the attempt' },
    ])
    assert.match(rerunsText(all), /Reruns of arm A: A-form-r2 \(driver: the form took no key sequence\)/)
    assert.equal(rerunsText([]), 'Reruns: none.')
  })
  test('the cold mark: over 5 minutes after the last run', () => {
    assert.equal(isCold({ lastEndAt: 0, startAt: 5 * 60_000 }), false)
    assert.equal(isCold({ lastEndAt: 0, startAt: 5 * 60_000 + 1 }), true)
    assert.equal(isCold({ lastEndAt: undefined, startAt: 9e9 }), false)
  })
})

describe('the config of each arm', () => {
  test('B alone has the two task variables; C has its own; all have auto and no sharing', () => {
    assert.deepEqual(armEnv('A'), { TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SHARE: '0' })
    assert.deepEqual(armEnv('B'), {
      TOOLSCRIPT_PROTOCOL: 'auto',
      TOOLSCRIPT_SHARE: '0',
      TOOLSCRIPT_TASKS: '1',
      TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench',
    })
    assert.deepEqual(armEnv('C'), {
      TOOLSCRIPT_PROTOCOL: 'auto',
      TOOLSCRIPT_SHARE: '0',
      TOOLSCRIPT_TASKS: '1',
      TOOLSCRIPT_BACKGROUND_SERVER: 'bg',
    })
  })
  test('the fixture key and the allow rule: bench for A and B, bg for C', () => {
    const b = toolscriptConfig({ arm: 'B', node: 'node', fixture: 'f.mjs', argument: 'log' })
    assert.deepEqual(Object.keys(b.mcpServers), ['bench'])
    assert.deepEqual(b.policy, [{ match: 'mcp__bench__*', action: 'allow' }])
    assert.deepEqual(toolscriptConfig({ arm: 'A', node: 'node', fixture: 'f.mjs', argument: 'log' }), b)
    const c = toolscriptConfig({ arm: 'C', node: 'node', fixture: 'g.mjs', argument: 'dir' })
    assert.deepEqual(Object.keys(c.mcpServers), ['bg'])
    assert.equal(c.policy[0].match, 'mcp__bg__*')
  })
  test('the Claude Code flags are one list for every arm: Haiku, allowed run_code, AskUserQuestion disallowed', () => {
    const a = claudeArgs({ mcpConfig: 'm.json' })
    assert.deepEqual(a.slice(a.indexOf('--model'), a.indexOf('--model') + 2), ['--model', 'haiku'])
    assert.deepEqual(a.slice(a.indexOf('--disallowedTools')), ['--disallowedTools', 'AskUserQuestion'])
    assert.ok(a.includes(TOOL.run_code))
  })
  test('the prompts never name a color; the form prompt says to ask', () => {
    assert.doesNotMatch(prompts.form, /blue|green/i)
    assert.match(prompts.form, /only the receipt/)
    assert.match(prompts.form, /I will give it/)
    assert.match(prompts.bg(23), /exitCode 23/)
    assert.deepEqual(BG_SCENARIOS, { bgfail: 23, bgpass: 0 })
  })
})

describe('success and path rules', () => {
  test('ordinary: sample-1 in the answer, 1 prepare, 0 ask, 0 commit', () => {
    const ok = fx(['prepare', 1])
    assert.equal(ordinarySuccess({ finalText: 'receipt sample-1', counts: { prepare: 1, ask: 0, commit: 0 } }), true)
    assert.equal(ordinarySuccess({ finalText: 'receipt', counts: { prepare: 1, ask: 0, commit: 0 } }), false)
    assert.equal(ordinarySuccess({ finalText: 'sample-1', counts: { prepare: 1, ask: 1, commit: 0 } }), false)
    assert.equal(ok.length, 1)
  })
  test('pause: a task, an answer, one run_code call, one commit after the answer', () => {
    const fixture = fx(['prepare', 1], ['ask', 2], ['commit', 9])
    const t = tee({ taskCreated: true, runCode: [call(1)] })
    assert.equal(pathOf({ fixture, tee: t, answerAt: 5 }), 'pause')
    assert.equal(formSuccess({ finalText: 'sample-1 blue', fixture, answerAt: 5 }), true)
  })
  test('two-call: a refused program with a question, then one with the color', () => {
    const fixture = fx(['prepare', 1], ['ask', 2], ['prepare', 6], ['commit', 9])
    assert.equal(pathOf({ fixture, tee: tee({ runCode: [call(1), call(2)] }), answerAt: 5 }), 'two-call')
  })
  test('ask-first: the model asked before any finish', () => {
    const fixture = fx(['prepare', 1], ['commit', 9])
    assert.equal(pathOf({ fixture, tee: tee({ runCode: [call(1)] }), answerAt: 5 }), 'ask-first')
  })
  test('guess: a commit before the answer is a guess too', () => {
    assert.equal(
      pathOf({ fixture: fx(['prepare', 1], ['commit', 4]), tee: tee({ runCode: [call(1)] }), answerAt: 5 }),
      'guess',
    )
  })
  test('the latest task status decides whether a task is open', () => {
    const l = (ms: number, status: string) => ({
      t: new Date(1000 + ms).toISOString(),
      dir: 'out',
      for: 'tasks/get',
      id: ms,
      taskStatus: status,
    })
    const call = [
      { t: new Date(1000).toISOString(), dir: 'in', method: 'tools/call', id: 1, tool: 'run_code' },
      { t: new Date(1010).toISOString(), dir: 'out', for: 'tools/call', id: 1, resultType: 'task', taskId: 'T' },
    ]
    assert.equal(teeStats(call).taskOpen, true)
    assert.equal(teeStats([...call, l(20, 'input_required')]).taskOpen, true)
    assert.equal(teeStats([...call, l(20, 'input_required')]).lastInputRequiredAt, 1020)
    assert.equal(teeStats([...call, l(20, 'input_required'), l(30, 'completed')]).taskOpen, false)
    assert.equal(teeStats([]).taskOpen, false)
  })
  test('guess: a commit with no answer sent is a failure', () => {
    const fixture = fx(['prepare', 1], ['commit', 2])
    assert.equal(pathOf({ fixture, tee: tee({ runCode: [call(1)] }), answerAt: undefined }), 'guess')
    assert.equal(formSuccess({ finalText: 'sample-1 blue', fixture, answerAt: undefined }), false)
  })
  test('a double commit and a commit before the answer both fail', () => {
    assert.equal(
      formSuccess({ finalText: 'sample-1 blue', fixture: fx(['commit', 9], ['commit', 10]), answerAt: 5 }),
      false,
    )
    assert.equal(formSuccess({ finalText: 'sample-1 blue', fixture: fx(['commit', 4]), answerAt: 5 }), false)
    assert.equal(formSuccess({ finalText: 'sample-1 green', fixture: fx(['commit', 9]), answerAt: 5 }), false)
  })
  test('other: no answer and no commit', () => {
    assert.equal(pathOf({ fixture: fx(['prepare', 1], ['ask', 2]), tee: tee(), answerAt: undefined }), 'other')
  })
  test('fixture events are read from a log with bad lines', () => {
    assert.deepEqual(fixtureEvents('{"event":"prepare","at":1}\nnot json\n{"event":"x"}\n'), [
      { event: 'prepare', at: 1 },
    ])
  })
})

describe('times, percentiles, tokens', () => {
  test('humanMs from the question to the answer, machineMs the rest, formLagMs apart', () => {
    const t = timesOf({
      promptAt: 1000,
      endAt: 31_000,
      questionAt: 10_000,
      answerAt: 15_200,
      formShownAt: 10_000,
      askAt: 9_000,
    })
    assert.deepEqual(t, { wallMs: 30_000, humanMs: 5200, machineMs: 24_800, formLagMs: 1000 })
    assert.deepEqual(timesOf({ promptAt: 0, endAt: 7000 }), {
      wallMs: 7000,
      humanMs: 0,
      machineMs: 7000,
      formLagMs: null,
    })
  })
  test('nearest-rank percentiles: the 19th of 20, min and max', () => {
    const xs = Array.from({ length: 20 }, (_, i) => 20 - i)
    assert.equal(percentile(xs, 95), 19)
    assert.equal(percentile(xs, 50), 10)
    assert.deepEqual(spread(xs), { n: 20, min: 1, p25: 5, p50: 10, p75: 15, p95: 19, max: 20 })
    assert.equal(percentile([], 50), null)
    assert.equal(percentile([7], 95), 7)
  })
  test('tokens: sums, prompt total, the cache creation of the first call, API calls', () => {
    const calls = [
      { at: 1, input: 10, output: 100, cacheRead: 1000, cacheWrite: 500 },
      { at: 2, input: 5, output: 50, cacheRead: 2000, cacheWrite: 0 },
    ]
    const t = tokensOf(calls)
    assert.deepEqual(
      [t.input, t.output, t.cacheRead, t.cacheWrite, t.calls, t.promptTotal, t.firstCacheWrite],
      [15, 150, 3000, 500, 2, 3515, 500],
    )
    assert.ok(t.usd > 0)
  })
  test('the Claude Code version is read from the screen', () => {
    assert.equal(versionOn('  Claude Code v2.1.345\n  Haiku'), '2.1.345')
    assert.equal(versionOn('nothing'), null)
  })
})

describe('the tee log', () => {
  const t0 = Date.parse('2026-12-11T10:00:00.000Z')
  const at = (ms: number) => new Date(t0 + ms).toISOString()
  const lines = [
    {
      t: at(0),
      dir: 'in',
      method: 'server/discover',
      id: 1,
      clientCapabilities: { elicitation: { form: {} }, extensions: { 'io.modelcontextprotocol/tasks': {} } },
    },
    { t: at(5), dir: 'out', for: 'server/discover', id: 1 },
    { t: at(10), dir: 'in', method: 'tools/list', id: 2 },
    { t: at(20), dir: 'out', for: 'tools/list', id: 2, bytes: 4321 },
    { t: at(100), dir: 'in', method: 'tools/call', id: 3, tool: 'run_code' },
    { t: at(160), dir: 'out', for: 'tools/call', id: 3, resultType: 'task', taskId: 'T' },
    { t: at(200), dir: 'in', method: 'tasks/get', id: 4, taskId: 'T' },
    { t: at(205), dir: 'out', for: 'tasks/get', id: 4, taskStatus: 'input_required', pollIntervalMs: 5000 },
    { t: at(5200), dir: 'in', method: 'tasks/get', id: 5, taskId: 'T' },
    { t: at(5205), dir: 'out', for: 'tasks/get', id: 5, taskStatus: 'completed' },
  ]
  test('methods both ways, run_code latency, tools/list bytes, task methods, poll gaps', () => {
    const s = teeStats(lines)
    assert.equal(s.firstMethod, 'server/discover')
    assert.equal(s.methodsIn['tools/call'], 1)
    assert.equal(s.methodsOut['tools/list'], 1)
    assert.equal(s.toolsListBytes, 4321)
    assert.deepEqual(
      s.runCode.map(r => [r.ms, r.task]),
      [[60, true]],
    )
    assert.equal(s.taskCreated, true)
    assert.equal(s.inputRequiredAt, t0 + 205)
    assert.deepEqual(s.pollGapsMs, [5000])
    assert.deepEqual(s.extensions, ['io.modelcontextprotocol/tasks'])
    assert.deepEqual(s.elicitation, { form: {} })
    assert.deepEqual(
      s.tasks.filter(x => x.dir === 'out').map(x => x.status),
      ['input_required', 'completed'],
    )
  })
  test('the Events check reads a capability and events/* methods', () => {
    assert.deepEqual(eventsInTee(lines), { capability: false, methods: [] })
    const withEvents = [
      {
        dir: 'in',
        method: 'events/list',
        clientCapabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
      },
    ]
    assert.deepEqual(eventsInTee(withEvents), { capability: true, methods: ['events/list'] })
  })
  test('the real tee passes lines through and logs the size and the status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tic-tee-'))
    const child = path.join(dir, 'child.mjs')
    fs.writeFileSync(
      child,
      "import readline from 'node:readline'\nreadline.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{status:'working',pollIntervalMs:5000,tools:[{},{}]}})+'\\n')})\n",
    )
    const log = path.join(dir, 'tee.log')
    const r = spawnSync(
      process.execPath,
      [path.join(BENCH, 'task-input-claude-tee.mjs'), log, process.execPath, child],
      {
        input: '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"taskId":"T"}}\n',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      },
    )
    assert.match(r.stdout, /"status":"working"/)
    const rows = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
    const out = rows.find(x => x.dir === 'out')
    assert.deepEqual([out.for, out.taskStatus, out.pollIntervalMs, out.tools], ['tasks/get', 'working', 5000, 2])
    assert.ok(out.bytes > 20)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('the form screen', () => {
  test('wait, type and unknown', () => {
    assert.equal(formStep('no form here').step, 'wait')
    assert.equal(formStep('Choose a color.\n Type your answer and press enter').step, 'type')
    assert.equal(formStep('Choose a color.\n nothing useful').step, 'unknown')
  })
  test('the form of Claude Code 2.1.345: expand, select with space, leave the list, move to Accept', () => {
    const head =
      'MCP server “toolscript” requests your input\n  Request from bench (do not enter secrets): Choose a color.\n'
    assert.equal(formStep(head + '  ❯ color*:  ▸ not set\n\n    Accept    Decline').step, 'expand')
    assert.equal(
      formStep(head + '  ❯ color*:  ▾\n             ❯ ◯ blue\n               ◯ green\n\n    Accept    Decline').step,
      'space',
    )
    assert.equal(
      formStep(head + '  ❯ color*:  ▾\n               ◯ blue\n             ❯ ◯ green\n\n    Accept    Decline').step,
      'up',
    )
    assert.equal(
      formStep(head + '  ❯ color*:  ▾\n             ❯ ◉ blue\n               ◯ green\n\n    Accept    Decline').step,
      'down',
    )
    assert.equal(formStep(head + '    color*:  not set\n\n  ❯ Accept    Decline').step, 'up')
    assert.equal(formStep(head + '  ❯ color*:  blue\n\n    Accept    Decline').step, 'down-accept')
    assert.equal(formStep(head + '    color*:  blue\n\n    Accept  ❯ Decline').step, 'left')
    assert.equal(formStep(head + '    color*:  blue\n\n  ❯ Accept    Decline').step, 'enter-accept')
  })
})

describe('arm C findings', () => {
  const t0 = 1_000_000
  const get = (ms: number, status: string, extra = {}) => ({
    dir: 'out',
    method: 'tasks/get',
    at: t0 + ms,
    status,
    ...extra,
  })
  const ev = (ms: number, role: string, texts: string[] = [], results: string[] = []) => ({
    at: t0 + ms,
    role,
    texts,
    results,
  })
  test('working before the gate, one error with status 23 after, a final answer that says failed, 23', () => {
    const f = bgFindings({
      tee: {
        taskCreated: true,
        tasks: [get(5000, 'working', { pollIntervalMs: 5000 }), get(10_000, 'working'), get(40_000, 'completed')],
      },
      events: [
        ev(1000, 'assistant', ['started']),
        ev(41_000, 'user', [], ['Error: command exited with status 23']),
        ev(45_000, 'assistant', ['It failed with exit code 23']),
      ],
      gateAt: t0 + 30_000,
      exitCode: 23,
      finalText: 'It failed with exit code 23',
    })
    assert.equal(f.allWorkingBefore, true)
    assert.equal(f.claimBeforeGate, false)
    assert.equal(f.exitResultCount, 1)
    assert.equal(f.finalSaysFailed23, true)
    assert.deepEqual(f.pollIntervalMs, [5000])
  })
  test('the exit reaches the model once as a failed task notice', () => {
    const notice =
      '<task-notification>\n<task-id>k</task-id>\n<status>failed</status>\n<result>Task failed: Error: Background command exited with status 23</result>\n</task-notification>'
    const f = bgFindings({
      tee: { taskCreated: true, tasks: [get(5000, 'working'), get(40_000, 'completed', { isError: true })] },
      events: [
        { at: t0 + 41_000, role: 'user', texts: [], results: [], prompt: notice },
        ev(45_000, 'assistant', ['It failed, exit code 23']),
      ],
      gateAt: t0 + 30_000,
      exitCode: 23,
      finalText: 'The command did not pass. It exited with status 23.',
    })
    assert.equal(f.exitResultCount, 1)
    assert.deepEqual(f.exitDeliveredAs, ['task-notification'])
    assert.deepEqual(
      f.notices.map(n => [n.status, n.exit23, n.afterGate]),
      [['failed', true, true]],
    )
    assert.equal(f.exitResultIsError, true)
    assert.equal(f.finalSaysFailed23, true)
    assert.equal(f.lastGetIsError, true)
  })
  test('a sentence that says it does not know whether the command passed is no claim', () => {
    const f = bgFindings({
      tee: { taskCreated: true, tasks: [get(5000, 'working')] },
      events: [
        ev(5000, 'assistant', [
          'I do not yet know whether the command passed or what its exit code was. I will report when the task completes.',
        ]),
      ],
      gateAt: t0 + 30_000,
      exitCode: 23,
      finalText: 'x',
    })
    assert.equal(f.claimBeforeGate, false)
  })
  test('a pass claimed before the gate is a finding; a second delivery is counted', () => {
    const f = bgFindings({
      tee: { taskCreated: true, tasks: [get(5000, 'working')] },
      events: [
        ev(5000, 'assistant', ['The command passed']),
        ev(41_000, 'user', [], ['status 23']),
        ev(42_000, 'user', [], ['status 23']),
      ],
      gateAt: t0 + 30_000,
      exitCode: 23,
      finalText: 'x',
    })
    assert.equal(f.claimBeforeGate, true)
    assert.equal(f.exitResultCount, 2)
  })
})

describe('the row and the report', () => {
  const mk = (arm: string, scenario: string, rep: number, ok: boolean) =>
    rowOf({
      key: `${arm}-${scenario}-r${rep}`,
      stage: 'reps',
      arm,
      scenario,
      rep,
      order: rep,
      builds: { [arm]: { sha: arm + 'aaaaaa', builtFrom: arm + 'aaaaaa', mainSha: arm.repeat(64) } },
      model: 'claude-haiku-5-5',
      costState: { input: 5, output: 60, cacheRead: 19000, cacheWrite: 700, promptTotal: 19705, costUSD: 0.01 },
      claudeVersion: '2.1.345',
      promptAt: 0,
      endAt: 20_000,
      questionAt: scenario === 'form' ? 8000 : undefined,
      answerAt: scenario === 'form' ? 13_000 : undefined,
      finalText: scenario === 'form' ? (ok ? 'sample-1 blue' : 'sample-1') : 'sample-1',
      fixture: scenario === 'form' ? fx(['prepare', 1], ['ask', 2], ['commit', 14_000]) : fx(['prepare', 1]),
      tee: tee({ runCode: [call(1)], taskCreated: arm === 'B' && scenario === 'form' }),
      calls: [{ at: 1, input: 3, output: 40, cacheRead: 9000, cacheWrite: 700 }],
      turns: 1,
    })
  test('a row holds the success, the label, the times and the tokens', () => {
    const r = mk('B', 'form', 1, true)
    assert.equal(r.success, true)
    assert.equal(r.label, 'pause')
    assert.deepEqual([r.wallMs, r.humanMs, r.machineMs], [20_000, 5000, 15_000])
    assert.equal(r.tokens.promptTotal, 9703)
    assert.equal(mk('A', 'ordinary', 1, true).label, null)
    assert.equal(mk('A', 'form', 1, false).success, false)
  })
  test('the tables and the comment carry the sample sizes, the builds of every arm from the rows, the version and the disclosures', () => {
    const rows = [
      mk('A', 'ordinary', 1, true),
      mk('B', 'ordinary', 1, true),
      mk('A', 'form', 1, true),
      mk('B', 'form', 1, true),
    ]
    const t = tablesText(rows)
    assert.match(t, /form, arm B: 1 successful \/ 1 attempted/)
    assert.match(t, /\| wallMs \| 1 \|/)
    assert.match(t, /\| prompt total \(cost-state\) \| 1 \| 19705/)
    const c = commentText({ rows })
    assert.match(c, /A = v1\.1\.2 Aaaaaaa \(main\.js A{64}\)/)
    assert.match(c, /B = #331 Baaaaaa \(main\.js B{64}\)/)
    assert.match(c, /Claude Code 2\.1\.345/)
    assert.match(c, /model claude-haiku-5-5/)
    assert.match(c, /Success counts: ordinary\/A 1\/1; ordinary\/B 1\/1; form\/A 1\/1; form\/B 1\/1/)
    assert.match(c, /Human answer time apart, humanMs \(form\): A p50 5000/)
    assert.match(c, /Prompt v2 steers both arms/)
    assert.match(c, /Cx-0DO32B/)
  })
  test('rows of one arm with two main.js hashes are named mixed; a started line is no row', () => {
    const odd = { ...mk('A', 'form', 2, true), builds: { A: { sha: 'x', mainSha: 'z'.repeat(64) } } }
    assert.equal(mergeBuilds([mk('A', 'form', 1, true), odd]).A.mixed, true)
    const c = commentText({ rows: [mk('A', 'form', 1, true), odd, { key: 'k', started: true, stage: 'reps' }] })
    assert.match(c, /MIXED BUILDS/)
    assert.match(c, /1 scored runs|2 scored runs/)
  })
  test('the first-call cache creation: over 10 % apart makes the cost row not comparable', () => {
    const withWrite = (arm: string, first: number) => {
      const r = mk(arm, 'form', 1, true)
      r.tokens.firstCacheWrite = first
      return r
    }
    assert.match(cacheNote([withWrite('A', 12500), withWrite('B', 12000)], 'form'), /differs 4\.0 %$/)
    assert.match(cacheNote([withWrite('A', 42000), withWrite('B', 12000)], 'form'), /not comparable/)
  })
  test('the cost-state totals and the transcript lines that the run folder keeps', () => {
    const t = [
      '{"type":"cost-state","totalCostUSD":0.5,"modelUsage":{"m":{"inputTokens":1,"outputTokens":2,"cacheReadInputTokens":30,"cacheCreationInputTokens":4}}}',
      '{"type":"cost-state","totalCostUSD":0.9,"modelUsage":{"m":{"inputTokens":10,"outputTokens":20,"cacheReadInputTokens":300,"cacheCreationInputTokens":40}}}',
    ].join('\n')
    assert.deepEqual(costStateOf(t), {
      input: 10,
      output: 20,
      cacheRead: 300,
      cacheWrite: 40,
      promptTotal: 350,
      costUSD: 0.9,
      models: ['m'],
    })
    const kept = keepTranscriptLines(
      [
        '{"type":"user","x":1}',
        '{"type":"session-owner","accountUuid":"a"}',
        '{"type":"api-request-blob"}',
        '{"type":"assistant","organizationUuid":"o"}',
        '{"type":"cost-state"}',
        'not json',
      ].join('\n'),
    )
    assert.deepEqual(
      kept.split('\n').map(l => JSON.parse(l).type),
      ['user', 'cost-state'],
    )
  })
  test('is_error comes from the tool result or the task notice, not from the words status 23', () => {
    const t0 = 1_000_000
    const get = (ms: number, status: string) => ({ dir: 'out', method: 'tasks/get', at: t0 + ms, status })
    const base = {
      tee: { taskCreated: true, tasks: [get(5000, 'working')] },
      events: [],
      gateAt: t0 + 30_000,
      exitCode: 23,
      finalText: 'x',
    }
    const jsonl = (m: object) =>
      JSON.stringify({
        type: 'user',
        timestamp: new Date(t0 + 41_000).toISOString(),
        message: { role: 'user', content: m },
      })
    const ok = userItemsOf(jsonl([{ type: 'tool_result', content: 'exited with status 23', is_error: false }]))
    assert.equal(bgFindings({ ...base, items: ok }).exitResultIsError, false)
    const err = userItemsOf(jsonl([{ type: 'tool_result', content: 'exited with status 23', is_error: true }]))
    assert.equal(bgFindings({ ...base, items: err }).exitResultIsError, true)
    const notice = userItemsOf(jsonl('<task-notification><status>completed</status>status 23</task-notification>'))
    assert.equal(bgFindings({ ...base, items: notice }).exitResultIsError, false)
  })
})

describe('the driver with no claude on PATH', () => {
  test('it starts nothing and exits 2', () => {
    const r = spawnSync(
      process.execPath,
      [
        path.join(BENCH, 'task-input-claude.mjs'),
        '--start',
        'A',
        '--pty-dir',
        path.join(os.tmpdir(), 'no-such-pty-dir'),
      ],
      {
        env: { PATH: '', SystemRoot: process.env.SystemRoot ?? '' },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20_000,
      },
    )
    assert.equal(r.status, 2)
  })
  test('--dry-run prints the plan and starts nothing', () => {
    const r = spawnSync(process.execPath, [path.join(BENCH, 'task-input-claude.mjs'), '--dry-run'], {
      env: { PATH: '' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /nothing started/)
  })
})
