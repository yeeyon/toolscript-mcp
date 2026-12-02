// A raw stdio tee for bench/skills-probe.mjs: it sits between Claude Code and an MCP server, passes every line both ways
// unchanged, and writes one JSON line for each message to a log. No SDK: it reads JSON-RPC lines and nothing else.
//
//   node bench/tee.mjs <log file> <command> [args...]
//
// A line of the log from the client (`dir: "in"`) holds the method, the id, the protocol version and the client capabilities of
// the `_meta` of that message (or of `initialize`), the `uri` and the tool name when there are some, and the rest of `params` cut
// (a string at 120 characters, an array at 8 items, an object at 4 levels). A line from the server (`dir: "out"`) names the method
// that it answers and holds the error code, the capabilities of a discover or initialize result, the URIs of skills and
// resources, and the keys of `inputRequests`. The text of a result, an argument value and a token are never written whole.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'

const [LOG, COMMAND, ...ARGS] = process.argv.slice(2)
if (LOG === undefined || COMMAND === undefined) {
  console.error('usage: node bench/tee.mjs <log file> <command> [args...]')
  process.exit(2)
}

const write = entry => fs.appendFileSync(LOG, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`)

/** `value` with long strings, long arrays and deep objects cut, so a log holds the shape and not the text. */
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
        uri: typeof m.params?.uri === 'string' ? cut(m.params.uri) : undefined,
        tool: m.params?.name,
        taskId: typeof m.params?.taskId === 'string' ? m.params.taskId : undefined,
        params: cut(params),
      })
    } else if (m.id !== undefined) {
      write({ dir: 'in', response: m.id, error: m.error?.code, result: cut(m.result) })
    }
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
        error: m.error?.code,
        resultType: r.resultType,
        capabilities: r.capabilities,
        skills: Array.isArray(r.skills) ? r.skills.map(s => s.uri) : undefined,
        resources: Array.isArray(r.resources) ? r.resources.map(x => x.uri) : undefined,
        contents: Array.isArray(r.contents)
          ? r.contents.map(x => ({ uri: x.uri, characters: String(x.text ?? '').length }))
          : undefined,
        inputRequests: r.inputRequests === undefined ? undefined : Object.keys(r.inputRequests),
        taskId: typeof r.taskId === 'string' ? r.taskId : undefined,
        taskStatus: typeof r.status === 'string' ? r.status : undefined,
      })
    } else if (typeof m.method === 'string') {
      write({ dir: 'out', notification: m.method, id: m.id })
    }
  } catch {
    write({ dir: 'out', event: 'not-json' })
  }
  process.stdout.write(`${line}\n`)
})
child.stderr.on('data', d => fs.appendFileSync(`${LOG}.stderr`, d))
child.on('exit', code => process.exit(code ?? 0))
