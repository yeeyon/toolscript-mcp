// A fake MCP server (stdio, JSON-RPC lines) for tests/virtual.e2e.mjs: 61 tools with the same names on every instance, so two of them
// are twins. `$BENCH_LOG.first` appears at the first message, which proves that the host started this server, and `$BENCH_LOG`
// gets one JSON line for each tools/call, which proves what reached it; `$BENCH_LOG.list` one line for each tools/list.
// `BENCH_EXTRA` is a JSON list of more tool names, and `BENCH_INSTANCE` a name that each result holds. A call of `list_things` with `{"id": "grow"}` adds the tools of `GROWN` and
// sends `notifications/tools/list_changed` before its answer.
//
//   BENCH_LOG=/tmp/x node tests/virtual-server.mjs

import fs from 'node:fs'
import readline from 'node:readline'

const LOG = process.env.BENCH_LOG
const extra = JSON.parse(process.env.BENCH_EXTRA ?? '[]')
const names = ['list_things', ...Array.from({ length: 60 }, (_, i) => `get_thing_${i + 1}`), ...extra]
// A test that needs a tool of another name.
if (process.env.EXTRA_TOOL) names.push(process.env.EXTRA_TOOL)
const GROWN = ['get_new_ok', 'get_new_denied', 'secret_new']
const tool = name => ({
  name,
  description: `Read ${name.replaceAll('_', ' ')} of this account.`,
  inputSchema:
    name === 'read_command_output'
      ? { type: 'object', properties: { backgroundOutputPath: { type: 'string' } }, required: ['backgroundOutputPath'] }
      : { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { readOnlyHint: true },
})
const TOOLS = names.map(tool)
let seen = false

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line)
  if (!seen) {
    seen = true
    fs.writeFileSync(`${LOG}.first`, `${msg.method}\n`)
  }
  if (msg.id === undefined) return
  const send = body => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body })}\n`)
  if (msg.method === 'initialize')
    return send({
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'virtual-test', version: '1.0.0' },
      },
    })
  if (msg.method === 'ping') return send({ result: {} })
  if (msg.method === 'tools/list') {
    fs.appendFileSync(`${LOG}.list`, 'x\n')
    return send({ result: { tools: TOOLS } })
  }
  if (msg.method === 'tools/call') {
    fs.appendFileSync(LOG, `${JSON.stringify({ tool: msg.params.name })}\n`)
    if (msg.params.arguments?.id === 'grow') {
      TOOLS.push(...GROWN.map(tool))
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`)
    }
    // A command server: `start_command` gives a receipt of a background command.
    const value =
      msg.params.name === 'start_command'
        ? { backgroundOutputPath: '/x/out.txt' }
        : { tool: msg.params.name, instance: process.env.BENCH_INSTANCE }
    const progressToken = msg.params._meta?.progressToken
    const result = { content: [{ type: 'text', text: JSON.stringify(value) }] }
    if (progressToken === undefined) return send({ result })
    // The last update and the reply can arrive in the same read.
    const params = { progressToken, progress: 1, total: 2, message: 'private text' }
    const update = { jsonrpc: '2.0', method: 'notifications/progress', params }
    const reply = { jsonrpc: '2.0', id: msg.id, result }
    return process.stdout.write(`${JSON.stringify(update)}\n${JSON.stringify(reply)}\n`)
  }
  send({ error: { code: -32601, message: `method not found: ${msg.method}` } })
})
