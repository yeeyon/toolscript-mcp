// The 2026-07-28 protocol downstream, for direct and lazy stdio links and HTTP links (issue #154, PR 10): with `auto` the host
// probes with server/discover, speaks the new protocol to a server that answers, and ends on the old protocol, with the bytes of
// 1.0.5, for every old server kind. The peers are the raw JSON-RPC fakes of C0 (tests/modern-server.mjs, tests/modern-http.mjs).

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Protocol, ServerConfig, ServerKey } from '../src/core/config.ts'
import { protocolWords } from '../src/core/catalog.ts'
import type { CachedList } from '../src/core/lazy.ts'
import { ChildTransport } from '../src/host/childtransport.ts'
import { connectAll, type ConnectOptions, type Downstream, type ToolsStore } from '../src/host/downstream.ts'
import type { Config } from '../src/core/config.ts'
import { runLogFile } from '../src/core/paths.ts'
import { INPUT_REQUIRED_TEXT, newKept, savedFiles } from '../src/core/protocol.ts'
import { runCode, type RunContext } from '../src/host/run.ts'
import { callClientTool } from '../src/host/sdk/client.ts'
import { storeFile } from '../src/host/oauth.ts'
import { signRequest } from '../src/host/sigv4.ts'
import { startHttp } from './modern-http.mjs'
import { HTTP_KINDS, STDIO_KINDS, stdioArgs } from './modern-core.mjs'
import { McpServer, StreamableHTTPServerTransport } from './sdk-v1.mjs'

const SERVER = path.join(import.meta.dirname, 'modern-server.mjs')
const GOLDEN = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'initialize-golden.json'), 'utf8'),
) as Record<string, string>
const KEY = 'm' as ServerKey
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-modern-down-'))
const opened: Downstream[] = []
const closers: (() => void)[] = []
after(async () => {
  await Promise.all(opened.map(d => d.close()))
  closers.forEach(close => close())
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 })
})

// Each child that a stdio link starts, and each message it sends, in order.
const starts: number[] = []
const sent: { child: number; message: { method?: string; params?: unknown } }[] = []
const start = ChildTransport.prototype.start
const send = ChildTransport.prototype.send
const ids = new WeakMap<ChildTransport, number>()
let lastChild: ChildTransport | undefined
// A test sets it to hold a `tools/list` request back for that many ms, so its answer comes late.
let listDelayMs = 0
// A test sets it to hold each `tools/list` request back until the promise settles: the order of the calls is then decided, not a clock.
let listGate: Promise<void> | undefined
// A test sets it to make that many next `tools/list` requests fail with a JSON-RPC error, after `listGate`.
let failLists = 0
// A test pushes promises here: the answer of each next `tools/call` (in order) is held back until its promise settles.
const callHolds: Promise<void>[] = []
// A test pushes promises here: the answer of each next `tools/list` (in order) is held back until its promise settles, so the server computed the list before.
const answerHolds: Promise<void>[] = []
const held = new WeakMap<ChildTransport, Map<unknown, Promise<void>>>()
// The method of each notification and request that a child sent the host, in order.
const received: string[] = []
ChildTransport.prototype.start = function () {
  lastChild = this
  ids.set(this, starts.length)
  starts.push(starts.length)
  let handler = this.onmessage
  Object.defineProperty(this, 'onmessage', {
    configurable: true,
    get: () =>
      handler &&
      ((message: { id?: unknown; method?: string }) => {
        if (message.method !== undefined) received.push(message.method)
        const hold = message.method === undefined ? held.get(this)?.get(message.id) : undefined
        if (hold === undefined) return handler!(message as never)
        held.get(this)!.delete(message.id)
        void hold.then(() => handler!(message as never))
      }),
    set: value => void (handler = value),
  })
  return start.call(this)
}
ChildTransport.prototype.send = function (message, ...rest) {
  sent.push({ child: ids.get(this) ?? -1, message: message as { method?: string } })
  const own = message as { id?: unknown; method?: string }
  if (own.method === 'tools/call' && callHolds.length > 0) {
    if (!held.has(this)) held.set(this, new Map())
    held.get(this)!.set(own.id, callHolds.shift()!)
  }
  if (own.method === 'tools/list' && answerHolds.length > 0) {
    if (!held.has(this)) held.set(this, new Map())
    held.get(this)!.set(own.id, answerHolds.shift()!)
  }
  if (own.method === 'tools/list' && failLists > 0) {
    failLists--
    const answer = () =>
      queueMicrotask(() =>
        this.onmessage?.({ jsonrpc: '2.0', id: own.id, error: { code: -32603, message: 'boom' } } as never),
      )
    return (listGate ?? Promise.resolve()).then(answer)
  }
  if (listGate !== undefined && (message as { method?: string }).method === 'tools/list')
    return listGate.then(() => send.call(this, message, ...rest))
  if (listDelayMs > 0 && (message as { method?: string }).method === 'tools/list')
    return new Promise(resolve => setTimeout(() => resolve(send.call(this, message, ...rest)), listDelayMs))
  return send.call(this, message, ...rest)
}
after(() => {
  ChildTransport.prototype.start = start
  ChildTransport.prototype.send = send
})

const memoryStore = (): ToolsStore => {
  const saved = new Map<string, CachedList>()
  return {
    key: s => JSON.stringify([s.command, s.args]),
    load: async () => new Map(saved),
    save: async (id, tools) => void saved.set(id, { at: Date.now(), tools }),
  }
}

const open = async (servers: Map<ServerKey, ServerConfig>, flag: Protocol, extra: ConnectOptions = {}) => {
  starts.length = 0
  sent.length = 0
  const log: string[] = []
  const downstream = connectAll(servers, '0', line => void log.push(line), {
    home: HOME,
    protocol: () => flag,
    connectTimeoutMs: 6_000,
    firstWaitMs: 20_000,
    ...extra,
  })
  opened.push(downstream)
  await downstream.settled
  return { downstream, log }
}

/** The names of the tools, and whether a call of `echo` works. */
const serves = async (downstream: Downstream): Promise<void> => {
  const link = await downstream.client(KEY)
  assert.ok(link.ok, link.ok ? '' : link.reason)
  assert.deepEqual(link.tools.map(t => t.name).sort(), ['echo', 'slow'])
  const result = await link.client.callTool({ name: 'echo', arguments: { a: 1 } })
  assert.notEqual(result.isError, true)
}

const stateOf = (downstream: Downstream) => downstream.states()[0]!

