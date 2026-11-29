// The Skills probe of bench/skills-probe.mjs (issue #229, S4), without Claude Code and without a model: the reading of the log, the
// redaction, the plan of `--dry-run`, and the raw tee (bench/tee.mjs) between the raw modern client of C0 and a modern fake server.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CELLS,
  CELL_NAMES,
  SKILLS_ID,
  TURN_ESTIMATE_USD,
  parseLog,
  planText,
  protocolRows,
  redact,
  slashLines,
  summarize,
} from '../bench/probe-log.mjs'
import { CLAUDE_CODE_CAPABILITIES, createClient, killAll, streamTransport, within } from './modern-client.mjs'

const ROOT = path.join(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-probe-test-'))
after(async () => {
  await killAll()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
})

const tasks = { extensions: { 'io.modelcontextprotocol/tasks': {} } }
const withSkills = { extensions: { 'io.modelcontextprotocol/tasks': {}, [SKILLS_ID]: {} } }

describe('summarize', () => {
  const modern = [
    { dir: 'in', method: 'server/discover', id: 1, clientCapabilities: tasks },
    { dir: 'out', for: 'server/discover', id: 1, capabilities: { resources: {}, extensions: { [SKILLS_ID]: {} } } },
    { dir: 'in', method: 'subscriptions/listen', id: 2, clientCapabilities: tasks },
    { dir: 'in', method: 'skills/list', id: 3, clientCapabilities: withSkills },
    { dir: 'out', for: 'skills/list', id: 3, skills: ['skill://toolscript/jira-hints/SKILL.md'] },
    { dir: 'in', method: 'resources/list', id: 4, clientCapabilities: tasks },
    {
      dir: 'in',
      method: 'resources/read',
      id: 5,
      clientCapabilities: tasks,
      uri: 'skill://toolscript/jira-hints/SKILL.md',
    },
    { dir: 'in', method: 'tools/call', id: 6, clientCapabilities: tasks },
    { dir: 'out', for: 'tools/call', id: 6, resultType: 'input_required', inputRequests: ['approve'] },
  ]

  test('the client extensions are the union over all messages: the Skills one is only in the skills/list request', () => {
    const seen = summarize(modern)
    assert.deepEqual(seen.clientExtensions, [SKILLS_ID, 'io.modelcontextprotocol/tasks'])
    // The first message alone would say `tasks` only.
    assert.deepEqual(summarize(modern.slice(0, 1)).clientExtensions, ['io.modelcontextprotocol/tasks'])
  })

  test('the methods that were sent, the era and the answers', () => {
    const seen = summarize(modern)
    assert.equal(seen.firstMethod, 'server/discover')
    assert.equal(seen.era, 'modern')
    assert.equal(seen.skillsList, true)
    assert.equal(seen.skillsGet, false)
    assert.equal(seen.resourcesList, true)
    assert.deepEqual(seen.resourcesRead, ['skill://toolscript/jira-hints/SKILL.md'])
    assert.equal(seen.subscriptionsListen, true)
    assert.equal(seen.toolsCall, 1)
    assert.equal(seen.inputRequired, 1)
    assert.equal(seen.skillsOffered, 1)
    assert.deepEqual(seen.serverCapabilities, { resources: {}, extensions: { [SKILLS_ID]: {} } })
  })

  test('a legacy opening, a refused discover and an empty log', () => {
    const legacy = [
      { dir: 'in', method: 'initialize', id: 0 },
      { dir: 'out', for: 'initialize', id: 0, capabilities: { tools: {} } },
      { dir: 'in', method: 'tools/list', id: 1 },
    ]
    assert.equal(summarize(legacy).era, 'legacy')
    assert.equal(summarize(legacy).skillsList, false)
    const refused = [
      { dir: 'in', method: 'server/discover', id: 1 },
      { dir: 'out', for: 'server/discover', id: 1, error: -32601 },
      { dir: 'in', method: 'initialize', id: 2 },
    ]
    assert.equal(summarize(refused).era, 'legacy after a refused server/discover')
    assert.equal(summarize([]).era, 'no message')
    assert.equal(summarize([]).firstMethod, null)
  })

  test('parseLog skips a line that is not JSON', () => {
    assert.deepEqual(parseLog('{"a":1}\nnot json\n\n{"b":2}\n'), [{ a: 1 }, { b: 2 }])
  })
})

describe('the screens, the redaction and the plan', () => {
  test('slash lines and protocol rows come from the screen text', () => {
    const screen = [
      '  /toolscript:jira-hints  How to call the jira tools',
      '  /other  x',
      ' Protocol: 2026-07-28 ',
    ].join('\n')
    assert.deepEqual(slashLines(screen, 'toolscript'), ['/toolscript:jira-hints  How to call the jira tools'])
    assert.deepEqual(protocolRows(screen), ['Protocol: 2026-07-28'])
    assert.deepEqual(slashLines('No commands match "/toolscript"', 'other'), [])
  })

  test('a secret is redacted wherever it is, and a short value is left alone', () => {
    assert.equal(
      redact('key sk-ant-0123456789 end sk-ant-0123456789', ['sk-ant-0123456789']),
      'key <redacted> end <redacted>',
    )
    assert.equal(redact('abc', ['abc']), 'abc')
    assert.ok(!redact(`home ${os.homedir()}`, []).includes(os.homedir()))
  })

  test('each cell has a plan; only the cells with a turn spend, and a cap under the estimate refuses', () => {
    assert.deepEqual(CELL_NAMES, ['auto', 'legacy', 'auto-haiku', 'approval', 'roots'])
    for (const cell of CELL_NAMES) {
      const text = planText({ cell, head: ROOT, out: temp, maxSpend: 0.1, apiKey: false })
      assert.match(text, new RegExp(`^cell ${cell}:`))
      assert.match(text, /spend: estimate \$/)
      assert.ok(!text.includes('refused') && !text.includes('over the cap'), cell)
    }
    for (const cell of ['auto', 'legacy']) {
      assert.equal(CELLS[cell].turn, undefined)
      assert.match(
        planText({ cell, head: ROOT, out: temp, maxSpend: 0.1, apiKey: false }),
        /model turns: 0 \(no model call, no spend\)/,
      )
    }
    for (const cell of ['auto-haiku', 'approval', 'roots']) {
      assert.equal(typeof CELLS[cell].turn, 'string')
      assert.match(planText({ cell, head: ROOT, out: temp, maxSpend: 0.1, apiKey: false }), /model turns: 1 \(Haiku/)
    }
    assert.match(
      planText({ cell: 'auto-haiku', head: ROOT, out: temp, maxSpend: TURN_ESTIMATE_USD / 2, apiKey: false }),
      /over the cap/,
    )
    // An API key is named as such and never printed.
    assert.match(
      planText({ cell: 'auto', head: ROOT, out: temp, maxSpend: 0.1, apiKey: true }),
      /an API key from a file/,
    )
  })

  test('the script: --dry-run starts nothing, a cell over the cap is refused, a bad cell is a usage error', () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [path.join(ROOT, 'bench', 'skills-probe.mjs'), ...args], {
        encoding: 'utf8',
        windowsHide: true,
      })
    const dry = run('auto-haiku', '--dry-run', '--out', temp)
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /\(dry run: nothing started\)/)
    assert.ok(!fs.readdirSync(temp).some(n => n.startsWith('run-')), 'a dry run makes no run folder')
    const over = run('auto-haiku', '--max-spend', '0.01', '--out', temp)
    assert.equal(over.status, 2)
    assert.match(over.stdout, /refused: the estimate is over --max-spend/)
    assert.equal(run('nope').status, 2)
  })
})

