// The raw stdio tee of bench/task-input-claude.mjs: it sits between Claude Code and toolscript (or a fixture), passes every line both ways
// unchanged, and writes one JSON line for each message to a log, with the time to the millisecond. It is bench/tee.mjs with the fields
// that the task measurement needs: the size of each answer, the task status and poll interval, the keys of a result. No SDK.
//
//   node bench/task-input-claude-tee.mjs <log file> <command> [args...]
//
// A text of a result and an argument value are never written whole: a string is cut at 120 characters.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'

const [LOG, COMMAND, ...ARGS] = process.argv.slice(2)
if (LOG === undefined || COMMAND === undefined) {
  console.error('usage: node bench/task-input-claude-tee.mjs <log file> <command> [args...]')
  process.exit(2)
}
const write = entry => fs.appendFileSync(LOG, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`)
const cut = (value, depth = 0) => {
  if (typeof value === 'string')
    return value.length > 120 ? `${value.slice(0, 120)}... [${value.length} characters]` : value
  if (Array.isArray(value))
    return [
      ...value.slice(0, 8).map(v => cut(v, depth + 1)),
      ...(value.length > 8 ? [`... [${value.length} items]`] : []),
    ]
  if (value !== null && typeof value === 'object') {
    if (depth >= 4) return '[object]'
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v, depth + 1)]))
  }
  return value
}
const child = spawn(COMMAND, ARGS, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
child.on('error', error => {
  write({ event: 'spawn-error', message: error.message })
  process.exit(1)
})
const asked = new Map()
readline.createInterface({ input: process.stdin }).on('line', line => {
  try {
    const m = JSON.parse(line)
    if (typeof m.method === 'string') {
      if (m.id !== undefined) asked.set(m.id, m.method)
      const meta = m.params?._meta ?? {}
      const { _meta, ...params } = m.params ?? {}
      write({
        dir: 'in',
        method: m.method,
        id: m.id,
        version: meta['io.modelcontextprotocol/protocolVersion'] ?? m.params?.protocolVersion,
        clientCapabilities: meta['io.modelcontextprotocol/clientCapabilities'] ?? m.params?.capabilities,
        tool: m.params?.name,
        taskId: typeof m.params?.taskId === 'string' ? m.params.taskId : undefined,
        paramKeys: Object.keys(params),
        params: cut(params),
      })
    } else if (m.id !== undefined) write({ dir: 'in', response: m.id, error: m.error?.code, result: cut(m.result) })
  } catch {
    write({ dir: 'in', event: 'not-json' })
  }
  child.stdin.write(`${line}\n`)
})
process.stdin.on('end', () => child.stdin.end())
readline.createInterface({ input: child.stdout }).on('line', line => {
  try {
    const m = JSON.parse(line)
    const method = m.id === undefined ? undefined : asked.get(m.id)
    if (method !== undefined) {
      const r = m.result ?? {}
      write({
        dir: 'out',
        for: method,
        id: m.id,
        bytes: Buffer.byteLength(line),
        error: m.error?.code,
        resultType: r.resultType,
        isError:
          typeof r.isError === 'boolean'
            ? r.isError
            : typeof r.result?.isError === 'boolean'
              ? r.result.isError
              : undefined,
        capabilities: r.capabilities,
        resultKeys: Object.keys(r),
        taskId:
          typeof r.taskId === 'string' ? r.taskId : typeof r.task?.taskId === 'string' ? r.task.taskId : undefined,
        taskStatus: typeof r.status === 'string' ? r.status : undefined,
        pollIntervalMs: r.pollIntervalMs ?? r.task?.pollIntervalMs,
        inputRequests: r.inputRequests === undefined ? undefined : Object.keys(r.inputRequests),
        tools: Array.isArray(r.tools) ? r.tools.length : undefined,
      })
    } else if (typeof m.method === 'string') write({ dir: 'out', notification: m.method, id: m.id })
  } catch {
    write({ dir: 'out', event: 'not-json' })
  }
  process.stdout.write(`${line}\n`)
})
child.stderr.on('data', d => fs.appendFileSync(`${LOG}.stderr`, d))
child.on('exit', code => process.exit(code ?? 0))
