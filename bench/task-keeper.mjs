// The keeper of the `task-keeper` form of the exit cell of the Tasks POC (issue #91): a detached process that holds the jobs and the
// task records, so a new task server process finds them again. It is the stand-in for the broker of toolscript-mcp. It ends after
// IDLE_MS (10 minutes) with no running job and no connection.
//
//   node bench/task-keeper.mjs <dir>            (writes <dir>/keeper.json {port, pid}; BENCH_JOB_LOG is the job log)
//
// The socket takes one JSON line for each request: {op:'start', seconds, id} | {op:'get', taskId} | {op:'cancel', taskId}, and answers
// one JSON line {task} or {error}. It listens on 127.0.0.1 only. Plain Node, no SDK.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { createEngine } from './task-engine.mjs'
import { jobLog } from './long-job.mjs'

const dir = process.argv[2]
if (dir === undefined) {
  console.error('usage: node bench/task-keeper.mjs <dir>')
  process.exit(2)
}
const IDLE_MS = Number(process.env.TASK_KEEPER_IDLE_MS ?? 600_000)
const file = path.join(dir, 'keeper.json')
const engine = createEngine()
let last = Date.now()
let open = 0

const server = net.createServer(socket => {
  open++
  last = Date.now()
  socket.on('error', () => {})
  socket.on('close', () => {
    open--
    last = Date.now()
  })
  readline.createInterface({ input: socket }).on('line', raw => {
    last = Date.now()
    let q
    try {
      q = JSON.parse(raw)
    } catch {
      return socket.write(`${JSON.stringify({ error: 'parse' })}\n`)
    }
    const task = q.op === 'start' ? engine.start(q) : q.op === 'cancel' ? engine.cancel(q.taskId) : engine.get(q.taskId)
    socket.write(`${JSON.stringify(task === undefined ? { error: 'unknown task' } : { task })}\n`)
  })
})
const end = reason => {
  // A reader of keeper-end can immediately check that the old endpoint is gone.
  fs.rmSync(file, { force: true })
  jobLog('keeper-end', { reason })
  process.exit(0)
}
server.listen(0, '127.0.0.1', () => {
  // A rename, so a reader that finds the file finds the whole text.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ port: server.address().port, pid: process.pid }))
  fs.renameSync(`${file}.tmp`, file)
  jobLog('keeper-start', { port: server.address().port })
})
setInterval(() => {
  if (engine.running() === 0 && open === 0 && Date.now() - last > IDLE_MS) end('idle')
}, 2000)
