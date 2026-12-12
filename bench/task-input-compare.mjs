// Compare a tagged host and the prototype, in separate stdio processes, on the same local fixture.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { within } from '../tests/modern-client.mjs'

import { startInputHost } from './task-input-host.mjs'

const [base, head, count = '30'] = process.argv.slice(2)
if (!base || !head || !/^\d+$/.test(count) || Number(count) < 1 || Number(count) > 30)
  throw new Error('usage: node bench/task-input-compare.mjs <v1.1.2 main.js> <candidate main.js> [1..30 reps]')
const parent = mkdtempSync(path.join(os.tmpdir(), 'ts-task-compare-'))
const userAnswer = 'blue'
const prepare = 'return await call("mcp__bench__prepare", {})'
const combined =
  'const s = await call("mcp__bench__prepare", {}); return await call("mcp__bench__finish", {receipt:s.receipt})'
const summary = r => r.content.map(b => b.text).join('\n')
const children = []
async function sample(arm, host, mode) {
  const before = host.events().length
  const visible = []
  let rpcs = 0
  const send = async (method, params) => {
    rpcs++
    const reply = await host.client.request(method, params)
    assert.ok(!reply.error, JSON.stringify(reply))
    return reply.result
  }
  const call = code => {
    const args = { code }
    visible.push(JSON.stringify(args))
    return send('tools/call', { name: 'run_code', arguments: args })
  }
  const begin = performance.now()
  let result = await call(mode === 'control' || mode === 'split' ? prepare : combined)
  const firstMs = performance.now() - begin
  let questionMs = null
  if (mode === 'split') {
    assert.equal(result.isError === true, false, summary(result))
    const first = summary(result)
    visible.push(first)
    const receipt = first.match(/"receipt"\s*:\s*"([^"]+)"/)?.[1]
    assert.equal(receipt, 'sample-1', first)
    assert.ok(first.includes('Choose a color.'), first)
    questionMs = performance.now() - begin
    result = await call(
      'return await call("mcp__bench__finish", ' + JSON.stringify({ receipt, color: userAnswer }) + ')',
    )
  } else if (mode === 'task') {
    assert.equal(result.resultType, 'task', JSON.stringify(result))
    const taskId = result.taskId
    const pending = await send('tasks/get', { taskId })
    assert.equal(pending.status, 'input_required')
    const keys = Object.keys(pending.inputRequests)
    assert.equal(keys.length, 1)
    const prompt = pending.inputRequests[keys[0]]
    assert.ok(prompt.params.message.includes('Choose a color.'), prompt.params.message)
    assert.deepEqual(
      host
        .events()
        .slice(before)
        .map(row => row.event),
      ['prepare', 'ask'],
    )
    questionMs = performance.now() - begin
    await send('tasks/update', {
      taskId,
      inputResponses: { [keys[0]]: { action: 'accept', content: { color: userAnswer } } },
    })
    let state
    do {
      await sleep((state ?? pending).pollIntervalMs ?? 100)
      state = await send('tasks/get', { taskId })
      assert.ok(performance.now() - begin < 15000, 'Timed out waiting for a completed task')
    } while (state.status === 'working' || state.status === 'input_required')
    assert.equal(state.status, 'completed', JSON.stringify(state))
    result = state.result
  }
  const totalMs = performance.now() - begin
  const final = summary(result)
  visible.push(final)
  const rows = host.events().slice(before)
  const events = rows.map(row => row.event)
  const commitAt = rows.find(row => row.event === 'commit')?.at
  const commitMs = commitAt === undefined ? null : commitAt - (performance.timeOrigin + begin)
  if (mode === 'refusal') {
    assert.equal(result.isError, true, final)
    assert.deepEqual(events, ['prepare', 'ask'])
  } else {
    assert.ok(!result.isError, final)
    assert.ok(final.includes('sample-1'), final)
    if (mode !== 'control') assert.ok(final.includes('"blue"'), final)
    assert.deepEqual(
      events,
      mode === 'task' ? ['prepare', 'ask', 'commit'] : mode === 'split' ? ['prepare', 'commit'] : ['prepare'],
    )
  }
  return { arm, mode, firstMs, questionMs, totalMs, commitMs, rpcs, events, visible }
}
try {
  const old = startInputHost(parent, base, false)
  children.push(old)
  const candidate = startInputHost(parent, head, true)
  children.push(candidate)
  for (const h of [old, candidate]) assert.ok(!(await h.client.discover()).error)
  const pairs = [
    ['1.1.2', old, 'split'],
    ['prototype', candidate, 'task'],
    ['1.1.2', old, 'control'],
    ['prototype', candidate, 'control'],
  ]
  console.log(JSON.stringify({ diagnostic: await sample('1.1.2', old, 'refusal') }))
  for (let rep = -2; rep < Number(count); rep++) {
    for (const row of rep % 2 ? [...pairs].reverse() : pairs) {
      const sampleRow = await sample(...row)
      if (rep >= 0) console.log(JSON.stringify({ rep: rep + 1, ...sampleRow }))
    }
  }
} finally {
  for (const { child } of children) child.stdin.end()
  await Promise.all(
    children.map(({ child, exit }) =>
      within(exit, 3000, 'host shutdown').catch(async () => {
        child.kill()
        await exit
      }),
    ),
  )
  rmSync(parent, { recursive: true, force: true })
}
