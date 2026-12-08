// A stdio MCP server whose tools are the names in its arguments, each with one string argument `id`. It lists them and answers a
// call with `ok`. Plain JSON-RPC with no SDK, so the host falls back to the old protocol after its probe.
//
//   node tests/names-server.mjs getJiraIssue getAccessibleAtlassianResources

import readline from 'node:readline'

const names = process.argv.slice(2)
const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  const reply = result => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') {
    return reply({
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'names', version: '0' },
    })
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: names.map(name => ({
        name,
        description: `Fake tool ${name}.`,
        inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'An id.' } } },
      })),
    })
  }
  if (msg.method === 'tools/call') return reply({ content: [{ type: 'text', text: 'ok' }] })
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } })
})
