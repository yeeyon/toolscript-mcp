// A stdio server of the 2026-07-28 revision whose one tool `ask` answers a call with a request for input (an `input_required`
// result), for the test of the fixed refusal of PR 10 (issue #154). Plain JSON-RPC, no SDK; the rest is tests/modern-core.mjs.

import readline from 'node:readline'
import { createConn, createState, handleModern } from './modern-core.mjs'

const state = createState()
state.tools = [{ name: 'ask', description: 'Asks for input.', inputSchema: { type: 'object', properties: {} } }]
const conn = createConn()
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'tools/call' && msg.id !== undefined)
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resultType: 'input_required',
        inputRequests: {
          need: {
            method: 'elicitation/create',
            params: { mode: 'form', message: 'a secret word', requestedSchema: { type: 'object', properties: {} } },
          },
        },
      },
    })
  handleModern(state, conn, msg, send)
})
