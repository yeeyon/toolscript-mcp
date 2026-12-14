// Exercises the built CLI against a loopback OTLP receiver and a stdio MCP fixture.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client, StdioClientTransport } from './sdk.mjs'

const main = fileURLToPath(new URL('../dist/host/main.js', import.meta.url))
const fixture = fileURLToPath(new URL('./pid-server.mjs', import.meta.url))
const secret = 'private-input-DO-NOT-EXPORT'

test('the CLI records only opt-in, local performance spans and preserves MCP replies', { timeout: 40_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolscript-otel-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const received = []
  let redirect = false
  let unintendedRequests = 0
  const receiver = createServer((req, res) => {
    if (req.url !== '/v1/traces') {
      unintendedRequests++
      return res.writeHead(404).end()
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      received.push({ method: req.method, headers: req.headers, body })
      if (redirect) res.writeHead(307, { location: '/never' }).end()
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
  })
  await new Promise((resolve, reject) => receiver.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => receiver.close(resolve)))
  const endpoint = `http://127.0.0.1:${receiver.address().port}/v1/traces`
  let session = 0
  const run = async (configured, code, { hostReady } = {}) => {
    const home = path.join(dir, String(++session))
    await fs.mkdir(home)
    const config = path.join(home, 'config.json')
    await fs.writeFile(
      config,
      JSON.stringify({
        sandbox: { timeoutSeconds: 15, callTimeoutSeconds: 10 },
        policy: [{ match: 'mcp__private-peer__*', action: 'allow' }],
        mcpServers: {
          'private-peer': {
            command: process.execPath,
            args: [fixture],
            env: { TRACE_TEST_PRIVATE: secret },
          },
        },
      }),
    )
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
      TOOLSCRIPT_SHARE: '0',
      TOOLSCRIPT_STATELESS_SERVERS: 'private-peer',
      TOOLSCRIPT_LAZY_IDLE_MS: '1200',
    }
    if (configured === undefined) delete env.TOOLSCRIPT_OTEL_ENDPOINT
    else env.TOOLSCRIPT_OTEL_ENDPOINT = configured
    const client = new Client({ name: 'telemetry-test', version: '0' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [main, '--config', config],
      env,
      stderr: 'pipe',
    })
    let log = ''
    transport.stderr.on('data', c => (log += c))
    try {
      await client.connect(transport)
      if (hostReady !== undefined) await hostReady(() => log)
      const r = await client.callTool({ name: 'run_code', arguments: { code } })
      assert.notEqual(r.isError, true, JSON.stringify(r))
      return r.content[0].text
    } finally {
      await delay(250) // Give the best-effort batch time to go out before the process is closed.
      await client.close()
    }
  }
  const code = 'return await call("mcp__private-peer__env", { name: "TRACE_TEST_PRIVATE" })'
  assert.ok((await run(undefined, code)).includes(secret))
  assert.ok((await run(endpoint.replace('127.0.0.1', 'localhost'), code)).includes(secret))
  assert.equal(received.length, 0, 'generic OTEL settings and rejected endpoints must not enable export')

  redirect = true
  const result = await run(endpoint, code, {
    hostReady: async log => {
      const until = Date.now() + 12_000
      while (!/asleep|idle; stopped|stopped after/i.test(log())) {
        assert.ok(Date.now() < until, 'never saw the stateless server stop: ' + log())
        await delay(50)
      }
    },
  })
  assert.ok(result.includes(secret))
  assert.ok(received.length > 0)
  assert.equal(unintendedRequests, 0, 'must not follow a collector redirect')
  const spans = received.flatMap(({ body, method, headers }) => {
    assert.equal(method, 'POST')
    assert.equal(headers['content-type'], 'application/json')
    for (const privateText of [secret, 'TRACE_TEST_PRIVATE', 'private-peer', 'run_code', dir])
      assert.ok(!body.includes(privateText), 'export included private content')
    const { resource, scopeSpans } = JSON.parse(body).resourceSpans[0]
    assert.deepEqual(resource.attributes, [{ key: 'service.name', value: { stringValue: 'toolscript-mcp' } }])
    return scopeSpans[0].spans
  })
  const names = spans.map(span => span.name).sort()
  assert.deepEqual(names, ['toolscript.call.queue', 'toolscript.server.wake', 'toolscript.tool.call'])
  for (const span of spans) {
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano))
    assert.match(span.traceId, /^[a-f0-9]{32}$/)
    assert.match(span.spanId, /^[a-f0-9]{16}$/)
    assert.deepEqual(span.attributes, [{ key: 'toolscript.outcome', value: { stringValue: 'ok' } }])
  }
})
