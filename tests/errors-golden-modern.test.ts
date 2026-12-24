// The golden cases of PR 5 (tests/errors-golden.test.ts) for a modern link (issue #154, PR 10, bar item 8). The server is
// tests/golden-server.mjs in its `modern` mode: the same tools and answers, spoken in the 2026-07-28 revision. With
// `TOOLSCRIPT_PROTOCOL=auto` the host probes, ends on the new protocol, and a model must read the same words as on the old one.
// tests/fixtures/errors-golden-modern.json records what the modern link gives (`GOLDEN_RECORD=1`). Each case is compared with the
// legacy value of tests/fixtures/errors-golden.json: a difference is named in `DIFFERENT` with its reason, and a text that names
// protocol internals to the model fails the test.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Config, ServerConfig, ServerKey } from '../src/core/config.ts'
import { runLogFile } from '../src/core/paths.ts'
import type { Rule } from '../src/core/policy.ts'
import { newKept, savedFiles } from '../src/core/protocol.ts'
import type { RunRecord } from '../src/core/runlog.ts'
import { connectAll, type Downstream } from '../src/host/downstream.ts'
import { runCode, type RunContext } from '../src/host/run.ts'

const SERVER = path.join(import.meta.dirname, 'golden-server.mjs')
const LEGACY = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'errors-golden.json'), 'utf8'),
) as Record<string, unknown>
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'errors-golden-modern.json')
const RECORD = process.env.GOLDEN_RECORD === '1'
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-golden-modern-'))
const TMP = path.join(ROOT, 'tmp')
fs.mkdirSync(TMP)
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = TMP
const opened: Downstream[] = []
after(async () => {
  await Promise.all(opened.map(d => d.close()))
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 })
})

const KEY = 'g' as ServerKey
const golden: Record<string, unknown> =
  RECORD || !fs.existsSync(FIXTURE) ? {} : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const recorded: Record<string, unknown> = {}
after(() => {
  if (RECORD) fs.writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`)
})

/** The cases whose modern value differs from the legacy one, with the reason. Everything else must be equal. */
const DIFFERENT: Record<string, string> = {}

const PROTOCOL_WORDS = /server\/discover|resultType|io\.modelcontextprotocol|2026-07-28|subscriptions\/listen|_meta/u

/** Asserts the modern value against its fixture, and against the legacy value of the same case. */
const settle = (name: string, value: unknown): void => {
  recorded[name] = value
  if (!RECORD) assert.deepEqual(value, golden[name], `the golden modern value of ${name} changed`)
  assert.ok(!PROTOCOL_WORDS.test(JSON.stringify(value)), `${name}: the text names protocol internals`)
  if (name in DIFFERENT) assert.notDeepEqual(value, LEGACY[name], `${name} is listed as different but equals legacy`)
  else assert.deepEqual(value, LEGACY[name], `${name}: the modern link gives other words than the old protocol`)
}

const rig = (options: { callSeconds?: number; signal?: AbortSignal } = {}) => {
  const home = fs.mkdtempSync(path.join(ROOT, 'home-'))
  const log = path.join(home, 'received.jsonl')
  const servers = new Map<ServerKey, ServerConfig>([
    [KEY, { kind: 'stdio', command: process.execPath, args: [SERVER, log, 'modern'], env: {} }],
  ])
  const downstream = connectAll(servers, '0', () => {}, { home, protocol: () => 'auto' })
  opened.push(downstream)
  const policy: Rule[] = [{ match: 'mcp__*', action: 'allow', index: 0 }]
  const config: Config = {
    servers,
    bridges: new Set(),
    guards: { bridges: new Set(), workspace: false },
    sandbox: { node: process.execPath, timeoutSeconds: 30, callTimeoutSeconds: options.callSeconds ?? 30 },
    policy,
    log: true,
  }
  const ctx: RunContext = {
    downstream,
    config,
    kept: newKept(1),
    written: new Map(),
    untrustedFiles: new Set(),
    saved: savedFiles(),
    shapes: new Map(),
    filesDir: path.join(ROOT, 'files', 'session'),
    policyNote: '',
    ask: async () => 'accept',
    canAsk: () => true,
    signal: options.signal ?? new AbortController().signal,
    log: () => {},
    home,
  }
  const lines = (): RunRecord[] => {
    const file = runLogFile(home)
    return fs.existsSync(file)
      ? fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(l => JSON.parse(l) as RunRecord)
      : []
  }
  const received = (): { method: string }[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(l => JSON.parse(l) as { method: string })
      : []
  return { run: (code: string) => runCode(ctx, code), lines, received, downstream }
}
type Rig = ReturnType<typeof rig>

const observe = async (r: Rig, tool: string): Promise<unknown> => {
  const program = `try { return "OK:" + JSON.stringify(await call(${JSON.stringify(`mcp__${KEY}__${tool}`)}, {})) } catch (e) { return "ERR:" + e.message }`
  const result = await r.run(program)
  const calls = r.lines().flatMap(l => l.calls.map(({ ms: _ms, ...rest }) => rest))
  return { isError: result.isError, text: result.text.split('\n--- ')[0], calls }
}

const ready = async (r: Rig): Promise<void> => {
  await r.downstream.settled
  const state = r.downstream.states()[0]
  assert.equal(state?.status === 'connected' && state.protocol, 'modern', JSON.stringify(state))
}

describe('the texts of a nested call that fails, on a modern link', () => {
  for (const tool of [
    'ok',
    'invalid_params',
    'no_method',
    'internal',
    'custom',
    'is_error',
    'no_structured',
    'bad_result',
    'bad_output',
    'not_listed',
  ]) {
    test(`a call of ${tool}`, async () => {
      const r = rig()
      await ready(r)
      settle(tool, await observe(r, tool))
    })
  }

  test('a call that stalls ends at the call limit, and the server is told to cancel it', async () => {
    const r = rig({ callSeconds: 1 })
    await ready(r)
    settle('stall', await observe(r, 'stall'))
    const end = Date.now() + 3_000
    while (!r.received().some(m => m.method === 'notifications/cancelled')) {
      assert.ok(Date.now() < end, 'no notifications/cancelled reached the server')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  })

  test('a child that exits during the call', async () => {
    const r = rig()
    await ready(r)
    settle('die', await observe(r, 'die'))
  })

  test('a call that the run cancels', async () => {
    const controller = new AbortController()
    const r = rig({ signal: controller.signal })
    await ready(r)
    // The run is cancelled once the call has reached the server, not after a guess of the time.
    const watch = setInterval(() => {
      if (r.received().some(m => m.method === 'tools/call')) controller.abort()
    }, 25)
    try {
      settle('cancelled', await observe(r, 'stall'))
    } finally {
      clearInterval(watch)
    }
  })
})

describe('what a modern link sends first', () => {
  test('it probes with server/discover, never sends initialize, and then lists and calls', async () => {
    const r = rig()
    await ready(r)
    await observe(r, 'ok')
    const methods = r.received().map(m => m.method)
    assert.deepEqual(methods, ['server/discover', 'tools/list', 'tools/call'])
    recorded.first = { methods }
    if (!RECORD) assert.deepEqual({ methods }, golden.first)
  })
})