/** What each kind of stdio peer comes to, on each flag: the protocol of the link, and the children that were started. */
const stdioOutcome = (kind: string, flag: Protocol): { protocol: 'modern' | 'legacy' | 'failed'; children: number } => {
  if (flag === 'legacy')
    return kind === 'modern' ? { protocol: 'failed', children: 1 } : { protocol: 'legacy', children: 1 }
  if (kind === 'modern' || kind === 'dual') return { protocol: 'modern', children: 1 }
  // A child that exits, closes its output or never answers, and a -32022 that offers a modern version, end the probe in an
  // error that the SDK does not turn into a fallback: the host closes that child and starts one on the old protocol.
  if (['exits', 'closes', 'silent', 'e32022-modern'].includes(kind)) return { protocol: 'legacy', children: 2 }
  return { protocol: 'legacy', children: 1 }
}

/** The `initialize` that the child that serves got is the one of 1.0.5: whole when it is the first message, else its params. */
const goldenInitialize = (child: number): void => {
  const own = sent.filter(s => s.child === child)
  const index = own.findIndex(s => s.message.method === 'initialize')
  assert.ok(index >= 0, 'the serving child got an initialize')
  const golden = JSON.parse(GOLDEN.stdio!) as { params: unknown }
  assert.deepEqual(own[index]!.message.params, golden.params)
  if (index === 0) assert.equal(JSON.stringify(own[0]!.message), GOLDEN.stdio)
}

const STDIO_TITLES = {
  direct: 'the direct link: every kind of the peer on legacy and auto',
  lazy: 'the lazy link: every kind of the peer on legacy and auto',
}
for (const link of ['direct', 'lazy'] as const) {
  describe(STDIO_TITLES[link], () => {
    for (const flag of ['legacy', 'auto'] as const) {
      for (const kind of STDIO_KINDS as string[]) {
        test(`${link} ${kind} on ${flag}`, async () => {
          const server: ServerConfig = {
            kind: 'stdio',
            command: process.execPath,
            args: [SERVER, ...stdioArgs(kind)],
            env: {},
            ...(link === 'lazy' && { lazy: true }),
          }
          const { downstream } = await open(new Map([[KEY, server]]), flag, {
            ...(link === 'lazy' && { lazy: { bridges: new Set(), idleMs: 60_000, cache: memoryStore() } }),
            // `slow` answers the probe after 1.5 s, and the probe clock includes the start of the child: under load 3 s is not
            // enough. The cap of the probe is a connect option, and production keeps PROBE_MS.
            ...(kind === 'slow' && { probeMs: 15_000 }),
          })
          const want = stdioOutcome(kind, flag)
          const state = stateOf(downstream)
          if (want.protocol === 'failed') {
            assert.equal(state.status, 'failed')
          } else {
            assert.equal(state.status, 'connected', JSON.stringify(state))
            // A link that never probed (the flag `legacy`) names no protocol: `doctor` prints what 1.0.5 prints.
            assert.equal(state.status === 'connected' && state.protocol, flag === 'legacy' ? undefined : want.protocol)
            await serves(downstream)
            if (want.protocol === 'legacy') goldenInitialize(starts.length - 1)
          }
          assert.equal(starts.length, want.children, `children started: ${starts.length}`)
          if (flag === 'legacy') assert.ok(!sent.some(s => s.message.method === 'server/discover'), 'a probe on legacy')
        })
      }
    }
  })
}

describe('a server that needed the old protocol skips the probe later', () => {
  test('a direct server that exits on the probe is not probed again at its reconnect', async () => {
    const server: ServerConfig = { kind: 'stdio', command: process.execPath, args: [SERVER, 'exits'], env: {} }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto')
    assert.equal(starts.length, 2)
    const probes = () => sent.filter(s => s.message.method === 'server/discover').length
    assert.equal(probes(), 1)
    // The link is lost with its child: the next use connects again, with no probe and one child.
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    await link.client.close()
    await downstream.retry([KEY])
    await serves(downstream)
    assert.equal(starts.length, 3, 'one child for the reconnect')
    assert.equal(probes(), 1, 'no probe at the reconnect')
  })
})

