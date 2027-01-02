import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { suites } from './cases.mjs'

const clock = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }))
const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url))
const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1]
const median = values => {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}
const cpu = pid => {
  const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  // Linux fields 14 and 15. Exclude the fixture, client and build processes.
  return ((Number(fields[11]) + Number(fields[12])) * 1000) / clock
}
const memory = pid => {
  const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8')
  const mib = field => Number(new RegExp(field + ':\\s+(\\d+) kB').exec(status)[1]) / 1024
  return { rss: mib('VmRSS'), peak: mib('VmHWM') }
}
const start = async (dir, index, count, session, oracle) => {
  const home = fs.mkdtempSync(path.join(dir, 'trial-'))
  const config = path.join(home, 'config.json')
  const sample = { command: process.execPath, args: [fixture, String(index)] }
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { sample } }))
  const env = { HOME: home, PATH: process.env.PATH, TOOLSCRIPT_PROTOCOL: 'legacy' }
  const main = path.join(dir, 'dist/host/main.js')
  const t0 = performance.now()
  const options = { env, cwd: home, stdio: ['pipe', 'pipe', 'inherit'] }
  const child = spawn(process.execPath, [main, '--config', config], options)
  const timeout = setTimeout(() => child.kill('SIGKILL'), 90000)
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n')
  const call = async (method, params) => {
    send({ id: ++id, method, params })
    for (;;) {
      const line = await lines.next()
      assert.ok(!line.done, 'Host exited before reply to ' + method)
      const msg = JSON.parse(line.value)
      if (msg.id === undefined) continue
      assert.equal(msg.id, id)
      assert.equal(msg.error, undefined)
      assert.ok(!msg.result.isError, JSON.stringify(msg.result.content?.[0]?.text?.slice(0, 180)))
      return msg.result
    }
  }
  const search = query => call('tools/call', { name: 'search_tools', arguments: { query, limit: 15 } })
  try {
    await call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'bench', version: '1' },
    })
    send({ method: 'notifications/initialized' })
    const { tools } = await call('tools/list', {})
    const startup = performance.now() - t0
    assert.deepEqual(
      tools.map(t => t.name).sort(),
      ['run_code', 'search_tools'],
    )
    const overview = await search('')
    assert.ok(overview.content[0].text.startsWith(count + ' MCP tools on 1 server.'), overview.content[0].text)
    const ready = performance.now() - t0
    const elapsed = []
    if (!session) return { startup, ready, elapsed }
    const queries = suites[index].queries
    const batch = async timed => {
      for (const q of queries) {
        const begin = performance.now()
        const result = await search(q)
        if (timed) elapsed.push(performance.now() - begin)
        const body = JSON.stringify(result.content)
        if (!oracle.has(q)) oracle.set(q, body)
        assert.equal(body, oracle.get(q), 'MCP content mismatch for ' + q)
      }
    }
    await batch(false)
    const before = cpu(child.pid)
    for (let j = 0; j < 5; j++) await batch(true)
    const cost = (cpu(child.pid) - before) / elapsed.length
    const { rss, peak } = memory(child.pid)
    assert.ok(cost > 0 && rss > 0 && peak >= rss)
    return { startup, ready, elapsed, cost, rss, peak }
  } finally {
    child.stdin.end()
    const [code] = await closed
    clearTimeout(timeout)
    fs.rmSync(home, { recursive: true, force: true })
    assert.equal(code, 0)
  }
}

export const measure = async dirs => {
  const report = { node: process.version, cpu: os.cpus()[0].model, clock, results: [] }
  console.log('Host', report)
  for (const index of [1, 3]) {
    const count = suites[index].states.flatMap(s => s.tools).length
    const oracle = new Map()
    const data = dirs.map(() => [])
    for (let round = 0; round < 12; round++) {
      // All six orders once per six rounds. Each arm gets six long runs.
      const order = [0, 1, 2].map(i => (round + i) % 3)
      if (round % 2) order.reverse()
      for (const arm of order) {
        const row = await start(dirs[arm], index, count, round < 6, oracle)
        data[arm].push(row)
      }
    }
    for (const [i, rows] of data.entries()) {
      const long = rows.filter(r => r.elapsed.length)
      const times = rows.flatMap(r => r.elapsed)
      assert.equal(times.length, 6 * 5 * suites[index].queries.length)
      const summary = {
        count,
        arm: path.basename(dirs[i]),
        starts: rows.length,
        calls: times.length,
        cpuMsPerCall: median(long.map(r => r.cost)),
        rssMiB: median(long.map(r => r.rss)),
        peakMiB: Math.max(...long.map(r => r.peak)),
        startupMs: median(rows.map(r => r.startup)),
        readyMs: median(rows.map(r => r.ready)),
        p50Ms: median(times),
        p95Ms: percentile(times, 0.95),
      }
      console.log('RESULT ' + JSON.stringify(summary))
      report.results.push({ summary, rows })
    }
  }
  return report
}
