// Local process owner for the #91 wire test. Two stdio peers can read the same command records.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createConn, createState, handleModern, ok, fail } from '../tests/modern-core.mjs'

const dir = process.argv[2]
// Optional, for the timed tests: {"jobMs": n} makes each job exit by itself after n ms (no gate file), and {"record": true}
// appends one line for each start, read and exit to calls.jsonl. With no option the server is as it was.
const options = process.argv[3] === undefined ? {} : JSON.parse(process.argv[3])
const record = (event, exitCode) => {
  if (options.record === true)
    fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ event, at: Date.now(), exitCode }) + '\n')
}
const eventName = 'command.failed'
const extension = 'io.modelcontextprotocol/events'
const state = createState()
const conn = createConn()
const children = new Set()
let closing = false
const object = properties => ({ type: 'object', properties, additionalProperties: false })
state.tools = [
  { name: 'start_command', inputSchema: object({ exitCode: { type: 'integer' } }) },
  { name: 'read_command_output', inputSchema: object({ backgroundOutputPath: { type: 'string' } }) },
]
const log = path.join(dir, 'failures.jsonl')
const failures = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : []
const send = message => process.stdout.write(JSON.stringify(message) + '\n')
const result = (id, fields) => send(ok(id, { resultType: 'complete', ...fields }))
const value = (id, data) =>
  result(id, { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data })

function start(exitCode) {
  const jobId = randomUUID()
  record('start')
  const backgroundOutputPath = jobId + '.log'
  const out = fs.openSync(path.join(dir, backgroundOutputPath), 'wx')
  // The test controls completion by releasing a gate. Misleading output must never decide the exit status.
  const program = `process.stdout.write('PASS (preliminary)\\n'); const fs = require('node:fs');
    const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) {
      clearInterval(timer); process.stdin.unref(); process.exitCode = Number(process.argv[2])
    } }, 20); process.stdin.resume(); process.stdin.once('end', () => process.exit(1));
    timer.unref();
    if (process.argv[3] !== '') setTimeout(() => process.exit(Number(process.argv[2])), Number(process.argv[3]));`
  const child = spawn(
    process.execPath,
    [
      '-e',
      program,
      path.join(dir, jobId + '.release'),
      String(exitCode),
      options.jobMs === undefined ? '' : String(options.jobMs),
    ],
    {
      stdio: ['pipe', out, out],
      windowsHide: true,
    },
  )
  fs.closeSync(out)
  children.add(child)
  child.once('close', (code, signal) => {
    children.delete(child)
    if (closing) return
    record('exit', code)
    const status = { status: 'exited', exitCode: code, signal }
    const target = path.join(dir, jobId + '.json')
    fs.writeFileSync(target + '.tmp', JSON.stringify(status))
    fs.renameSync(target + '.tmp', target)
    if (code !== null && code !== 0)
      fs.appendFileSync(
        log,
        JSON.stringify({ name: eventName, eventId: jobId, timestamp: new Date().toISOString(), data: { jobId } }) +
          '\n',
      )
  })
  return { backgroundOutputPath }
}

const input = readline.createInterface({ input: process.stdin })
input.on('close', () => {
  closing = true
  for (const child of children) child.kill()
})
input.on('line', line => {
  const msg = JSON.parse(line)
  const { id, params, method } = msg
  if (method === 'server/discover')
    return handleModern(state, conn, msg, reply => {
      if (reply.result) reply.result.capabilities.extensions = { [extension]: {} }
      send(reply)
    })
  if (method === 'events/list')
    return result(id, {
      events: [
        {
          name: eventName,
          inputSchema: object({}),
          payloadSchema: { ...object({ jobId: { type: 'string' } }), required: ['jobId'] },
          delivery: ['poll'],
        },
      ],
    })
  if (method === 'events/poll') {
    if (params.name !== eventName) return send(fail(id, -32602, 'Unknown event'))
    const all = failures()
    const index = params.cursor === null ? all.length : Number(params.cursor)
    const events = all.slice(index, index + (params.maxEvents ?? 64))
    const end = index + events.length
    return result(id, { events, cursor: String(end), truncated: false, hasMore: end < all.length, nextPollMs: 50 })
  }
  if (method !== 'tools/call') return handleModern(state, conn, msg, send)
  const args = params.arguments
  if (params.name === 'start_command' && [0, 23].includes(args.exitCode)) return value(id, start(args.exitCode))
  if (params.name === 'read_command_output' && /^[a-f0-9-]{36}\.log$/.test(args.backgroundOutputPath)) {
    record('read')
    const out = path.join(dir, args.backgroundOutputPath)
    if (!fs.existsSync(out)) return send(fail(id, -32602, 'Unknown command'))
    const status = out.slice(0, -4) + '.json'
    return value(id, {
      ...(fs.existsSync(status) ? JSON.parse(fs.readFileSync(status, 'utf8')) : { status: 'working' }),
      output: fs.readFileSync(out, 'utf8'),
    })
  }
  send(fail(id, -32602, 'Unknown command or argument'))
})