describe('the calls of one Promise.all share the tool list that is in flight', () => {
  const tick = (ms = 100) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const listsSent = () => sent.filter(s => s.message.method === 'tools/list').length
  const untilListsSent = async (n: number): Promise<void> => {
    const end = Date.now() + 10_000
    while (listsSent() < n) {
      assert.ok(Date.now() < end, 'the tool list was not asked for')
      await tick(10)
    }
  }
  const setup = async (extra: ConnectOptions, flag: Protocol = 'auto') => {
    let clock = 1_000_000
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [SERVER, flag === 'auto' ? 'modern' : 'dual'],
      env: {},
    }
    const { downstream, log } = await open(new Map([[KEY, server]]), flag, {
      now: () => clock,
      listFloorMs: 20,
      ...extra,
    })
    const gate = (() => {
      let release = () => {}
      const held = new Promise<void>(resolve => (release = resolve))
      return { held, release }
    })()
    return { downstream, gate, log, pass: () => void (clock += 6_000), advance: (ms: number) => void (clock += ms) }
  }
  const settleAll = async <T>(promises: Promise<T>[]): Promise<T[]> => Promise.all(promises)

  const untilHas = async (downstream: Downstream, name: string): Promise<void> => {
    const end = Date.now() + 10_000
    for (;;) {
      const state = downstream.states()[0]!
      if (state.status === 'connected' && state.tools.some(t => t.name === name)) return
      assert.ok(Date.now() < end, `the list with ${name} did not end`)
      await tick(10)
    }
  }

  test('a call on a stale list goes on with the held list while the refresh is held, and the next call has the new one', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 5_000 })
    // A tool with no notice: only the refresh shows it.
    await lastChild!.send({ control: 'add-tool', name: 'extra', quiet: true } as never)
    pass()
    const before = listsSent()
    listGate = gate.held
    try {
      const link = await downstream.client(KEY)
      assert.ok(link.ok, link.ok ? '' : link.reason)
      assert.ok(!link.tools.some(t => t.name === 'extra'), 'the held list, not the new one')
      await untilListsSent(before + 1)
      gate.release()
      await untilHas(downstream, 'extra')
      const next = await downstream.client(KEY)
      assert.ok(next.ok && next.tools.some(t => t.name === 'extra'))
      assert.equal(listsSent() - before, 1)
    } finally {
      listGate = undefined
      gate.release()
    }
  })

  test('8 calls on a stale list, some during the refresh: all ok before the list is released, one list', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 5_000 })
    await lastChild!.send({ control: 'add-tool', name: 'extra', quiet: true } as never)
    pass()
    const before = listsSent()
    listGate = gate.held
    try {
      const calls = [downstream.client(KEY)]
      await untilListsSent(before + 1)
      for (let i = 1; i < 8; i++) {
        calls.push(downstream.client(KEY))
        if (i % 3 === 0) await tick(10)
      }
      const links = await settleAll(calls)
      assert.ok(
        links.every(l => l.ok),
        JSON.stringify(links.map(l => l.ok || l.reason)),
      )
      gate.release()
      await untilHas(downstream, 'extra')
      assert.equal(listsSent() - before, 1)
    } finally {
      listGate = undefined
      gate.release()
    }
  })

  test('a fresh list starts no list, a stale one starts one list that no call waits for (stdio)', async () => {
    const { downstream, advance } = await setup({ retryWaitMs: 5_000 })
    const before = listsSent()
    advance(4_000)
    await downstream.client(KEY)
    await tick(50)
    assert.equal(listsSent() - before, 0, 'a ttlMs of 1 s counts as 5 s: no list at 4 s')
    advance(2_000)
    await downstream.client(KEY)
    await untilListsSent(before + 1)
    await tick(50)
    assert.equal(listsSent() - before, 1)
  })

  test('a name that the held list lacks still waits for a list, also when the list is stale', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 5_000 })
    await lastChild!.send({ control: 'add-tool', name: 'extra', quiet: true } as never)
    pass()
    const before = listsSent()
    listGate = gate.held
    try {
      const stale = await downstream.client(KEY)
      assert.ok(stale.ok)
      let done = false
      const miss = downstream
        .relist(KEY)
        .then(() => downstream.client(KEY))
        .finally(() => void (done = true))
      await untilListsSent(before + 1)
      await tick()
      assert.equal(done, false, 'the relist went on with the gate closed')
      gate.release()
      const link = await miss
      assert.ok(link.ok && link.tools.some(t => t.name === 'extra'))
    } finally {
      listGate = undefined
      gate.release()
    }
  })

  test('a refresh that hangs does not stop the calls, and a notice in that time ends at the deadline of its call', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 400 })
    pass()
    listGate = gate.held
    try {
      const first = await downstream.client(KEY)
      assert.ok(first.ok, first.ok ? '' : first.reason)
      await untilListsSent(listsSent() + 1)
      const again = await downstream.client(KEY)
      assert.ok(again.ok, 'the held list serves the call while the refresh hangs')
      received.length = 0
      await lastChild!.send({ control: 'add-tool', name: 'extra' } as never)
      const until = Date.now() + 10_000
      while (!received.includes('notifications/tools/list_changed')) {
        assert.ok(Date.now() < until, 'the list change did not come')
        await tick(10)
      }
      await new Promise(resolve => setImmediate(resolve))
      const noticed = await downstream.client(KEY)
      assert.equal(noticed.ok, false)
      assert.match(noticed.ok ? '' : noticed.reason, /changed its tools, and its new tool list did not come in time/u)
    } finally {
      listGate = undefined
      gate.release()
    }
  })

  test('a refresh that fails keeps the link and the held list, rejects no call, and the next list waits 5 s', async () => {
    const { downstream, gate, pass, advance, log } = await setup({ retryWaitMs: 5_000 })
    pass()
    const before = listsSent()
    listGate = gate.held
    failLists = 1
    // The answer of the `slow` call is held until the refresh failed, so the call is in flight when it does.
    const answer = (() => {
      let release = () => {}
      return { held: new Promise<void>(resolve => (release = resolve)), release }
    })()
    callHolds.push(answer.held)
    try {
      const link = await downstream.client(KEY)
      assert.ok(link.ok, link.ok ? '' : link.reason)
      let slowDone = false
      const slow = link.ok
        ? link.client.callTool({ name: 'slow', arguments: { ms: 1 } }).finally(() => void (slowDone = true))
        : Promise.reject(new Error('x'))
      await untilListsSent(before + 1)
      gate.release()
      const until = Date.now() + 10_000
      while (!log.some(line => line.includes('could not refresh the tool list'))) {
        assert.ok(Date.now() < until, 'the failed refresh was not logged')
        await tick(10)
      }
      assert.equal(log.filter(line => line.includes('could not refresh')).length, 1, 'one line')
      await tick()
      assert.equal(slowDone, false, 'the call is still in flight when the refresh failed')
      answer.release()
      const result = await slow
      assert.ok(!(result as { isError?: boolean }).isError, 'the call in flight ended ok')
      assert.equal(downstream.states()[0]!.status, 'connected')
      const next = await downstream.client(KEY)
      assert.ok(next.ok && next.tools.length === 2, 'the held list')
      advance(4_000)
      await downstream.client(KEY)
      await tick(50)
      assert.equal(listsSent() - before, 1, 'no second list before 5 s')
      advance(2_000)
      await downstream.client(KEY)
      await untilListsSent(before + 2)
      assert.equal(downstream.states()[0]!.status, 'connected')
    } finally {
      failLists = 0
      callHolds.length = 0
      answer.release()
      listGate = undefined
      gate.release()
    }
  })

  test('a refresh that fails after the link was closed prints no line about the held list', async () => {
    const { downstream, gate, pass, log } = await setup({ retryWaitMs: 5_000 })
    pass()
    const before = listsSent()
    listGate = gate.held
    failLists = 1
    try {
      const link = await downstream.client(KEY)
      assert.ok(link.ok)
      await untilListsSent(before + 1)
      await downstream.close()
      gate.release()
      await tick(100)
      assert.ok(!log.some(line => line.includes('could not refresh')), log.join('\n'))
    } finally {
      failLists = 0
      listGate = undefined
      gate.release()
    }
  })

  test('on the legacy flag a list that is 6 s old starts no list', async () => {
    const { downstream, pass } = await setup({}, 'legacy')
    const before = listsSent()
    pass()
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    await tick(50)
    assert.equal(listsSent() - before, 0)
  })

  test('a call that starts after a change notice waits for a list that started after it', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 5_000 })
    pass()
    const before = listsSent()
    const next = (() => {
      let release = () => {}
      return { held: new Promise<void>(resolve => (release = resolve)), release }
    })()
    // The answer of list 1 is held: the server made it before the tool was added, so only a list after the notification has `extra`.
    // The answer of that second list is held too, so the call after the change is seen waiting for it.
    answerHolds.push(gate.held, next.held)
    try {
      const first = await downstream.client(KEY)
      assert.ok(first.ok && !first.tools.some(t => t.name === 'extra'), 'the stale call goes on at once')
      await untilListsSent(before + 1)
      received.length = 0
      await lastChild!.send({ control: 'add-tool', name: 'extra' } as never)
      const until = Date.now() + 10_000
      while (!received.includes('notifications/tools/list_changed')) {
        assert.ok(Date.now() < until, 'the list change did not come')
        await tick(10)
      }
      // The handler of the SDK runs in the microtasks after the message.
      await new Promise(resolve => setImmediate(resolve))
      let settled = false
      const later = downstream.client(KEY).finally(() => void (settled = true))
      gate.release()
      await untilListsSent(before + 2)
      await tick()
      assert.equal(settled, false, 'the call went on with the list from before the change')
      next.release()
      const link = await later
      assert.ok(link.ok, link.ok ? '' : link.reason)
      assert.ok(link.ok && link.tools.some(t => t.name === 'extra'))
      assert.equal(listsSent() - before, 2)
    } finally {
      answerHolds.length = 0
      gate.release()
      next.release()
    }
  })

  for (const flag of ['auto', 'legacy'] as const) {
    test(`a second relist during the miss list waits for it, a third after it does not list again (${flag})`, async () => {
      const { downstream, gate } = await setup({ retryWaitMs: 5_000 }, flag)
      const before = listsSent()
      listGate = gate.held
      try {
        // A tool that the server adds with no notification: only the miss list shows it.
        await lastChild!.send({ control: 'add-tool', name: 'extra', quiet: true } as never)
        let secondDone = false
        const first = downstream.relist(KEY).then(() => downstream.client(KEY))
        await untilListsSent(before + 1)
        const second = downstream
          .relist(KEY)
          .then(() => void (secondDone = true))
          .then(() => downstream.client(KEY))
        await tick()
        assert.equal(secondDone, false, 'the second relist went on while the list was in flight')
        gate.release()
        for (const link of await Promise.all([first, second]))
          assert.ok(link.ok && link.tools.some(t => t.name === 'extra'), 'the added tool is listed after each relist')
        assert.equal(listsSent() - before, 1)
        await downstream.relist(KEY)
        assert.equal(listsSent() - before, 1, 'one list for a miss in MISS_WAIT_MS')
      } finally {
        listGate = undefined
        gate.release()
      }
    })
  }

  test('a second relist waits for the list of the first miss, not for the list that was already in flight', async () => {
    const { downstream, gate, pass } = await setup({ retryWaitMs: 5_000 })
    pass()
    const before = listsSent()
    const second = (() => {
      let release = () => {}
      return { held: new Promise<void>(resolve => (release = resolve)), release }
    })()
    // List 1 (a stale refresh) is held; the miss list 2 is held after it.
    answerHolds.push(gate.held, second.held)
    try {
      const stale = downstream.client(KEY)
      await untilListsSent(before + 1)
      await lastChild!.send({ control: 'add-tool', name: 'extra', quiet: true } as never)
      const b = downstream.relist(KEY)
      let cDone = false
      const c = downstream.relist(KEY).then(() => void (cDone = true))
      await tick()
      gate.release()
      await stale
      await untilListsSent(before + 2)
      await tick()
      assert.equal(cDone, false, 'the second relist went on with the list of the stale refresh')
      second.release()
      await Promise.all([b, c])
      const link = await downstream.client(KEY)
      assert.ok(link.ok && link.tools.some(t => t.name === 'extra'))
      assert.equal(listsSent() - before, 2)
    } finally {
      answerHolds.length = 0
      gate.release()
      second.release()
    }
  })
})

