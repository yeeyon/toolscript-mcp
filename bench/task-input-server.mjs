// Synthetic downstream service for the Tasks elicitation prototype in #329.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import readline from 'node:readline'
import { createConn, createState, fail, handleModern, ok } from '../tests/modern-core.mjs'

const state = createState()
const conn = createConn()
const pending = new Set()
const schema = properties => ({ type: 'object', properties })
state.tools = [
  { name: 'prepare', description: 'Prepare a sample and return its receipt and question.', inputSchema: schema({}) },
  {
    name: 'finish',
    description: 'Choose a color for a sample.',
    inputSchema: schema({ receipt: { type: 'string' }, color: { type: 'string' } }),
  },
]
const receipt = 'sample-1'
const question = 'Choose a color.'
const record = event => {
  if (process.argv[2]) appendFileSync(process.argv[2], JSON.stringify({ event, at: Date.now() }) + '\n')
}
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const result = (id, value, isError = false) =>
  send(
    ok(id, {
      resultType: 'complete',
      isError,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    }),
  )
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line)
  if (msg.method !== 'tools/call') return handleModern(state, conn, msg, send)
  const { id, params } = msg
  const progressToken = params._meta?.progressToken
  const release = process.argv[3]
  if (release && progressToken !== undefined) {
    record(typeof progressToken === 'number' && progressToken === id ? 'own-token' : 'unexpected-token')
    send({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken, progress: 3, total: 5, message: 'private sample text' },
    })
    // A long operation stays open until the test client has seen its update.
    while (!existsSync(release) && !process.stdin.destroyed) await delay(10)
  }
  if (params.name === 'prepare') {
    record('prepare')
    return result(id, { receipt, question })
  }
  if (params.name !== 'finish' || params.arguments?.receipt !== receipt) return send(fail(id, -32602, 'Unknown sample'))
  let color = params.arguments.color
  if (params.inputResponses || params.requestState) {
    if (!pending.delete(params.requestState)) return send(fail(id, -32602, 'Unknown continuation'))
    const answer = params.inputResponses?.choice
    if (answer?.action !== 'accept') {
      record(answer?.action === 'decline' ? 'decline' : 'cancel')
      return result(id, 'No selection', true)
    }
    color = answer.content?.color
  } else if (!color) {
    record('ask')
    // As in tests/input-required-server.mjs, also return the challenge to the old
    // host so its refusal of unsolicited downstream input can be verified.
    const requestState = randomUUID()
    pending.add(requestState)
    const requestedSchema = {
      type: 'object',
      required: ['color'],
      properties: { color: { type: 'string', enum: ['blue', 'green'] } },
    }
    return send(
      ok(id, {
        resultType: 'input_required',
        requestState,
        inputRequests: {
          choice: { method: 'elicitation/create', params: { mode: 'form', message: question, requestedSchema } },
        },
      }),
    )
  }
  if (!['blue', 'green'].includes(color)) return send(fail(id, -32602, 'Unknown color'))
  record('commit')
  return result(id, { receipt, color })
})
