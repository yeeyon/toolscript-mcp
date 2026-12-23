// The follow of a background command in `runCode`, with the real sandbox and a fake process owner. These are the cases that
// need an order of events that a wire test cannot hold still: a cancel during a wait of the reader call, and a read that hangs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { COMMAND_PAIR } from '../src/core/background.ts'
import type { Config, ServerKey } from '../src/core/config.ts'
import { newKept, savedFiles } from '../src/core/protocol.ts'
import { runLogFile } from '../src/core/paths.ts'
import type { RunRecord } from '../src/core/runlog.ts'
import type { ServerState } from '../src/core/catalog.ts'
import type { Downstream } from '../src/host/downstream.ts'
import { runCode, type RunContext } from '../src/host/run.ts'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-bgrun-'))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))

const PATH = '0a1b2c3d-0000-4000-8000-000000000000.log'
const BEGIN = 'await call("mcp__bench__start_command", {exitCode: 23})'
const START = `return ${BEGIN}`
const reply = (value: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: value,
})

type Rig = {
  /** Called for each `read_command_output`. The default reports the exit at once. */
  reader?: (signal: AbortSignal) => Promise<unknown>
  /** Called when the host asks for the link of the reader (after the start). */
  onReaderLink?: () => void
  currentPolicy?: () => Promise<boolean>
  promote?: boolean
  capMs?: number
  why?: () => 'cancelled' | 'expired' | undefined
  signal?: AbortSignal
  timeoutSeconds?: number
}

const rig = (o: Rig = {}) => {
  const reads: string[] = []
  let started = false
  let released = 0
  let taken = 0
  const tools = ['start_command', 'read_command_output'].map(name => ({
    name,
    inputSchema: { type: 'object', properties: { exitCode: {}, backgroundOutputPath: {} } },
  }))
  const client = {
    callTool: async ({ name }: { name: string }, _schema: unknown, options: { signal: AbortSignal }) => {
      if (name === 'start_command') {
        started = true
        return reply({ backgroundOutputPath: PATH })
      }
      reads.push(name)
      return reply(
        o.reader === undefined
          ? { status: 'exited', exitCode: 23, output: 'tail line\n' }
          : await o.reader(options.signal),
      )
    },
  }
  const states: ServerState[] = [{ key: 'bench' as ServerKey, status: 'connected', tools }]
  const downstream = {
    settled: Promise.resolve(),
    settledFor: async () => {},
    states: () => states,
    retry: async () => {},
    relist: async () => {},
    client: async () => {
      if (started) o.onReaderLink?.()
      return { ok: true, client, hide: (text: string) => text, tools }
    },
    untrusted: () => false,
    distrust: () => {},
    close: async () => {},
  } as unknown as Downstream
  const home = fs.mkdtempSync(path.join(ROOT, 'home-'))
  const config: Config = {
    servers: new Map(),
    bridges: new Set(),
    guards: { bridges: new Set(), workspace: false },
    sandbox: {
      node: process.execPath,
      timeoutSeconds: o.timeoutSeconds ?? 20,
      callTimeoutSeconds: o.timeoutSeconds ?? 20,
    },
    policy: [{ match: 'mcp__*', action: 'allow', index: 0 }],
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
    filesDir: path.join(ROOT, 'files'),
    policyNote: '',
    ask: async () => 'accept',
    canAsk: () => false,
    signal: o.signal ?? new AbortController().signal,
    log: () => {},
    home,
    background: {
      server: 'bench',
      pair: COMMAND_PAIR,
      promote: () => o.promote ?? true,
      currentPolicy: o.currentPolicy ?? (async () => true),
      take: () => (taken++, () => void released++),
      why: o.why ?? (() => undefined),
      capMs: o.capMs ?? 60_000,
      promoteAfterMs: 1,
    },
  }
  const log = (): RunRecord[] =>
    fs
      .readFileSync(runLogFile(home), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as RunRecord)
  return { ctx, reads, log, slots: () => ({ taken, released }) }
}

test('a verified exit is a finished command, not an error, and the slot is released', async () => {
  const { ctx, reads, log, slots } = rig()
  const r = await runCode(ctx, START)
  assert.equal(r.isError, false, r.text)
  assert.match(r.text, /^Background command finished: FAILED, exit code 23, after \d+ s\./)
  assert.deepEqual(reads, ['read_command_output'])
  assert.deepEqual(slots(), { taken: 1, released: 1 })
  assert.equal(log()[0]!.background?.outcome, 'exit')
  assert.equal(log()[0]!.background?.reads, 1)
  assert.equal(log()[0]!.gain, undefined, 'the status report has no comparable direct result')
  assert.equal(log()[0]!.calls.length, 1)
})