describe('a modern stdio link and its tool list changes', () => {
  const toolNames = (downstream: Downstream): string[] => {
    const state = stateOf(downstream)
    return state.status === 'connected' ? state.tools.map(t => t.name) : []
  }
  const untilExtra = async (downstream: Downstream): Promise<void> => {
    const until = Date.now() + 8_000
    while (!toolNames(downstream).includes('extra')) {
      assert.ok(Date.now() < until, 'the new tool was not listed')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  test('a direct link sees add-tool on its listen stream', async () => {
    const server: ServerConfig = { kind: 'stdio', command: process.execPath, args: [SERVER, 'modern'], env: {} }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto', { listFloorMs: 50 })
    assert.ok(sent.some(s => s.message.method === 'subscriptions/listen'))
    await lastChild!.send({ control: 'add-tool', name: 'extra' } as never)
    await untilExtra(downstream)
  })

  test('a new browser tool vetoes an idle stop for the life of a declared stateless process', async () => {
    const server: ServerConfig = { kind: 'stdio', command: process.execPath, args: [SERVER, 'modern'], env: {} }
    const { downstream, log } = await open(new Map([[KEY, server]]), 'auto', {
      lazy: { bridges: new Set(), idleOnly: new Set([KEY]), idleMs: 500, cache: memoryStore() },
      listFloorMs: 50,
    })
    await lastChild!.send({ control: 'add-tool', name: 'browser_open' } as never)
    const end = Date.now() + 8000
    while (!toolNames(downstream).includes('browser_open')) {
      assert.ok(Date.now() < end, 'missing browser tool')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(log.some(s => s.includes('idle stop disabled')))
    await lastChild!.send({ control: 'remove-tool', name: 'browser_open' } as never)
    await new Promise(resolve => setTimeout(resolve, 1000))
    assert.equal(stateOf(downstream).status, 'connected')
    await serves(downstream)
    assert.equal(starts.length, 1)
  })

  test('a lazy link sees add-tool while awake, still sleeps after idleMs, and the wake serves on the modern protocol', async () => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [SERVER, 'modern'],
      env: {},
      lazy: true,
    }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto', {
      lazy: { bridges: new Set(), idleMs: 1_000, cache: memoryStore() },
      listFloorMs: 50,
    })
    const first = stateOf(downstream)
    assert.equal(first.status === 'connected' && first.protocol, 'modern')
    assert.ok(
      sent.some(s => s.message.method === 'subscriptions/listen'),
      'a lazy link opens the listen stream',
    )
    await lastChild!.send({ control: 'add-tool', name: 'extra' } as never)
    await untilExtra(downstream)
    const end = Date.now() + 10_000
    while (stateOf(downstream).status !== 'asleep') {
      assert.ok(Date.now() < end, 'the modern lazy link never went asleep')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await serves(downstream)
    const woke = stateOf(downstream)
    assert.equal(woke.status === 'connected' && woke.protocol, 'modern')
    assert.equal(starts.length, 2, 'one child at the first start, one at the wake')
  })
})

describe('a server that fails both attempts is not remembered as an old one', () => {
  test('a command that exits at once is probed again at its retry', async () => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      env: {},
    }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto')
    assert.equal(stateOf(downstream).status, 'failed')
    const probes = () => sent.filter(s => s.message.method === 'server/discover').length
    assert.equal(probes(), 1)
    await downstream.retry([KEY])
    assert.equal(probes(), 2, 'the retry probed again: the server was not taken for an old one')
  })
})

describe('a lazy server that needed the old protocol skips the probe at its wake', () => {
  test('it starts warm (probe, then the fallback child), sleeps, and the wake starts one child with no probe', async () => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [SERVER, 'exits'],
      env: {},
      lazy: true,
    }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto', {
      lazy: { bridges: new Set(), idleMs: 1_000, cache: memoryStore() },
    })
    const probes = () => sent.filter(s => s.message.method === 'server/discover').length
    assert.equal(starts.length, 2, 'the probe child and the fallback child')
    assert.equal(probes(), 1)
    const end = Date.now() + 10_000
    while (stateOf(downstream).status !== 'asleep') {
      assert.ok(Date.now() < end, 'the idle stop did not come')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await serves(downstream)
    assert.equal(starts.length, 3, 'one child at the wake')
    assert.equal(probes(), 1, 'no probe at the wake')
    goldenInitialize(starts.length - 1)
  })
})

