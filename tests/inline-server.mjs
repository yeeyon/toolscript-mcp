// A fake MCP server (stdio, JSON-RPC lines) for tests/inline.e2e.mjs. Its two tools answer with JSON, so a run learns a result
// shape. With the argument `hang` it reads its input and never answers,
// and with `big` its descriptions are too long for every tool to show.
//
//   node tests/inline-server.mjs [hang|big]

import readline from 'node:readline'

const HANG = process.argv[2] === 'hang'
const BIG = process.argv[2] === 'big' ? ' x'.repeat(1000) : ''
const TOOLS = ['get_orders', 'get_items'].map(name => ({
  name,
  description: `Read the ${name.slice(4)} of the shop.${BIG}`,
  inputSchema: { type: 'object', properties: { day: { type: 'string' } } },
  annotations: { readOnlyHint: true },
}))

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (HANG) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  const send = body => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body })}\n`)
  if (msg.method === 'initialize')
    return send({
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'inline-test', version: '1.0.0' },
      },
    })
  if (msg.method === 'ping') return send({ result: {} })
  if (msg.method === 'tools/list') return send({ result: { tools: TOOLS } })
  if (msg.method === 'tools/call')
    return send({
      result: { content: [{ type: 'text', text: JSON.stringify({ total: 2, rows: [{ id: 'a1', cents: 5 }] }) }] },
    })
  send({ error: { code: -32601, message: `method not found: ${msg.method}` } })
})
