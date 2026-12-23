// A raw stdio MCP server for the image tests (issue #287), with no SDK. The folder in its first argument gets one JSON
// line of `calls.log` for each call and each cancel. `frames.json` there lists the base64 of the frames of `snapshot`,
// one for each call in turn, the last one after the list ends; `block.json` holds the content block that `block` returns.
// Tools:
//   snapshot  the next frame as an image block of type image/png
//   ocr       records the SHA-256 of the decoded `image` argument
//   block     returns the block of block.json
//   slow      never answers

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const dir = process.argv[2]
const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
const log = line => fs.appendFileSync(path.join(dir, 'calls.log'), `${JSON.stringify(line)}\n`)
const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)
let taken = 0

const tools = {
  snapshot: () => {
    const frames = read('frames.json')
    const data = frames[Math.min(taken++, frames.length - 1)]
    return { content: [{ type: 'image', data, mimeType: 'image/png' }] }
  },
  ocr: args => {
    log({ tool: 'ocr', sha256: createHash('sha256').update(Buffer.from(args.image, 'base64')).digest('hex') })
    return { content: [{ type: 'text', text: 'a diagram' }] }
  },
  block: () => ({ content: [read('block.json')] }),
  slow: () => undefined,
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'notifications/cancelled') return log({ event: 'cancelled' })
  if (msg.id === undefined || msg.method === undefined) return
  const reply = result => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize')
    return reply({
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'frames-server', version: '1.0.0' },
    })
  if (msg.method === 'tools/list')
    return reply({ tools: Object.keys(tools).map(name => ({ name, inputSchema: { type: 'object' } })) })
  if (msg.method !== 'tools/call') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no' } })
  log({ event: 'call', tool: msg.params.name })
  const result = tools[msg.params.name]?.(msg.params.arguments ?? {})
  if (result !== undefined) reply(result)
})
