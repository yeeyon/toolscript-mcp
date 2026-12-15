// Run with node tests/gain.e2e.mjs after npm run build. All peers and data are local.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Client, StdioClientTransport } from './sdk.mjs'

test('an invalid TOOLSCRIPT_GAIN_DAYS is said once at the start of the host', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-days-'))
  try {
    const main = process.env.TOOLSCRIPT_E2E_MAIN || path.resolve(import.meta.dirname, '../dist/host/main.js')
    const config = path.join(home, 'config.json')
    fs.writeFileSync(config, JSON.stringify({ mcpServers: {} }))
    const start = days =>
      spawnSync(process.execPath, [main, '--config', config], {
        env: { ...process.env, HOME: home, USERPROFILE: home, TOOLSCRIPT_GAIN_DAYS: days },
        input: '',
        encoding: 'utf8',
        timeout: 15000,
      }).stderr
    const note = /TOOLSCRIPT_GAIN_DAYS is not a whole number from 1 to 730: using 90\./g
    assert.equal((start('0').match(note) ?? []).length, 1)
    assert.equal((start('45').match(note) ?? []).length, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('gain matches the bytes received by an independent direct MCP client', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-'))
  const main = process.env.TOOLSCRIPT_E2E_MAIN || path.resolve(import.meta.dirname, '../dist/host/main.js')
  const fake = path.resolve(import.meta.dirname, '../bench/fake-server.mjs')
  const config = path.join(home, 'config.json')
  const env = { ...process.env, HOME: home, USERPROFILE: home, TOOLSCRIPT_SHARE: '0' }
  const open = async args => {
    const client = new Client({ name: 'gain-test', version: '0' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env, stderr: 'ignore' }))
    return client
  }
  const report = (...flags) => {
    const cli = spawnSync(process.execPath, [main, 'gain', ...flags], { env, encoding: 'utf8', timeout: 15000 })
    assert.equal(cli.status, 0, cli.stderr)
    assert.equal(cli.stdout, '')
    return cli.stderr.trim()
  }
  const clients = []
  try {
    assert.match(report(), /Measured 0 text-only runs/)
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: { bench: { command: process.execPath, args: [fake] } },
        policy: [{ match: 'mcp__bench__*', action: 'allow' }],
      }),
    )
    const direct = await open([fake])
    clients.push(direct)
    const host = await open([main, '--config', config])
    clients.push(host)
    let downstream = 0
    let returned = 0
    let runs = 0
    for (const [name, args, projection] of [
      ['get_deploys', { date: '2000-01-01' }, 'value.count'],
      ['list_issues', { project: 'OPS' }, 'value.issues.length'],
    ]) {
      const raw = await direct.callTool({ name, arguments: args })
      const code = `const value = await call("mcp__bench__${name}", ${JSON.stringify(args)}); return ${projection}`
      const result = await host.callTool({ name: 'run_code', arguments: { code } })
      assert.ok(!raw.isError && !result.isError, result.content[0].text)
      assert.equal(Number(result.content[0].text.split('\n')[0]), name === 'list_issues' ? 180 : 0)
      const input = Buffer.byteLength(raw.content[0].text)
      const output = Buffer.byteLength(result.content[0].text)
      downstream += input
      returned += output
      runs++
      const saved = Math.ceil(downstream / 4) - Math.ceil(returned / 4)
      const summary = report()
      assert.match(
        summary,
        new RegExp(
          `Measured ${runs} text-only run${runs === 1 ? '' : 's'} in the last 90 days \\(since \\d{4}-\\d\\d-\\d\\d, local time\\)\\. Skipped 0 log entries\\.`,
        ),
        summary,
      )
      const json = JSON.parse(report('--json'))
      assert.equal(json.downstreamBytes, downstream)
      assert.equal(json.returnedBytes, returned)
      assert.equal(json.tokensSaved, saved)
      assert.match(summary, /^Estimated tokens saved: -?[\d.]+[KMB]?( \(|\n)/, summary)
      assert.match(summary, /\nTool results: [\d.,]+ (B|KB|MB)\. Returned to the model: [\d.,]+ (B|KB|MB)\.$/, summary)
      if (name === 'get_deploys') assert.ok(saved < 0, summary)
      else assert.ok(saved > 0, summary)
      t.diagnostic(`${name}: ${input} direct bytes, ${output} returned bytes.\n${summary}`)
    }
    const log = path.join(home, '.toolscript-mcp', 'runs.jsonl')
    fs.renameSync(log, path.join(path.dirname(log), 'runs.1.jsonl'))
    const old = { time: new Date().toISOString(), id: 'old', ms: 1, ending: 'done', chars: 42, calls: [] }
    fs.writeFileSync(
      log,
      [
        JSON.stringify(old),
        'bad line',
        JSON.stringify({ ...old, gain: { downstreamBytes: -4, returnedBytes: 8 } }),
      ].join('\n'),
    )
    assert.match(
      report(),
      /Measured 2 text-only runs in the last 90 days \(since [\d-]+, local time\)\. Skipped 2 log entries/,
    )
  } finally {
    await Promise.all(clients.map(c => c.close()))
    fs.rmSync(home, { recursive: true, force: true })
  }
})