describe('the HTTP link: every kind of the peer on legacy and auto', () => {
  const REFUSED = ['probe-401', 'probe-403', 'probe-500', 'probe-503', 'probe-307', 'probe-hang']
  const reasonOf = async (
    kind: string,
    flag: Protocol,
  ): Promise<{ status: string; reason?: string; protocol?: string }> => {
    const peer = await startHttp(kind)
    closers.push(() => void peer.close())
    const server: ServerConfig = { kind: 'http', url: peer.url, headers: {} }
    const { downstream } = await open(
      new Map([[KEY, server]]),
      flag,
      kind === 'probe-hang' ? { connectTimeoutMs: 4_000 } : {},
    )
    const state = stateOf(downstream)
    if (state.status === 'connected') await serves(downstream)
    return {
      status: state.status,
      ...(state.status === 'failed' && { reason: state.reason.replace(/:\d{2,5}/gu, ':N') }),
      ...(state.status === 'connected' && { protocol: state.protocol }),
    }
  }
  for (const flag of ['legacy', 'auto'] as const) {
    for (const kind of HTTP_KINDS as string[]) {
      test(`http ${kind} on ${flag}`, async () => {
        const got = await reasonOf(kind, flag)
        if (kind === 'modern') {
          assert.equal(got.status, flag === 'auto' ? 'connected' : 'failed')
          if (flag === 'auto') assert.equal(got.protocol, 'modern')
        } else if (kind === 'params') {
          assert.equal(got.status, 'connected', JSON.stringify(got))
          assert.equal(got.protocol, flag === 'legacy' ? undefined : 'modern')
        } else if (REFUSED.includes(kind)) {
          assert.equal(got.status, 'failed', JSON.stringify(got))
          // The reason on auto is the reason on legacy, byte for byte (the hang ends on a clock, so it is not compared).
          if (flag === 'auto' && kind !== 'probe-hang')
            assert.equal(got.reason, (await reasonOf(kind, 'legacy')).reason)
        } else {
          assert.equal(got.status, 'connected', JSON.stringify(got))
          assert.equal(got.protocol, flag === 'legacy' ? undefined : 'legacy')
        }
      })
    }
  }
})

describe('the HTTP link with OAuth and with SigV4', () => {
  const peerOf = async (kind: string) => {
    const peer = await startHttp(kind)
    closers.push(() => void peer.close())
    return peer
  }

  for (const flag of ['legacy', 'auto'] as const) {
    for (const kind of ['probe-401', 'legacy', 'modern']) {
      test(`http-oauth ${kind} on ${flag}`, async () => {
        const peer = await peerOf(kind)
        const file = storeFile(HOME, KEY, peer.url)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const client = { info: { client_id: 'c' }, redirectUrl: 'http://127.0.0.1:1/callback' }
        fs.writeFileSync(file, JSON.stringify({ client, tokens: { access_token: 'tok', token_type: 'Bearer' } }))
        const server: ServerConfig = { kind: 'http', url: peer.url, headers: {}, oauth: { scopes: [] } }
        const { downstream } = await open(new Map([[KEY, server]]), flag)
        const state = stateOf(downstream)
        if (kind === 'modern' && flag === 'legacy') return assert.equal(state.status, 'failed')
        assert.equal(state.status, 'connected', JSON.stringify(state))
        assert.equal(
          state.status === 'connected' && state.protocol,
          flag === 'legacy' ? undefined : kind === 'modern' ? 'modern' : 'legacy',
        )
        await serves(downstream)
        // The probe is an HTTP request like any other: it carries the token.
        for (const request of peer.requests as { headers: Record<string, string> }[])
          assert.equal(request.headers.authorization, 'Bearer tok')
      })
    }
  }

  const SCOPE = { profile: 'p', region: 'us-east-1', service: 'aws-mcp' }
  const EXPORTED = { AccessKeyId: 'AKIDGOLDEN', SecretAccessKey: 'golden-secret', SessionToken: 'golden-token' }
  for (const flag of ['legacy', 'auto'] as const) {
    for (const kind of ['legacy', 'modern']) {
      test(`http-sigv4 ${kind} on ${flag}`, async () => {
        const peer = await peerOf(kind)
        // A fake AWS CLI first on PATH: the entry starts it through the real exportCredentials.
        const bin = fs.mkdtempSync(path.join(HOME, 'bin-'))
        const script = path.join(bin, 'aws.mjs')
        fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(EXPORTED))})\n`)
        if (process.platform === 'win32')
          fs.writeFileSync(path.join(bin, 'aws.cmd'), `@"${process.execPath}" "${script}" %*\r\n`)
        else
          fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/sh\n"${process.execPath}" "${script}" "$@"\n`, {
            mode: 0o755,
          })
        const realPath = process.env.PATH
        process.env.PATH = `${bin}${path.delimiter}${realPath}`
        try {
          const server: ServerConfig = { kind: 'http', url: peer.url, headers: {}, sigv4: SCOPE }
          const { downstream } = await open(new Map([[KEY, server]]), flag)
          const state = stateOf(downstream)
          if (kind === 'modern' && flag === 'legacy') return assert.equal(state.status, 'failed')
          assert.equal(state.status, 'connected', JSON.stringify(state))
          await serves(downstream)
        } finally {
          process.env.PATH = realPath
        }
        // The signature of each request that the peer recorded is the one that is computed from that request.
        const requests = peer.requests as { method: string; headers: Record<string, string>; body: string }[]
        assert.ok(requests.length >= 3)
        for (const request of requests) {
          const date = request.headers['x-amz-date'] ?? ''
          const when = new Date(
            Date.UTC(
              +date.slice(0, 4),
              +date.slice(4, 6) - 1,
              +date.slice(6, 8),
              +date.slice(9, 11),
              +date.slice(11, 13),
              +date.slice(13, 15),
            ),
          )
          const again = signRequest(
            {
              method: request.method,
              url: peer.url,
              headers: new Headers(
                request.headers['content-type'] ? { 'content-type': request.headers['content-type'] } : {},
              ),
              body: request.body,
            },
            {
              accessKeyId: EXPORTED.AccessKeyId,
              secretAccessKey: EXPORTED.SecretAccessKey,
              sessionToken: EXPORTED.SessionToken,
            },
            SCOPE,
            when,
          )
          assert.equal(request.headers.authorization, again.authorization)
          // The Mcp- headers of the new protocol are not signed.
          assert.ok(!/SignedHeaders=[^,]*mcp-/u.test(request.headers.authorization ?? ''))
        }
      })
    }
  }
})

