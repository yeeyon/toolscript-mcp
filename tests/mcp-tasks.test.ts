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
