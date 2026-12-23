// A raw stdio MCP server of the 2026-07-28 revision with the Tasks extension (io.modelcontextprotocol/tasks), for the Tasks POC
// (issue #91, step 0). Plain JSON-RPC, no SDK, no ext-tasks. The wire shapes are those of
// https://raw.githubusercontent.com/modelcontextprotocol/ext-tasks/main/specification/draft/tasks.md (read 2026-11-30).
//
//   node bench/task-server.mjs
//
// - `server/discover` answers the revision and the extension. Every other modern request carries io.modelcontextprotocol/protocolVersion
//   in params._meta, as the 2026-07-28 peers of tests/modern-core.mjs expect.
// - `tools/call long_job { seconds, id }`: with the extension in the request's clientCapabilities the server starts the job and answers
//   `resultType: "task"`; without it the answer is -32021 (the spec's "missing required client capability"). It never makes a task for a
//   client that did not opt in.
// - `tasks/get`, `tasks/update` and `tasks/cancel` need the same opt-in (-32021 otherwise) and answer -32602 for an unknown task id.
// - `subscriptions/listen` with `notifications.taskIds` is acknowledged and gets `notifications/tasks` when a task ends (opt-in too).
// - A 2025 `initialize` is served as a plain session: `long_job` then runs to its end and answers with the result, so a client that did not
//   speak the new protocol is told apart from one that did and was not offered a task.
// State is in this process. Every wire message that matters is also a line of BENCH_JOB_LOG (see bench/long-job.mjs), with `ev` names
// `rpc` (method, task id, status) so the order of tasks/get calls is in the server's own clock.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { jobLog, startJob } from './long-job.mjs'
import { createEngine } from './task-engine.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const MODERN = '2026-07-28'
const VERSION = 'io.modelcontextprotocol/protocolVersion'
const CAPS = 'io.modelcontextprotocol/clientCapabilities'
const SERVER_INFO = 'io.modelcontextprotocol/serverInfo'
const TASKS = 'io.modelcontextprotocol/tasks'
const POLL_MS = Number(process.env.TASK_POLL_MS ?? 5000)
const TTL_MS = Number(process.env.TASK_TTL_MS ?? 3_600_000)

process.stdout.on('error', () => {})
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const ok = (id, result) => send({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } })
const fail = (id, code, message, data) =>
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })
const missingTasks = id =>
  fail(id, -32021, 'Missing required client capability', { requiredCapabilities: { extensions: { [TASKS]: {} } } })
const optedIn = msg => msg.params?._meta?.[CAPS]?.extensions?.[TASKS] !== undefined

const LONG_JOB = {
  name: 'long_job',
  description:
    'Sleeps for the given number of seconds, then returns a number made from id. Takes a long time: use it for a job that runs a minute or more.',
  inputSchema: {
    type: 'object',
    properties: { seconds: { type: 'number' }, id: { type: 'string' } },
    required: ['seconds', 'id'],
  },
}

const listeners = new Map()

const view = task => {
  const base = {
    taskId: task.taskId,
    status: task.status,
    statusMessage: task.statusMessage,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ttlMs: TTL_MS,
    pollIntervalMs: POLL_MS,
  }
  if (task.status === 'completed') return { ...base, result: task.result }
  if (task.status === 'failed') return { ...base, error: task.error }
  return base
}

