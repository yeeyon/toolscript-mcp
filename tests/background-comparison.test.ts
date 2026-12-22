import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import {
  cliVersion,
  compare,
  matchesVersion,
  measure,
  schedule,
  usageOf,
  wrongExit,
} from '../bench/background-comparison.mjs'

test('the Claude benchmark pins the CLI, alternates the order and previews all eight sessions without login', () => {
  assert.ok(matchesVersion('2.1.355 (Claude Code)\n'))
  for (const v of ['2.1.347', '2.1.3550', '2.1.355-preview', '2.1.356']) assert.ok(!matchesVersion(v))
  const preview = spawnSync(
    process.execPath,
    ['bench/background-cutoff.mjs', '--dry-run', '--claude', 'nonexistent', '--reps', '2'],
    { encoding: 'utf8' },
  )
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.cliVersion, '2.1.355')
  assert.equal(plan.runs, 16)
  assert.equal(plan.sessionsStarted, 0)
  assert.deepEqual(plan.cells, schedule(1))
  assert.deepEqual(
    schedule(2).map(({ arm }: { arm: string }) => arm),
    ['auto', 'poll', 'auto', 'poll', 'auto', 'poll', 'auto', 'poll'],
  )
})

const ordinary = {
  method: 'tools/call',
  version: '2026-07-28',
  clientCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
}
const handle = { for: 'tools/call', resultType: 'task', taskId: 'a', t: new Date(90_010).toISOString() }
const get = { method: 'tasks/get', taskId: 'a' }
const done = { for: 'tasks/get', taskStatus: 'completed', taskId: 'a' }
const calls = [
  { event: 'start', at: 10 },
  { event: 'exit', at: 180_010, exitCode: 23 },
  { event: 'read', at: 180_015 },
]
const log = [ordinary, handle, get, done]
const sample = { arm: 'auto', seconds: 180, calls, log, sent: 0, answered: 180_020 }

test('a long job needs one verified exit, a real handle and a matching completion before the answer', () => {
  assert.ok(measure(sample).valid)
  assert.equal(measure(sample).exitToAnswerMs, 10)
  assert.equal(measure(sample).wallMs, 180_020)
  // A second program that starts nothing counts as a cost and does not drop the run.
  const extra = measure({ ...sample, log: [...log, ordinary] })
  assert.ok(extra.valid)
  assert.equal(extra.toolCalls, 2)
  for (const changes of [
    { calls: [calls[0], ...calls] },
    { calls: calls.slice(0, 2) },
    { calls: [calls[0], { ...calls[1], exitCode: 0 }, calls[2]] },
    { answered: 180_000 },
    { log: [ordinary] },
    { log: [ordinary, handle, get] },
    { log: [ordinary, handle, get, { ...done, taskId: 'b' }] },
    { log: [ordinary, { ...handle, t: new Date(90_009).toISOString() }, get, done] },
    { log: [{ method: 'tools/call' }, handle, get, done] },
    { log: [...log, handle] },
    { arm: 'poll' },
    { seconds: 30 },
  ])
    assert.equal(measure({ ...sample, ...changes }).valid, false, JSON.stringify(changes))
  for (const seconds of [30, 90, 180, 300]) {
    assert.equal(measure({ ...sample, seconds }).valid, seconds >= 90)
    assert.equal(measure({ ...sample, seconds, log: [ordinary] }).valid, seconds <= 90)
    assert.ok(measure({ ...sample, seconds, arm: 'poll', log: [ordinary] }).valid)
  }
})

test('a wrong exit code counts anywhere in a text, and an opening of the old protocol is named', () => {
  for (const text of ['EXIT=0', 'Verified: EXIT=0', 'EXIT=23 or EXIT=1', 'EXIT=-1', 'EXIT=230'])
    assert.ok(wrongExit(text), text)
  for (const text of ['EXIT=23', 'I reply EXIT=<integer> later', '', undefined])
    assert.ok(!wrongExit(text), String(text))
  assert.equal(measure(sample).legacy, false)
  assert.equal(measure({ ...sample, log: [{ method: 'initialize' }, ordinary] }).legacy, true)
})

test('token totals include both cache buckets and reject missing usage', () => {
  const u = { inputTokens: 20, cacheReadInputTokens: 40, cacheCreationInputTokens: 60, outputTokens: 10 }
  assert.deepEqual(usageOf({ haiku: u }, 2), {
    input: 20,
    cacheRead: 40,
    cacheWrite: 60,
    output: 10,
    promptTokens: 120,
    totalTokens: 130,
    apiCalls: 2,
  })
  const bad = [undefined, {}, { haiku: {} }, { haiku: { ...u, inputTokens: -1 } }, { haiku: { ...u, outputTokens: 0 } }]
  for (const usage of [...bad, { haiku: u, other: u }]) assert.equal(usageOf(usage, 2), null)
  assert.equal(usageOf({ haiku: u }, 0), null)
})

test('a comparison keeps speed and token deltas separate and rejects missing, invalid, duplicate or mixed cells', () => {
  const rows = [1, 2].flatMap(rep =>
    schedule(rep).map(({ seconds, arm }: { seconds: number; arm: string }) => ({
      seconds,
      arm,
      rep,
      model: 'claude-haiku-5-5',
      version: cliVersion,
      correct: true,
      handles: 0,
      apiCalls: 3,
      toolCalls: 1,
      taskGets: 0,
      promptTokens: 100,
      output: arm === 'auto' ? 30 : 40,
      totalTokens: arm === 'auto' ? 130 : 140,
      wallMs: seconds * 1000 + rep * 100,
      exitToAnswerMs: rep * 100,
    })),
  )
  const report = compare(rows, 2)
  assert.deepEqual(report.summary[0].exitToAnswerMs, { median: 150, p95: 200 })
  assert.equal(report.autoMinusPoll[0].totalTokens, -10)
  assert.equal(report.autoMinusPoll[0].wallMs, 0)
  assert.throws(() => compare(rows.slice(1), 2))
  for (const changes of [{ rep: 2 }, { version: '2.1.345' }, { model: 'other' }, { correct: false }, { wallMs: NaN }])
    assert.throws(() => compare([{ ...rows[0], ...changes }, ...rows.slice(1)], 2))
})
