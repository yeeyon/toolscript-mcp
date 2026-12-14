// Local paired Linux bench. The control is the previous build without the list. With only
// --head, compare the same build off and on. No model, network or user configuration.
// See RESULTS-idle.md for the optional tokenizer and repeat command.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createClient, streamTransport, within } from '../tests/modern-client.mjs'
import { readTable } from './memory.mjs'

const { values } = parseArgs({
  options: {
    base: { type: 'string' },
    head: { type: 'string', default: path.resolve(import.meta.dirname, '..') },
    rounds: { type: 'string', default: '5' },
    tokenizer: { type: 'string' },
  },
})
assert.equal(process.platform, 'linux', 'requires Linux smaps_rollup')
const rounds = Number(values.rounds)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
const tokenizers = {}
if (values.tokenizer) {
  const load = createRequire(path.resolve(values.tokenizer, 'package.json'))
  for (const name of ['o200k_base', 'cl100k_base']) tokenizers[name] = load('gpt-tokenizer/encoding/' + name).encode
}

const demo = path.resolve(import.meta.dirname, '../demo/server.mjs')
const stateful = path.resolve(import.meta.dirname, '../tests/pid-server.mjs')
const keys = ['catalog', 'prices', 'archive']
const entry = file => ({ command: process.execPath, args: [file] })
const config = {
  mcpServers: { ...Object.fromEntries(keys.map(k => [k, entry(demo)])), browser: entry(stateful) },
  policy: [{ match: 'mcp__catalog__get_pull_request', action: 'allow' }],
}
const idleMs = 1000
const memory = async pid => {
  const table = await readTable()
  const tree = []
  const visit = p => {
    assert.ok(p?.ws > 0, 'missing private memory')
    tree.push(p)
    for (const row of table) if (row.ppid === p.pid) visit(row)
  }
  visit(table.find(p => p.pid === pid))
  const servers = file => tree.filter(p => p.cmd.includes(file)).map(p => p.pid)
  return { mib: tree.reduce((n, p) => n + p.ws, 0) / 1048576, demo: servers(demo), control: servers(stateful) }
}

const sample = async (modern, enabled) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-idle-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify(config))
  const main = path.resolve(enabled ? values.head : (values.base ?? values.head), 'dist/host/main.js')
  const begin = performance.now()
  const child = spawn(process.execPath, [main, '--config', file], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      TOOLSCRIPT_LAZY_IDLE_MS: String(idleMs),
      ...(enabled && { TOOLSCRIPT_STATELESS_SERVERS: keys.join(',') }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = new Promise(resolve => child.once('close', resolve))
  let events = ''
  child.stderr.on('data', d => (events = (events + d).slice(-8192)))
  const wire = streamTransport(child.stdout, child.stdin)
  const client = createClient(wire, { timeoutMs: 15000 })
  const request = modern ? client.request : client.legacyRequest
  const payloads = []
  const call = async (name, args) => {
    const params = { name, arguments: args }
    const start = performance.now()
    const reply = await request('tools/call', params)
    const ms = performance.now() - start
    assert.ok(!reply.error && !reply.result.isError, JSON.stringify(reply))
    const text = reply.result.content[0].text
    payloads.push(JSON.stringify(params), text)
    return { text, ms }
  }
  const run = async number => {
    const { text, ms } = await call('run_code', {
      code: `return (await call("mcp__catalog__get_pull_request",{number:${number}})).number`,
    })
    assert.equal(text.split('\n')[0], String(number), text)
    return ms
  }
  try {
    const intro = modern ? await client.discover() : await client.legacyOpen()
    const list = await request('tools/list', {})
    payloads.push(intro.result.instructions, JSON.stringify(list.result.tools))
    const initial = await call('search_tools', { query: '' })
    for (const name of [...keys, 'browser']) assert.ok(initial.text.includes(name + ':'), initial.text)
    const startup = performance.now() - begin
    await run(1)
    const active = await memory(child.pid)
    assert.equal(active.demo.length, keys.length)
    assert.equal(active.control.length, 1)
    const quiet = wire.raw.length
    await sleep(idleMs + 250)
    let idle = await memory(child.pid)
    for (let i = 0; enabled && idle.demo.length && i < 80; i++) {
      await sleep(50)
      idle = await memory(child.pid)
    }
    assert.equal(idle.demo.length, enabled ? 0 : keys.length, events)
    assert.deepEqual(idle.control, active.control)
    assert.equal(wire.raw.length, quiet, 'no upstream traffic while idle')
    const search = await call('search_tools', { query: 'catalog' })
    assert.match(search.text, /mcp__catalog__get_pull_request/)
    assert.deepEqual((await memory(child.pid)).demo, idle.demo)
    const first = await run(2)
    const warm = await run(3)
    const later = []
    for (let n = 4; n <= 8; n++) later.push(await run(n))
    const after = await memory(child.pid)
    assert.deepEqual(after.control, active.control)
    assert.equal(after.demo.length, enabled ? 1 : keys.length)
    assert.equal((events.match(/started on first use/g) ?? []).length, Number(enabled))
    const times = {
      startup,
      search: search.ms,
      first,
      warm,
      later: quantiles(later).median,
      activeMiB: active.mib,
      idleMiB: idle.mib,
      afterMiB: after.mib,
    }
    for (const [name, encode] of Object.entries(tokenizers))
      times[name] = payloads.reduce((n, p) => n + encode(p).length, 0)
    return { times, payloads }
  } finally {
    client.close()
    await within(exited, 10000, 'host close').catch(() => child.kill())
    await exited
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const quantiles = ns => {
  const s = [...ns].sort((a, b) => a - b)
  const median = (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2
  return { median, p95: s[Math.ceil(s.length * 0.95) - 1] }
}
for (const modern of [false, true]) {
  const rows = []
  for (let i = 0; i < rounds; i++) {
    const pair = {}
    for (const enabled of i % 2 ? [true, false] : [false, true])
      pair[enabled ? 'on' : 'off'] = await sample(modern, enabled)
    // Each session gets its own random numeric recall handles. Count the original tokens above.
    const normalized = a => a.payloads.map(p => p.replace(/\b\d{15}\b/g, '<handle>'))
    assert.deepEqual(normalized(pair.on), normalized(pair.off))
    rows.push({ off: pair.off.times, on: pair.on.times })
    console.error(`${modern ? 'modern' : 'legacy'} ${i + 1}/${rounds}`)
  }
  const summary = {}
  for (const name of Object.keys(rows[0].on)) {
    const side = key => quantiles(rows.map(row => row[key][name]))
    summary[name] = {
      off: side('off'),
      on: side('on'),
      delta: quantiles(rows.map(row => row.on[name] - row.off[name])),
    }
  }
  console.log(JSON.stringify({ protocol: modern ? 'modern' : 'legacy', rounds, idleMs, summary, rows }))
}