// The task state is in this process (the `task` arm), or in the keeper process of bench/task-keeper.mjs when BENCH_KEEPER names a
// folder (the `task-keeper` form of the exit cell). Both give the same three calls, as promises of a plain record.
const notify = task => {
  for (const [listenId, ids] of listeners)
    if (ids.has(task.taskId))
      send({
        jsonrpc: '2.0',
        method: 'notifications/tasks',
        params: { _meta: { 'io.modelcontextprotocol/subscriptionId': listenId }, ...view(task) },
      })
}
const localBackend = () => {
  const engine = createEngine({ onSettle: notify })
  return {
    start: async q => engine.start(q),
    get: async taskId => engine.get(taskId),
    cancel: async taskId => engine.cancel(taskId),
  }
}
const keeperBackend = dir => {
  const file = path.join(dir, 'keeper.json')
  const exchange = (port, text) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text))
      socket.on('error', reject)
      socket.on('close', () => reject(new Error('the keeper closed the connection')))
      readline.createInterface({ input: socket }).on('line', line => {
        socket.end()
        resolve(JSON.parse(line))
      })
    })
  const ask = async q => {
    const send1 = exchange
    const text = `${JSON.stringify(q)}\n`
    const port = () => JSON.parse(fs.readFileSync(file, 'utf8')).port
    try {
      return await send1(port(), text)
    } catch {
      fs.rmSync(file, { force: true })
    }
    const child = spawn(process.execPath, [path.join(HERE, 'task-keeper.mjs'), dir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    let ended = false
    child.on('error', () => (ended = true))
    child.on('exit', () => (ended = true))
    // It ends with the file or with the end of the keeper, not at a time: a busy machine starts a process slowly.
    while (!fs.existsSync(file)) {
      if (ended) throw new Error('the keeper did not start')
      await new Promise(r => setTimeout(r, 100))
    }
    return send1(port(), text)
  }
  const taskOf = async q => (await ask(q)).task
  return {
    start: q => taskOf({ op: 'start', ...q }),
    get: taskId => taskOf({ op: 'get', taskId }),
    cancel: taskId => taskOf({ op: 'cancel', taskId }),
  }
}
const backend = process.env.BENCH_KEEPER ? keeperBackend(process.env.BENCH_KEEPER) : localBackend()

const callLongJob = async msg => {
  const { seconds, id } = msg.params?.arguments ?? {}
  if (typeof seconds !== 'number' || typeof id !== 'string')
    return fail(msg.id, -32602, 'long_job needs seconds and id')
  const modern = typeof msg.params?._meta?.[VERSION] === 'string'
  if (modern && !optedIn(msg)) {
    jobLog('rpc', { method: 'tools/call', result: 'no-opt-in', error: -32021 })
    return missingTasks(msg.id)
  }
  if (!modern) {
    const job = startJob({ seconds, id, progress: () => {} })
    job.done.then(r => {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(r.number) }] } })
    })
    return undefined
  }
  const task = await backend.start({ seconds, id })
  jobLog('rpc', { method: 'tools/call', result: 'task', taskId: task.taskId })
  return send({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'task', ...view(task) } })
}

const modern = async msg => {
  const meta = msg.params?._meta ?? {}
  if (typeof meta[VERSION] !== 'string')
    return fail(msg.id, -32022, `Unsupported protocol version: no ${VERSION} in params._meta`, { supported: [MODERN] })
  if (meta[VERSION] !== MODERN)
    return fail(msg.id, -32022, 'Unsupported protocol version', { supported: [MODERN], requested: meta[VERSION] })
  switch (msg.method) {
    case 'server/discover':
      return ok(msg.id, {
        supportedVersions: [MODERN],
        ttlMs: 1000,
        cacheScope: 'private',
        capabilities: { tools: {}, extensions: { [TASKS]: {} } },
        instructions: 'long_job sleeps for a given number of seconds and returns a number. It may answer with a task.',
        _meta: { [SERVER_INFO]: { name: 'task-server', version: '0.0.1' } },
      })
    case 'tools/list':
      return ok(msg.id, { tools: [LONG_JOB], ttlMs: 1000, cacheScope: 'private' })
    case 'tools/call':
      return msg.params?.name === 'long_job'
        ? callLongJob(msg)
        : fail(msg.id, -32602, `Unknown tool: ${String(msg.params?.name)}`)
    case 'tasks/get':
    case 'tasks/update':
    case 'tasks/cancel': {
      if (!optedIn(msg)) {
        jobLog('rpc', { method: msg.method, taskId: msg.params?.taskId, error: -32021 })
        return missingTasks(msg.id)
      }
      const taskId = msg.params?.taskId
      const task = msg.method === 'tasks/cancel' ? await backend.cancel(taskId) : await backend.get(taskId)
      if (task === undefined) {
        jobLog('rpc', { method: msg.method, taskId, error: -32602 })
        return fail(msg.id, -32602, 'Failed to retrieve task: Task not found')
      }
      jobLog('rpc', { method: msg.method, taskId: task.taskId, status: task.status })
      if (msg.method === 'tasks/get') return ok(msg.id, view(task))
      return ok(msg.id, {})
    }
    case 'subscriptions/listen': {
      const ids = msg.params?.notifications?.taskIds
      if (Array.isArray(ids) && !optedIn(msg)) return missingTasks(msg.id)
      listeners.set(msg.id, new Set(Array.isArray(ids) ? ids : []))
      return send({
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: {
          _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id },
          notifications: Array.isArray(ids) ? { taskIds: ids } : {},
        },
      })
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

let legacy = false
const route = msg => {
  if (msg.id === undefined) return undefined
  if (!legacy && msg.method !== 'initialize') return modern(msg)
  if (msg.method === 'initialize') {
    legacy = true
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'task-server', version: '0.0.1' },
      },
    })
  }
  if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [LONG_JOB] } })
  if (msg.method === 'tools/call') return callLongJob(msg)
  return fail(msg.id, -32601, `Method not found: ${msg.method}`)
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', raw => {
  if (raw.trim() === '') return
  let msg
  try {
    msg = JSON.parse(raw)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  Promise.resolve(route(msg)).catch(e => msg.id !== undefined && fail(msg.id, -32603, String(e?.message ?? e)))
})
rl.on('close', () => {
  jobLog('stdin-closed', {})
  process.exit(0)
})
