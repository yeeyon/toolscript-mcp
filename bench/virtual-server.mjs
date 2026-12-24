// One fake server of the view bench (bench/virtual-data.mjs): `node bench/virtual-server.mjs <key>` over stdio.
// Every tools/call is appended to $BENCH_LOG as one JSON line.

import fs from 'node:fs'
import readline from 'node:readline'
import { resultOf, toolsOf } from './virtual-data.mjs'

const key = process.argv[2]
const tools = toolsOf(key)
const names = new Set(tools.map(t => t.name))
const LOG = process.env.BENCH_LOG

const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)

readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id === undefined) return // a notification
  const reply = result => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize')
    return reply({
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: key, version: '1.0.0' },
    })
  if (msg.method === 'ping') return reply({})
  if (msg.method === 'tools/list') return reply({ tools })
  if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params ?? {}
    const known = names.has(name)
    const text = known ? resultOf(key, name, args) : `unknown tool: ${name}`
    if (LOG)
      fs.appendFileSync(
        LOG,
        `${JSON.stringify({ ts: Date.now(), tool: name, args, chars: text.length, isError: !known })}\n`,
      )
    return reply({ content: [{ type: 'text', text }], ...(!known && { isError: true }) })
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } })
})
