// A plain MCP server (protocol 2025, `initialize`) with the tool `long_job`, for the `sync` and `autobg` arms of the Tasks POC (issue #91):
// toolscript-mcp reaches it as a downstream server. Raw JSON-RPC, no SDK. The call answers only when the job ends. With a
// `progressToken` in the request it sends `notifications/progress` every 10 s, and it ends a job on `notifications/cancelled`.
//
//   node bench/long-server.mjs [anything]       (BENCH_JOB_LOG is the job log of bench/long-job.mjs)

import readline from 'node:readline'
import { jobLog, startJob } from './long-job.mjs'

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
process.stdout.on('error', () => {})
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const running = new Map()

const call = msg => {
  const { seconds, id } = msg.params?.arguments ?? {}
  if (typeof seconds !== 'number' || typeof id !== 'string')
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'long_job needs seconds and id' } })
  const token = msg.params?._meta?.progressToken
  const job = startJob({
    seconds,
    id,
    progress: (n, total) => {
      if (token !== undefined)
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, total } })
    },
  })
  running.set(msg.id, job)
  job.done.then(r => {
    running.delete(msg.id)
    if (!r.cancelled)
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(r.number) }] } })
  })
}

readline
  .createInterface({ input: process.stdin })
  .on('line', raw => {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (msg.method === 'notifications/cancelled') return void running.get(msg.params?.requestId)?.cancel()
    if (msg.id === undefined) return
    if (msg.method === 'initialize')
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'long-server', version: '0.0.1' },
        },
      })
    if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} })
    if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [LONG_JOB] } })
    if (msg.method === 'tools/call' && msg.params?.name === 'long_job') return call(msg)
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })
  })
  .on('close', () => {
    jobLog('stdin-closed', { running: running.size })
    process.exit(0)
  })
