// A fake MCP server (stdio, JSON-RPC lines) for tests/virtual.e2e.mjs: 61 tools with the same names on every instance, so two of them
// are twins. `$BENCH_LOG.first` appears at the first message, which proves that the host started this server, and `$BENCH_LOG`
// gets one JSON line for each tools/call, which proves what reached it.
//
//   BENCH_LOG=/tmp/x node tests/virtual-server.mjs

import fs from 'node:fs'
import readline from 'node:readline'

const LOG = process.env.BENCH_LOG
const names = ['list_things', ...Array.from({ length: 60 }, (_, i) => `get_thing_${i + 1}`)]
// A test that needs a tool of another name.
if (process.env.EXTRA_TOOL) names.push(process.env.EXTRA_TOOL)
const TOOLS = names.map(name => ({
  name,
  description: `Read ${name.replaceAll('_', ' ')} of this account.`,
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { readOnlyHint: true },
}))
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
        capabilities: { tools: {} },
        serverInfo: { name: 'virtual-test', version: '1.0.0' },
      },
    })
  if (msg.method === 'ping') return send({ result: {} })
  if (msg.method === 'tools/list') return send({ result: { tools: TOOLS } })
  if (msg.method === 'tools/call') {
    fs.appendFileSync(LOG, `${JSON.stringify({ tool: msg.params.name })}\n`)
    const progressToken = msg.params._meta?.progressToken
    const result = { content: [{ type: 'text', text: JSON.stringify({ tool: msg.params.name }) }] }
    if (progressToken === undefined) return send({ result })
    // The last update and the reply can arrive in the same read.
    const params = { progressToken, progress: 1, total: 2, message: 'private text' }
    const update = { jsonrpc: '2.0', method: 'notifications/progress', params }
    const reply = { jsonrpc: '2.0', id: msg.id, result }
    return process.stdout.write(`${JSON.stringify(update)}\n${JSON.stringify(reply)}\n`)
  }
  send({ error: { code: -32601, message: `method not found: ${msg.method}` } })
})