describe('bench/tee.mjs between the raw client and a modern fake server', () => {
  test('every line passes unchanged both ways, and the log holds the methods, the capabilities and cut params', async () => {
    const log = path.join(temp, 'tee.log')
    const long = 'x'.repeat(500)
    const child = spawn(
      process.execPath,
      [
        path.join(ROOT, 'bench', 'tee.mjs'),
        log,
        process.execPath,
        path.join(import.meta.dirname, 'modern-server.mjs'),
        'modern',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    child.stderr.resume()
    const exited = new Promise(resolve => child.once('exit', resolve))
    const transport = streamTransport(child.stdout, child.stdin)
    const client = createClient(transport, { capabilities: CLAUDE_CODE_CAPABILITIES, timeoutMs: 10_000 })
    try {
      const discover = await client.discover()
      assert.deepEqual(discover.result.supportedVersions, ['2026-07-28'])
      const list = await client.request('tools/list', {})
      assert.ok(list.result.tools.length > 0)
      await client.request('tools/call', { name: 'echo', arguments: { text: long } })
      for (const line of transport.raw) assert.equal(JSON.parse(line).jsonrpc, '2.0')
    } finally {
      client.close()
      await within(exited, 10_000, 'the tee exit')
    }
    const lines = parseLog(fs.readFileSync(log, 'utf8'))
    const seen = summarize(lines)
    assert.equal(seen.firstMethod, 'server/discover')
    assert.equal(seen.era, 'modern')
    assert.deepEqual(seen.methods, ['server/discover', 'tools/list', 'tools/call'])
    assert.deepEqual(seen.clientExtensions, ['io.modelcontextprotocol/tasks'])
    assert.deepEqual(seen.serverCapabilities, { tools: { listChanged: true } })
    const call = lines.find(l => l.dir === 'in' && l.method === 'tools/call')
    assert.equal(call.tool, 'echo')
    assert.ok(!JSON.stringify(call).includes(long), 'a long argument is cut')
    assert.match(JSON.stringify(call.params), /\[500 characters\]/)
    assert.equal(call.version, '2026-07-28')
  })
})