test('a verified exit is no error when the program threw or ran past its limit after the receipt', async () => {
  for (const [exitCode, word] of [
    [0, 'PASSED'],
    [23, 'FAILED'],
  ] as const) {
    const threw = rig({ reader: async () => ({ status: 'exited', exitCode, output: 'tail\n' }) })
    const r = await runCode(threw.ctx, `${BEGIN}; throw new Error('boom-after-start')`)
    assert.equal(r.isError, false, r.text)
    assert.match(r.text, new RegExp(`^Background command finished: ${word}, exit code ${exitCode}`))
    assert.match(r.text, /The program stopped with an exception after the command had begun/)
    assert.ok(r.text.indexOf('finished') < r.text.indexOf('boom-after-start'))
    assert.equal(threw.log()[0]!.background?.outcome, 'exit')
  }
  const slow = rig({ timeoutSeconds: 1, reader: async () => ({ status: 'exited', exitCode: 0, output: 'ok\n' }) })
  const limited = await runCode(
    slow.ctx,
    `${BEGIN}; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)`,
  )
  assert.equal(limited.isError, false, limited.text)
  assert.match(limited.text, /^Background command finished: PASSED, exit code 0/)
  assert.match(limited.text, /The program stopped at its time limit while it waited\./)
  assert.match(limited.text, /ran past the time limit of 1 s/)
  assert.doesNotMatch(limited.text.split('\n\n')[0]!, /fail/i)
})

test('a cancel that lands while the policy is read sends no reader call', async () => {
  const stop = new AbortController()
  const { ctx, reads, log } = rig({
    signal: stop.signal,
    currentPolicy: async () => (stop.abort(), true),
    why: () => 'cancelled',
  })
  const r = await runCode(ctx, START)
  assert.deepEqual(reads, [])
  assert.equal(r.isError, true)
  assert.match(r.text, /NOT VERIFIED \(the host was stopping\)/)
  assert.equal(log()[0]!.background?.outcome, 'cancelled')
})

test('a cancel that lands while the link of the reader is awaited sends no reader call', async () => {
  const stop = new AbortController()
  const { ctx, reads, log } = rig({ signal: stop.signal, onReaderLink: () => stop.abort(), why: () => 'cancelled' })
  const r = await runCode(ctx, START)
  assert.deepEqual(reads, [])
  assert.equal(r.isError, true)
  assert.equal(log()[0]!.background?.outcome, 'cancelled')
  assert.equal(log()[0]!.calls.length, 1, 'the cut-off read is no refusal')
})

test('a read that hangs is cut at the cap of the wait, which ends as the limit', async () => {
  let seen: AbortSignal | undefined
  const { ctx, reads, log, slots } = rig({
    capMs: 3000,
    // Like the SDK client, a call that hangs ends with an error when its signal aborts.
    reader: signal => (
      (seen = signal),
      new Promise<never>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      )
    ),
  })
  const began = Date.now()
  const r = await runCode(ctx, START)
  assert.ok(Date.now() - began < 10_000)
  assert.equal(r.isError, true)
  assert.match(r.text, /^Background command NOT FINISHED after \d+ s: still running\./)
  assert.deepEqual(reads, ['read_command_output'])
  assert.equal(seen?.aborted, true)
  assert.deepEqual(slots(), { taken: 1, released: 1 })
  assert.equal(log()[0]!.background?.outcome, 'limit')
  assert.equal(log()[0]!.calls.length, 1)
})

test('an expired task and a policy that cannot be read are logged for what they are', async () => {
  const stop = new AbortController()
  const expired = rig({ signal: stop.signal, currentPolicy: async () => (stop.abort(), true), why: () => 'expired' })
  await runCode(expired.ctx, START)
  assert.equal(expired.log()[0]!.background?.outcome, 'expired')
  const changed = rig({ currentPolicy: async () => false })
  const r = await runCode(changed.ctx, START)
  assert.match(r.text, /NOT VERIFIED \(the policy changed or could not be read\)/)
  assert.deepEqual(changed.reads, [])
  assert.equal(changed.log()[0]!.background?.outcome, 'stopped')
})

test('a wait that throws still names the reader and the path of the receipt', async () => {
  const { ctx, slots } = rig({
    currentPolicy: async () => {
      throw new Error('boom')
    },
  })
  const r = await runCode(ctx, START)
  assert.equal(r.isError, true)
  assert.ok(r.text.includes(`mcp__bench__read_command_output({"backgroundOutputPath": "${PATH}"})`), r.text)
  assert.deepEqual(slots(), { taken: 1, released: 1 })
})

test('a command that a signal ended is no verified exit', async () => {
  const { ctx } = rig({ reader: async () => ({ status: 'exited', exitCode: null, signal: 'SIGKILL' }) })
  const r = await runCode(ctx, START)
  assert.equal(r.isError, true)
  assert.match(r.text, /NOT VERIFIED \(the command was ended by a signal and reported no exit code\)/)
  assert.match(r.text, /Do not start it again\./)
})

test('a working run that cannot become a task stops following and says not to restart it', async () => {
  const { ctx, reads, slots } = rig({ promote: false, reader: async () => ({ status: 'working' }) })
  const r = await runCode(ctx, START)
  assert.equal(r.isError, true)
  assert.match(r.text, /backgroundOutputPath/)
  assert.match(r.text, /^Background command: exit NOT VERIFIED \(no task slot was available\)/)
  assert.match(r.text, /Do not start it again\./)
  assert.deepEqual(reads, ['read_command_output'])
  assert.deepEqual(slots(), { taken: 1, released: 1 })
})
