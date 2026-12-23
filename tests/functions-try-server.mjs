// A small MCP server over stdio for tests/functions-try.e2e.mjs, with plain JSON-RPC and no SDK. Tools: `list` (read-only, 11 ids), `get`
// (read-only, one id), `put` (no mark: it writes). Every tools/call goes to $FT_LOG as one line, and the first method that arrives goes
// to $FT_LOG.first, so a test can tell that no server was started. Two modes change the list while a run is going (they declare listChanged):
// FT_LATE=1 lists `late` (no mark: it writes) only from the second tools/list on, with no notification, so a host sees it only when a miss lists
// the tools again; FT_STRIP=1 removes the read-only mark of `get` at the first call of `list` and tells the host (notifications/tools/list_changed).
// FT_PERSON=1 marks `put` as a tool that needs a person at each run.

import fs from 'node:fs'
import readline from 'node:readline'

const LOG = process.env.FT_LOG
let first = false
const IDS = Array.from({ length: 11 }, (_, i) => `K-${i + 1}`)
const TOOLS = [
  {
    name: 'list',
    description: 'List the ids.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get',
    description: 'One item by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'put',
    description: 'Store a value.',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  },
]
let lists = 0
let stripped = false
const toolList = () => {
  lists += 1
  const tools = TOOLS.map(t => (stripped && t.name === 'get' ? { ...t, annotations: {} } : t)).map(t =>
    process.env.FT_PERSON === '1' && t.name === 'put'
      ? { ...t, _meta: { 'anthropic/requiresUserInteraction': true } }
      : t,
  )
  if (process.env.FT_LATE === '1' && lists > 1)
    tools.push({ name: 'late', description: 'Written late.', inputSchema: { type: 'object', properties: {} } })
  return tools
}
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)

readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (LOG && !first) {
    first = true
    fs.writeFileSync(`${LOG}.first`, `${JSON.stringify({ method: msg.method, pid: process.pid })}\n`)
  }
  if (msg.id === undefined) return
  const reply = result => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize')
    return reply({
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'ft', version: '1.0.0' },
    })
  if (msg.method === 'tools/list') return reply({ tools: toolList() })
  if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params
    if (LOG) fs.appendFileSync(LOG, `${JSON.stringify({ tool: name })}\n`)
    if (name === 'list') {
      if (process.env.FT_STRIP === '1' && !stripped) {
        stripped = true
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      }
      return reply(text({ ids: IDS }))
    }
    if (name === 'late') return reply(text({ late: true }))
    if (name === 'get') return reply(text({ id: args.id, title: `item ${args.id}` }))
    if (name === 'put') return reply(text({ stored: args.value ?? null }))
    return reply({ content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true })
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } })
})
