// Client-side drivers for the background-command prototype. request(method, params) returns an MCP result.
// Only the report callback crosses into the user interface or model. Each driver belongs to one caller.
import { setTimeout as delay } from 'node:timers/promises'

export function watchTask(request, taskId, report) {
  let delivered
  return async () => {
    const task = await request('tasks/get', { taskId })
    if (task.taskId !== taskId) throw new Error('Unexpected task ID')
    if (task.status === 'working') return task
    if (!['failed', 'cancelled', 'completed'].includes(task.status))
      throw new Error(`Unexpected command task status: ${task.status}`)
    // Repeated and concurrent terminal reads share the same delivery.
    delivered ??= Promise.resolve()
      .then(() => report(task))
      .catch(err => {
        delivered = undefined
        throw err
      })
    await delivered
    return task
  }
}

export async function waitForTask(check, signal) {
  for (;;) {
    signal?.throwIfAborted()
    const task = await check()
    if (task.status !== 'working') return task
    await delay(Math.max(20, task.pollIntervalMs ?? 250), undefined, { signal })
  }
}

const extension = 'io.modelcontextprotocol/events'
const name = 'command.failed'

export function commandStatusReader(toolscriptRequest, server) {
  const tool = JSON.stringify(`mcp__${server}__read_command_output`)
  return async jobId => {
    if (!/^[a-f0-9-]{36}$/.test(jobId)) throw new Error('Invalid command ID')
    const args = JSON.stringify({ backgroundOutputPath: jobId + '.log' })
    const code = `const r = await call(${tool}, ${args}); return {status:r.status, exitCode:r.exitCode}`
    const result = await toolscriptRequest('tools/call', { name: 'run_code', arguments: { code } })
    if (result.isError || result.resultType !== 'complete') throw new Error('Command status lookup failed')
    // ToolScript places its JSON return value before a blank line and the call summary.
    return JSON.parse(result.content[0].text.split('\n\n')[0])
  }
}

// Checkpoint the returned source cursor after each poll. Within this subscription, the last 512 event IDs survive replay.
export async function watchFailures(request, lookup, report, cursor = null) {
  const discovery = await request('server/discover', {})
  if (!discovery.capabilities?.extensions?.[extension]) throw new Error('Source does not advertise MCP Events')
  let page
  let found
  const pages = new Set()
  do {
    if (pages.has(page) || pages.size >= 64) throw new Error('Invalid event catalog pagination')
    pages.add(page)
    const listing = await request('events/list', page ? { cursor: page } : {})
    found = listing.events.find(event => event.name === name && event.delivery.includes('poll'))
    page = listing.nextCursor
  } while (!found && page)
  if (!found) throw new Error('Source does not offer command.failed by poll')
  const seen = new Set()
  let active
  async function poll() {
    const batch = await request('events/poll', { name, arguments: {}, cursor, maxEvents: 64 })
    if (batch.truncated) throw new Error('Failure event history has a gap. Reconcile command status before resuming.')
    for (const event of batch.events) {
      if (
        event.name !== name ||
        typeof event.eventId !== 'string' ||
        !event.eventId ||
        typeof event.data?.jobId !== 'string'
      )
        throw new Error('Invalid command failure event')
      if (seen.has(event.eventId)) continue
      const result = await lookup(event.data.jobId)
      if (result.status !== 'exited' || !Number.isSafeInteger(result.exitCode) || result.exitCode === 0)
        throw new Error('The process owner could not verify the reported failure')
      await report({ jobId: event.data.jobId, exitCode: result.exitCode })
      seen.add(event.eventId)
      if (seen.size > 512) seen.delete(seen.values().next().value)
    }
    cursor = batch.cursor
    return { cursor, nextPollMs: batch.hasMore ? 0 : batch.nextPollMs }
  }
  return () =>
    (active ??= poll().finally(() => {
      active = undefined
    }))
}
