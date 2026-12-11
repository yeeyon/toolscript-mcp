import assert from 'node:assert/strict'
import test from 'node:test'
import { createTasks, type FormRequest } from '../src/host/mcptasks.ts'

const form = {
  method: 'elicitation/create',
  params: { mode: 'form', message: 'Approve', requestedSchema: { type: 'object', properties: {} } },
} as const satisfies FormRequest

test('retains a bounded number of tasks and clears outstanding waits at shutdown', async () => {
  const tasks = createTasks()
  try {
    const held = await Promise.all(
      Array.from({ length: 32 }, () =>
        tasks.run(async (ask, signal) => {
          await ask(form, signal)
          return { content: [] }
        }),
      ),
    )
    assert.equal(new Set(held.map(task => task.taskId)).size, 32)
    for (const handle of held) {
      assert.equal(handle.resultType, 'task')
      const task = tasks.get(String(handle.taskId))
      assert.equal(task.status, 'input_required')
      assert.equal(task.ttlMs, 10 * 60_000)
    }
    const full = await tasks.run(async (ask, signal) => {
      assert.equal(await ask(form, signal), undefined)
      return { content: [], isError: true }
    })
    assert.equal(full.isError, true)
    tasks.stop()
    assert.throws(() => tasks.get(String(held[0]?.taskId)), /not found or expired/)
  } finally {
    tasks.stop()
  }
})

test('a task that follows a background command polls slowly', async () => {
  const tasks = createTasks()
  try {
    let promoted: boolean | undefined
    const release = Promise.withResolvers<void>()
    const handle = await tasks.run(async (_ask, _signal, background) => {
      promoted = background()
      await release.promise
      return { content: [{ type: 'text', text: 'done' }] }
    })
    assert.equal(promoted, true)
    assert.equal(handle.resultType, 'task')
    const working = tasks.get(String(handle.taskId))
    assert.equal(working.status, 'working')
    assert.equal(working.pollIntervalMs, 1000)
    release.resolve()
    await new Promise(resolve => setImmediate(resolve))
    const finished = tasks.get(String(handle.taskId))
    assert.equal(finished.status, 'completed')
    assert.deepEqual(tasks.get(String(handle.taskId)).result, finished.result)
  } finally {
    tasks.stop()
  }
})

test('a run that cannot be made a task is told so, and its signal tells a cancel from an expiry', async () => {
  const tasks = createTasks()
  try {
    const held = await Promise.all(
      Array.from({ length: 32 }, () =>
        tasks.run(async (ask, signal) => {
          await ask(form, signal)
          return { content: [] }
        }),
      ),
    )
    const answer = await tasks.run(async (_ask, _signal, background) => ({
      content: [{ type: 'text', text: String(background()) }],
    }))
    assert.equal(answer.resultType, undefined)
    assert.equal(answer.content?.[0]?.type === 'text' && answer.content[0].text, 'false')
    tasks.stop()
    assert.equal(held.length, 32)
    let reason: unknown
    const release = Promise.withResolvers<void>()
    const handle = await tasks.run(async (_ask, signal, background) => {
      background()
      signal.addEventListener('abort', () => ((reason = signal.reason), release.resolve()), { once: true })
      await release.promise
      return { content: [] }
    })
    tasks.cancel(String(handle.taskId))
    await release.promise
    assert.equal(reason, 'cancelled')
  } finally {
    tasks.stop()
  }
})
