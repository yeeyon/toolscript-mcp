// A stdio server with one catalogue. Prefix names so each is unique after
// flattening the fixture's servers. No data or tool calls leave the runner.
import { createInterface } from 'node:readline'
import { suites } from './cases.mjs'

const tools = suites[Number(process.argv[2])].states.flatMap(s =>
  s.tools.map(t => ({
    name: s.key + '_' + t.name,
    description: t.description,
    inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
  })),
)
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (method === 'initialize') {
    reply({
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' },
    })
  } else if (method === 'tools/list') reply({ tools })
  else if (method === 'ping') reply({})
  else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } }))
}