describe('servers that answer the probe with -32601, on auto', () => {
  for (const [name, file] of [
    ['the bench fake server', path.join(import.meta.dirname, '..', 'bench', 'fake-server.mjs')],
    ['the demo server', path.join(import.meta.dirname, '..', 'demo', 'server.mjs')],
  ] as const) {
    test(`${name} connects on the old protocol with one child and lists its tools`, async () => {
      const server: ServerConfig = { kind: 'stdio', command: process.execPath, args: [file], env: {} }
      const { downstream } = await open(new Map([[KEY, server]]), 'auto')
      const state = stateOf(downstream)
      assert.equal(state.status, 'connected', JSON.stringify(state))
      assert.equal(state.status === 'connected' && state.protocol, 'legacy')
      assert.ok(state.status === 'connected' && state.tools.length > 0)
      assert.equal(starts.length, 1)
      goldenInitialize(0)
    })
  }

  test('a server of the first SDK (McpServer over Streamable HTTP) connects on the old protocol and serves a call', async () => {
    const hit: string[] = []
    const http = await import('node:http')
    const web = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') as { method?: string } | null
      if (message?.method) hit.push(message.method)
      const mcp = new McpServer({ name: 'v1-peer', version: '1' })
      mcp.registerTool('ping', { description: 'Ping.' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => void transport.close())
      await mcp.connect(transport)
      await transport.handleRequest(req, res, message)
    })
    await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve))
    closers.push(() => void web.close())
    const { port } = web.address() as { port: number }
    const server: ServerConfig = { kind: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: {} }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto')
    const state = stateOf(downstream)
    assert.equal(state.status, 'connected', JSON.stringify(state))
    assert.equal(state.status === 'connected' && state.protocol, 'legacy')
    assert.equal(hit[0], 'server/discover')
    assert.ok(hit.includes('initialize'))
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    const result = await link.client.callTool({ name: 'ping', arguments: {} })
    assert.deepEqual(result.content, [{ type: 'text', text: 'pong' }])
  })
})

describe('a modern link', () => {
  const modernHttp = async (extra: ConnectOptions = {}) => {
    const peer = await startHttp('modern')
    closers.push(() => void peer.close())
    const server: ServerConfig = { kind: 'http', url: peer.url, headers: {} }
    const opened = await open(new Map([[KEY, server]]), 'auto', extra)
    assert.equal(
      stateOf(opened.downstream).status === 'connected' &&
        (stateOf(opened.downstream) as { protocol?: string }).protocol,
      'modern',
    )
    return { peer, ...opened }
  }
  type Recorded = { headers: Record<string, string>; json?: { method?: string } }

  test('it sends no session id, the Mcp- headers, no discover result text to the model, and declares no capability', async () => {
    const { peer, downstream } = await modernHttp()
    await serves(downstream)
    const requests = peer.requests as Recorded[]
    assert.ok(requests.length >= 3)
    for (const request of requests) {
      assert.equal(request.headers['mcp-session-id'], undefined)
      assert.ok(request.headers['mcp-protocol-version'], 'a modern request names its version')
    }
    const call = requests.find(r => r.json?.method === 'tools/call')!
    assert.equal(call.headers['mcp-method'], 'tools/call')
    assert.equal(call.headers['mcp-name'], 'echo')
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    const echoed = (await link.client.callTool({ name: 'echo', arguments: {} })).content as { text: string }[]
    const capabilities = (JSON.parse(echoed[0]!.text) as { clientCapabilities: Record<string, unknown> | null })
      .clientCapabilities
    for (const name of ['roots', 'sampling', 'elicitation']) assert.ok(!(name in (capabilities ?? {})), name)
    // Nothing of the discover result (its instructions, its server info) is in the tools.
    assert.ok(!JSON.stringify(link.tools).includes('modern-fake'))
    assert.ok(!JSON.stringify(link.tools).includes('A fake server of the 2026-07-28'))
  })

  test('a change of the tool list comes on one subscriptions/listen stream and the host lists again', async () => {
    const { peer, downstream } = await modernHttp({ listFloorMs: 50 })
    await peer.waitFor((r: Recorded) => r.json?.method === 'subscriptions/listen', 5_000)
    await peer.control('add-tool', 'extra')
    const end = Date.now() + 8_000
    for (;;) {
      const state = stateOf(downstream)
      if (state.status === 'connected' && state.tools.some(t => t.name === 'extra')) break
      assert.ok(Date.now() < end, 'the new tool was not listed')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const streams = (peer.requests as Recorded[]).filter(r => r.json?.method === 'subscriptions/listen')
    assert.equal(streams.length, 1, 'one stream')
  })

  test('a list that passed its ttlMs (at least 5 s) starts one list at the next call, and not before', async () => {
    let clock = 1_000_000
    const { peer, downstream } = await modernHttp({ now: () => clock })
    const lists = () => (peer.requests as Recorded[]).filter(r => r.json?.method === 'tools/list').length
    const before = lists()
    clock += 4_000
    await downstream.client(KEY)
    assert.equal(lists(), before, 'a ttlMs of 1 s counts as 5 s: no list at 4 s')
    clock += 2_000
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    const end = Date.now() + 8_000
    while (lists() < before + 1) {
      assert.ok(Date.now() < end, 'no list after the ttl')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(lists(), before + 1, 'one list after the ttl')
  })
})

describe('a call that ends early on a modern link tells the server', () => {
  const abortedCall = async (downstream: Downstream, ms: number): Promise<unknown> => {
    const link = await downstream.client(KEY)
    assert.ok(link.ok, link.ok ? '' : link.reason)
    const controller = new AbortController()
    const call = link.client.callTool({ name: 'slow', arguments: { ms } }, { signal: controller.signal })
    return { controller, call, link }
  }

  test('HTTP: the request is closed before its answer (the stream close is the cancel)', async () => {
    const peer = await startHttp('modern')
    closers.push(() => void peer.close())
    const { downstream } = await open(new Map([[KEY, { kind: 'http', url: peer.url, headers: {} }]]), 'auto')
    assert.equal(
      stateOf(downstream).status === 'connected' && (stateOf(downstream) as { protocol?: string }).protocol,
      'modern',
    )
    const { controller, call } = (await abortedCall(downstream, 30_000)) as {
      controller: AbortController
      call: Promise<unknown>
    }
    await peer.waitFor((r: { json?: { method?: string } }) => r.json?.method === 'tools/call', 5_000)
    controller.abort()
    await assert.rejects(call)
    const closed = (await peer.waitClosedEarly((r: { method: string }) => r.method === 'tools/call', 5_000)) as {
      method: string
    }
    assert.equal(closed.method, 'tools/call')
    // The link is still good for the next call.
    await serves(downstream)
  })

  test('stdio: the child gets notifications/cancelled with the id of the call, and the link serves the next call', async () => {
    const server: ServerConfig = { kind: 'stdio', command: process.execPath, args: [SERVER, 'modern'], env: {} }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto')
    assert.equal(
      stateOf(downstream).status === 'connected' && (stateOf(downstream) as { protocol?: string }).protocol,
      'modern',
    )
    const { controller, call } = (await abortedCall(downstream, 30_000)) as {
      controller: AbortController
      call: Promise<unknown>
    }
    const callId = (): number | undefined =>
      (sent.find(s => s.message.method === 'tools/call') as { message: { id?: number } } | undefined)?.message.id
    const end = Date.now() + 5_000
    while (callId() === undefined) {
      assert.ok(Date.now() < end, 'the call did not leave')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    controller.abort()
    await assert.rejects(call)
    const cancel = (): { params?: { requestId?: number } } | undefined =>
      sent.find(s => s.message.method === 'notifications/cancelled')?.message as
        | { params?: { requestId?: number } }
        | undefined
    while (cancel() === undefined) {
      assert.ok(Date.now() < end + 5_000, 'no notifications/cancelled was sent')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(cancel()?.params?.requestId, callId())
    // The server saw it: its echo lists the cancelled id.
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    const echoed = (await link.client.callTool({ name: 'echo', arguments: {} })).content as { text: string }[]
    assert.deepEqual((JSON.parse(echoed[0]!.text) as { cancelled: unknown[] }).cancelled, [callId()])
  })
})

describe('a call that a modern server answers with a request for input', () => {
  test('fails with one fixed reason and the run-log code input-refused', async () => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'input-required-server.mjs')],
      env: {},
    }
    const servers = new Map<ServerKey, ServerConfig>([[KEY, server]])
    const { downstream } = await open(servers, 'auto')
    const state = stateOf(downstream)
    assert.equal(state.status === 'connected' && state.protocol, 'modern')
    const home = fs.mkdtempSync(path.join(HOME, 'run-'))
    const config: Config = {
      servers,
      bridges: new Set(),
      guards: { bridges: new Set(), workspace: false },
      sandbox: { node: process.execPath, timeoutSeconds: 30, callTimeoutSeconds: 30 },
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
      filesDir: path.join(home, 'files'),
      policyNote: '',
      ask: async () => 'accept',
      canAsk: () => true,
      signal: new AbortController().signal,
      log: () => {},
      home,
    }
    const result = await runCode(
      ctx,
      `try { return await call("mcp__m__ask", {}) } catch (e) { return "ERR:" + e.message }`,
    )
    assert.ok(result.text.includes(INPUT_REQUIRED_TEXT), result.text)
    const lines = fs
      .readFileSync(runLogFile(home), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { calls: { error?: string }[] })
    assert.equal(lines[0]?.calls[0]?.error, 'input-refused')
  })
})

