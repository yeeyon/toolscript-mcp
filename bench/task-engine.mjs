// The task state of the Tasks POC (issue #91): `createEngine` runs bench/long-job.mjs jobs as tasks and keeps their records. The task
// server of bench/task-server.mjs uses it in its own process (the `task` arm) or over the socket of bench/task-keeper.mjs (the
// `task-keeper` form of the exit cell). Plain Node, no SDK.

import { randomUUID } from 'node:crypto'
import { startJob } from './long-job.mjs'

const stamp = () => new Date().toISOString()

/** A record of a task without the job handle: what the server turns into a `tasks/get` view. */
const plain = task => ({
  taskId: task.taskId,
  status: task.status,
  statusMessage: task.statusMessage,
  createdAt: task.createdAt,
  lastUpdatedAt: task.lastUpdatedAt,
  ...(task.result === undefined ? {} : { result: task.result }),
})

export const createEngine = ({ onSettle, everyMs } = {}) => {
  const tasks = new Map()
  const jobs = new Map()
  const settle = (task, status, fields) => {
    Object.assign(task, { status, lastUpdatedAt: stamp() }, fields)
    jobs.delete(task.taskId)
    onSettle?.(plain(task))
  }
  return {
    start: ({ seconds, id }) => {
      const task = {
        taskId: randomUUID(),
        status: 'working',
        statusMessage: 'The job is running.',
        createdAt: stamp(),
        lastUpdatedAt: stamp(),
      }
      tasks.set(task.taskId, task)
      const job = startJob({
        seconds,
        id,
        everyMs,
        progress: (n, total) => {
          task.statusMessage = `The job is running: ${n} of ${total} s.`
          task.lastUpdatedAt = stamp()
        },
      })
      jobs.set(task.taskId, job)
      job.done.then(r => {
        if (r.cancelled) return settle(task, 'cancelled', { statusMessage: 'Cancelled by the client.' })
        return settle(task, 'completed', {
          statusMessage: 'The job ended.',
          result: { content: [{ type: 'text', text: String(r.number) }], isError: false },
        })
      })
      return plain(task)
    },
    get: taskId => (tasks.has(taskId) ? plain(tasks.get(taskId)) : undefined),
    cancel: taskId => {
      if (!tasks.has(taskId)) return undefined
      jobs.get(taskId)?.cancel()
      return plain(tasks.get(taskId))
    },
    running: () => jobs.size,
  }
}