describe('doctor and tools name the protocol of a link that probed', () => {
  const wordsOf = async (kind: string, flag: Protocol): Promise<string> => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [SERVER, ...stdioArgs(kind)],
      env: {},
    }
    const { downstream } = await open(new Map([[KEY, server]]), flag)
    const state = stateOf(downstream)
    assert.equal(state.status, 'connected')
    return state.status === 'connected' ? protocolWords(state) : ''
  }
  test('2026-07-28, the old protocol, the cause of a fallback, and nothing at all on legacy', async () => {
    assert.equal(await wordsOf('modern', 'auto'), ', 2026-07-28')
    assert.equal(await wordsOf('e32601', 'auto'), ', the old protocol')
    assert.equal(await wordsOf('exits', 'auto'), ', the old protocol (the probe ended: the server closed or exited)')
    assert.equal(await wordsOf('e32601', 'legacy'), '', 'a legacy setup prints what 1.0.5 prints')
  })
})

describe('an HTTP call on a 2026-07-28 link sends the Mcp-Param headers of its x-mcp-header parameters (issue #264)', () => {
  type Seen = { headers: Record<string, string>; json?: { method?: string; params?: { name?: string } } }
  const str = (header: string) => ({ type: 'string', 'x-mcp-header': header })
  const TOOLS = [
    {
      name: 't',
      description: 'Declared parameters of each type.',
      inputSchema: {
        type: 'object',
        properties: {
          owner: str('Owner'),
          repo: { type: 'string' },
          count: { type: 'integer', 'x-mcp-header': 'Count' },
          flag: { type: 'boolean', 'x-mcp-header': 'Flag' },
          note: str('Note'),
          filter: { type: 'object', properties: { owner: str('FilterOwner') } },
        },
      },
    },
    {
      name: 'plain',
      description: 'No declaration.',
      inputSchema: { type: 'object', properties: { a: { type: 'string' } } },
    },
    {
      name: 'badtype',
      description: 'A declaration on a number, which the spec refuses.',
      inputSchema: { type: 'object', properties: { n: { type: 'number', 'x-mcp-header': 'N' } } },
    },
    {
      name: 'badany',
      description: 'A declaration under anyOf, which the spec refuses.',
      inputSchema: { type: 'object', properties: { v: { anyOf: [str('V'), { type: 'null' }] } } },
    },
    {
      name: 'typed',
      description: 'A declared parameter and an output schema.',
      inputSchema: { type: 'object', properties: { owner: str('Owner') } },
      outputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    },
    {
      name: 'arr',
      description: 'An output schema of an array or null (GitHub list_branches).',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: ['array', 'null'], items: { type: 'object', properties: { name: { type: 'string' } } } },
    },
    {
      name: 'any',
      description: 'An output schema with anyOf an array or null.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { anyOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }] },
    },
  ]

  const runParams = async (flag: Protocol, code: string, structured: Record<string, unknown> = {}) => {
    const peer = await startHttp('params')
    closers.push(() => void peer.close())
    await peer.control('set-tools', undefined, {
      // The v2 client refuses a 2025 tools/list whose outputSchema type is not object, so the array tools are listed on auto only.
      tools: flag === 'legacy' ? TOOLS.filter(t => !['arr', 'any'].includes(t.name)) : TOOLS,
      structured,
    })
    const servers = new Map<ServerKey, ServerConfig>([[KEY, { kind: 'http', url: peer.url, headers: {} }]])
    const { downstream } = await open(servers, flag)
    const state = stateOf(downstream)
    assert.equal(state.status, 'connected', state.status === 'failed' ? state.reason : '')
    const home = fs.mkdtempSync(path.join(HOME, 'run-'))
    const config: Config = {
      servers,
      bridges: new Set(),
      guards: { bridges: new Set(), workspace: false },
      sandbox: { node: process.execPath, timeoutSeconds: 30, callTimeoutSeconds: 30 },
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
      filesDir: path.join(home, 'files'),
      policyNote: '',
      ask: async () => 'accept',
      canAsk: () => true,
      signal: new AbortController().signal,
      log: () => {},
      home,
    }
    const result = await runCode(ctx, code)
    const requests = peer.requests as Seen[]
    const calls = requests.filter(r => r.json?.method === 'tools/call')
    const paramsOf = (r: Seen) =>
      Object.fromEntries(Object.entries(r.headers).filter(([name]) => name.startsWith('mcp-param-')))
    return { result, requests, calls, paramsOf }
  }
  const CALL = (tool: string, args: string) =>
    `try { const r = await call("mcp__m__${tool}", ${args}); return "OK:" + JSON.stringify(r) } catch (e) { return "ERR:" + e.message }`

  test('a string parameter reaches the server as Mcp-Param-Owner and the call works', async () => {
    const { result, calls, paramsOf } = await runParams('auto', CALL('t', '{ owner: "octo", repo: "r" }'))
    assert.ok(result.text.includes('OK:'), result.text)
    assert.equal(calls.length, 1)
    assert.deepEqual(paramsOf(calls[0]!), { 'mcp-param-owner': 'octo' })
  })

  test('a string, an integer and a boolean (true and false) each have their own header', async () => {
    const one = await runParams('auto', CALL('t', '{ owner: "octo", count: 7, flag: true }'))
    assert.ok(one.result.text.includes('OK:'), one.result.text)
    assert.deepEqual(one.paramsOf(one.calls[0]!), {
      'mcp-param-owner': 'octo',
      'mcp-param-count': '7',
      'mcp-param-flag': 'true',
    })
    const two = await runParams('auto', CALL('t', '{ flag: false, count: 0 }'))
    assert.ok(two.result.text.includes('OK:'), two.result.text)
    assert.deepEqual(two.paramsOf(two.calls[0]!), { 'mcp-param-count': '0', 'mcp-param-flag': 'false' })
  })

  test('a value that is not plain ASCII, has a space at an end, or is empty goes as =?base64?...?=', async () => {
    const { result, calls, paramsOf } = await runParams(
      'auto',
      `const out = []
       for (const [k, v] of [["owner", "caf\\u00e9"], ["note", " pad"], ["owner", ""]]) out.push(await call("mcp__m__t", { [k]: v }))
       return "OK:" + out.length`,
    )
    assert.ok(result.text.includes('OK:3'), result.text)
    assert.deepEqual(calls.map(paramsOf), [
      { 'mcp-param-owner': '=?base64?Y2Fmw6k=?=' },
      { 'mcp-param-note': '=?base64?IHBhZA==?=' },
      { 'mcp-param-owner': '=?base64??=' },
    ])
  })

  test('a declared parameter that is absent or null has no header, the others are sent', async () => {
    const { result, calls, paramsOf } = await runParams('auto', CALL('t', '{ owner: null, count: 3 }'))
    assert.ok(result.text.includes('OK:'), result.text)
    assert.deepEqual(paramsOf(calls[0]!), { 'mcp-param-count': '3' })
  })

  test('a nested declaration is sent from its place in the arguments', async () => {
    const { result, calls, paramsOf } = await runParams('auto', CALL('t', '{ filter: { owner: "deep" } }'))
    assert.ok(result.text.includes('OK:'), result.text)
    assert.deepEqual(paramsOf(calls[0]!), { 'mcp-param-filterowner': 'deep' })
  })

  test('a tool with no x-mcp-header gets no mcp-param header', async () => {
    const { result, calls, paramsOf } = await runParams('auto', CALL('plain', '{ a: "x" }'))
    assert.ok(result.text.includes('OK:'), result.text)
    assert.deepEqual(paramsOf(calls[0]!), {})
  })

  test('a schema that the spec refuses (a number, or a declaration under anyOf) sends no header and ends with the server error, once', async () => {
    for (const [tool, args] of [
      ['badtype', '{ n: 1.5 }'],
      ['badany', '{ v: "x" }'],
    ] as const) {
      const { result, calls, paramsOf } = await runParams('auto', CALL(tool, args))
      assert.ok(result.text.includes('ERR:') && result.text.includes('-32020'), `${tool}: ${result.text}`)
      assert.equal(calls.length, 1, `${tool}: one tools/call, no retry`)
      assert.deepEqual(paramsOf(calls[0]!), {})
    }
  })

  test('on legacy no request carries an mcp-param header, and the call works on a 2025 session', async () => {
    const { result, requests } = await runParams('legacy', CALL('t', '{ owner: "octo", count: 7 }'))
    assert.ok(result.text.includes('OK:'), result.text)
    assert.ok(requests.some(r => r.headers['mcp-session-id'] !== undefined))
    for (const r of requests)
      assert.deepEqual(
        Object.keys(r.headers).filter(n => n.startsWith('mcp-param-')),
        [],
      )
  })

  test('a direct stdio link on auto with a declared parameter sends the same tools/call message and the call works', async () => {
    const server: ServerConfig = {
      kind: 'stdio',
      command: process.execPath,
      args: [SERVER, 'modern'],
      env: { MODERN_SERVER_PARAMS: '1' },
    }
    const { downstream } = await open(new Map([[KEY, server]]), 'auto')
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    assert.equal(
      stateOf(downstream).status === 'connected' && (stateOf(downstream) as { protocol?: string }).protocol,
      'modern',
    )
    const result = await callClientTool(
      link.client,
      { name: 't', arguments: { owner: 'octo' } },
      undefined,
      link.tools.find(t => t.name === 't'),
    )
    assert.notEqual(result.isError, true)
    const call = sent.find(s => s.message.method === 'tools/call')!.message as {
      params: { name: string; arguments: unknown }
    }
    assert.deepEqual(
      { name: call.params.name, arguments: call.params.arguments },
      { name: 't', arguments: { owner: 'octo' } },
    )
    assert.deepEqual(Object.keys(call).sort(), ['id', 'jsonrpc', 'method', 'params'])
  })

  test('a tool whose output schema allows an array or null returns its array result on auto', async () => {
    for (const tool of ['arr', 'any']) {
      const array = await runParams('auto', CALL(tool, '{}'), { [tool]: [{ name: 'main' }] })
      assert.ok(
        array.result.text.includes('OK:') && array.result.text.includes('main'),
        `${tool}: ${array.result.text}`,
      )
    }
  })

  test('the output check still refuses a result that breaks the schema, and returns one that fits', async () => {
    const bad = await runParams('auto', CALL('typed', '{ owner: "octo" }'), { typed: { id: 'not a number' } })
    assert.ok(
      bad.result.text.includes(
        "ERR:MCP error -32602: Structured content does not match the tool's output schema: data/id must be number",
      ),
      bad.result.text,
    )
    assert.deepEqual(bad.paramsOf(bad.calls[0]!), { 'mcp-param-owner': 'octo' })
    const good = await runParams('auto', CALL('typed', '{ owner: "octo" }'), { typed: { id: 5 } })
    assert.ok(good.result.text.includes('OK:') && good.result.text.includes('5'), good.result.text)
  })
})
