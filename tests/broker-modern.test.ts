// The broker on the 2026-07-28 era (issue #154, PR 12): the opening of a shared child for each kind of the C0 peer, the one
// child for each share key, and the era that the answer to an attach carries. The broker is in this process, the links are
// raw (no SDK): a link is a socket that proved the key and sends the JSON lines of the C0 client. The kinds are the ones of
// tests/modern-server.mjs, which records what the child receives (MODERN_SERVER_LOG).

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDefaultEnvironment } from './sdk.mjs'
import { brokerFolder } from '../src/core/paths.ts'
import { startBroker, type Broker } from '../src/host/broker.ts'
import { BrokerError } from '../src/host/brokerlink.ts'
import { type Entry, type Era } from '../src/core/broker.ts'
import { until } from './broker-rig.ts'
import { rawLink, type Raw } from './broker-raw.ts'

const PEER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'modern-server.mjs')
const GOLDEN = (id: number): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"toolscript-mcp-broker","version":"1"}}}`

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-broker-modern-')))
const brokers: Broker[] = []
const links: Raw[] = []
after(async () => {
  for (const l of links) l.close()
  for (const b of brokers) await b.stop()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

type Rig = {
  readonly home: string
  readonly file: string
  readonly log: string
  readonly entry: (args: string[], protocol?: 'auto') => Entry
}
/** A broker on a new home, and the entry of a kind of the peer. Every entry of one rig records into one file. */
const rig = async (discoverMs = 2000): Promise<Rig> => {
  const home = fs.mkdtempSync(path.join(root, 'h-'))
  const file = path.join(home, 'broker.js')
  fs.writeFileSync(file, 'build one')
  const broker = await startBroker({ home, idleMs: 600_000, file, discoverMs })
  assert.ok(broker, 'the broker listens')
  brokers.push(broker)
  const log = path.join(home, 'peer.log')
  return {
    home,
    file,
    log,
    entry: (args, protocol) => ({
      command: process.execPath,
      args: [PEER, ...args],
      env: { ...getDefaultEnvironment(), MODERN_SERVER_LOG: log },
      folder: root,
      ...(protocol === 'auto' && { protocol }),
    }),
  }
}
const attach = async (r: Rig, entry: Entry): Promise<Raw> => {
  const link = await rawLink(r.home, r.file, entry)
  links.push(link)
  return link
}
const brokerLog = (r: Rig): string => {
  try {
    return fs.readFileSync(`${brokerFolder(r.home)}/broker.log`, 'utf8')
  } catch {
    return ''
  }
}
const starts = (r: Rig): number => (brokerLog(r).match(/child \w+ start$/gm) ?? []).length
/** The lines that the children of the rig received, in order. */
const received = (r: Rig): string[] => {
  try {
    return fs
      .readFileSync(r.log, 'utf8')
      .split('\n')
      .filter(l => l !== '')
  } catch {
    return []
  }
}
const methodsOf = (lines: string[]): string[] => lines.map(l => (JSON.parse(l) as { method?: string }).method ?? '')
const toolNames = async (link: Raw): Promise<string[]> => {
  const answer = (await link.client.request('tools/list', {})) as { result: { tools: { name: string }[] } }
  return answer.result.tools.map(t => t.name)
}
const legacyTools = async (link: Raw): Promise<string[]> => {
  const open = (await link.client.legacyOpen()) as { error?: unknown }
  assert.equal(open.error, undefined, 'the initialize of a legacy session is answered')
  const answer = (await link.client.legacyRequest('tools/list')) as { result: { tools: { name: string }[] } }
  return answer.result.tools.map(t => t.name)
}
const pidOf = async (link: Raw, modern: boolean): Promise<number> => {
  const params = { name: 'echo', arguments: {} }
  const answer = (await (modern
    ? link.client.request('tools/call', params)
    : link.client.legacyRequest('tools/call', params))) as {
    result: { content: { text: string }[] }
  }
  return (JSON.parse(answer.result.content[0]!.text) as { pid: number }).pid
}
const eraOf = (link: Raw): Era | undefined => link.era

type Kind = {
  readonly kind: string
  readonly args: string[]
  readonly era: Era
  /** The children that an `auto` link starts: 2 when the first one ended on the probe. */
  readonly starts: number
  readonly legacy: 'session' | 'refused'
  /** The router id of the initialize that the child saw: 1 on a new child, 2 after a discover on the same one. */
  readonly initializeId: number
  readonly names: [string, string]
  readonly discoverMs?: number
  readonly posixOnly?: true
}
const KINDS: Kind[] = [
  {
    kind: 'modern',
    args: ['modern'],
    era: 'modern',
    starts: 1,
    legacy: 'refused',
    initializeId: 1,
    names: ['conformance shared | modern | legacy', 'conformance shared | modern | auto'],
  },
  {
    kind: 'dual',
    args: ['dual'],
    era: 'modern',
    starts: 1,
    legacy: 'session',
    initializeId: 1,
    names: ['conformance shared | dual | legacy', 'conformance shared | dual | auto'],
  },
  {
    kind: 'e32601',
    args: ['e32601'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | e32601 | legacy', 'conformance shared | e32601 | auto'],
  },
  {
    kind: 'eother-32600',
    args: ['eother'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | eother-32600 | legacy', 'conformance shared | eother-32600 | auto'],
  },
  {
    kind: 'eother-32602',
    args: ['eother', '32602'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | eother-32602 | legacy', 'conformance shared | eother-32602 | auto'],
  },
  {
    kind: 'eother-32000',
    args: ['eother', '32000'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | eother-32000 | legacy', 'conformance shared | eother-32000 | auto'],
  },
  {
    kind: 'exits',
    args: ['exits'],
    era: 'legacy',
    starts: 2,
    legacy: 'session',
    initializeId: 1,
    names: ['conformance shared | exits | legacy', 'conformance shared | exits | auto'],
  },
  {
    kind: 'closes',
    args: ['closes'],
    era: 'legacy',
    starts: 2,
    legacy: 'session',
    initializeId: 1,
    names: ['conformance shared | closes | legacy', 'conformance shared | closes | auto'],
    posixOnly: true,
  },
  {
    kind: 'silent',
    args: ['silent'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | silent | legacy', 'conformance shared | silent | auto'],
    discoverMs: 400,
  },
  {
    kind: 'garbage',
    args: ['garbage'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | garbage | legacy', 'conformance shared | garbage | auto'],
  },
  {
    kind: 'e32022-legacy',
    args: ['e32022'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | e32022-legacy | legacy', 'conformance shared | e32022-legacy | auto'],
  },
  {
    kind: 'e32022-modern',
    args: ['e32022', 'modern'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | e32022-modern | legacy', 'conformance shared | e32022-modern | auto'],
  },
  {
    kind: 'slow',
    args: ['slow', '300'],
    era: 'legacy',
    starts: 1,
    legacy: 'session',
    initializeId: 2,
    names: ['conformance shared | slow | legacy', 'conformance shared | slow | auto'],
  },
]

describe('a shared child of an auto entry: its era, and the opening that the child sees', () => {
  for (const k of KINDS) {
    test(
      k.names[1],
      {
        skip: k.posixOnly === true && process.platform === 'win32' && 'a Windows process cannot close its stdout pipe',
      },
      async () => {
        const r = await rig(k.discoverMs)
        const link = await attach(r, r.entry(k.args, 'auto'))
        assert.equal(eraOf(link), k.era, 'the answer to the attach carries the era')
        assert.equal(starts(r), k.starts, 'the children that were started')
        const seen = received(r)
        if (k.era === 'modern') {
          // Ready on the discover: no initialize and no notifications/initialized.
          assert.equal(seen.length, 1, `the child saw ${seen.join(' | ')}`)
          const discover = JSON.parse(seen[0]!)
          assert.equal(discover.method, 'server/discover')
          assert.equal(discover.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
          assert.deepEqual(discover.params._meta['io.modelcontextprotocol/clientCapabilities'], {})
          assert.deepEqual(await toolNames(link), ['echo', 'slow'])
          assert.ok(!methodsOf(received(r)).some(m => m === 'initialize' || m === 'notifications/initialized'))
          assert.match(brokerLog(r), /era modern$/m)
        } else {
          // The first initialize that a child saw is the one of a shared link, byte for byte (its router id aside).
          const first = seen.find(l => JSON.parse(l).method === 'initialize')
          assert.equal(first, GOLDEN(k.initializeId))
          await until('the initialized notice', () => methodsOf(received(r)).includes('notifications/initialized'))
          assert.deepEqual(await legacyTools(link), ['echo', 'slow'])
          assert.match(brokerLog(r), /era legacy$/m)
          // A key that ended on the probe is legacy for the life of the broker: the next link opens with no discover.
          if (k.starts === 2) {
            const second = await attach(r, r.entry(k.args, 'auto'))
            assert.equal(starts(r), 2, 'the second link joins the second child')
            assert.equal(eraOf(second), 'legacy')
          }
        }
      },
    )
  }

  test('a child that answers after the limit of the probe gets the initialize, and its late answer reaches no link', async () => {
    const r = await rig(300)
    const link = await attach(r, r.entry(['slow', '1200'], 'auto'))
    assert.equal(eraOf(link), 'legacy')
    assert.equal(starts(r), 1)
    assert.deepEqual(await legacyTools(link), ['echo', 'slow'])
    // The late -32601 of the discover arrives while the link works: nothing of it is seen.
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.deepEqual(await legacyTools(link), ['echo', 'slow'])
    assert.deepEqual(
      link.client.messages.filter(m => (m as { error?: unknown }).error !== undefined),
      [],
    )
  })
})

describe('a shared child of a legacy entry: the broker sends what 1.0.5 sends', () => {
  for (const k of KINDS) {
    test(
      k.names[0],
      {
        skip: k.posixOnly === true && process.platform === 'win32' && 'a Windows process cannot close its stdout pipe',
      },
      async () => {
        const r = await rig(k.discoverMs)
        if (k.legacy === 'refused') {
          await assert.rejects(
            () => attach(r, r.entry(k.args)),
            (err: Error) => err instanceof BrokerError && /answered the initialize with an error/.test(err.message),
          )
          assert.equal(received(r)[0], GOLDEN(1))
          return
        }
        const link = await attach(r, r.entry(k.args))
        assert.equal(eraOf(link), undefined, 'a legacy entry gets no era in the answer')
        assert.equal(starts(r), 1, 'no second child')
        assert.equal(received(r)[0], GOLDEN(1), 'the first message of the child is the initialize of a shared link')
        assert.ok(!methodsOf(received(r)).includes('server/discover'), 'a legacy entry never probes')
        assert.deepEqual(await legacyTools(link), ['echo', 'slow'])
      },
    )
  }
})

describe('one child for each share key, and the protocol value is part of the key', () => {
  for (const kind of ['modern', 'dual'] as const)
    for (const order of ['legacy first', 'auto first'] as const) {
      test(`${kind} child, ${order}: a legacy link and an auto link get 2 children`, async () => {
        const r = await rig()
        const legacyEntry = r.entry([kind])
        const autoEntry = r.entry([kind], 'auto')
        const open = async (which: 'legacy' | 'auto'): Promise<Raw | undefined> => {
          if (which === 'auto') return attach(r, autoEntry)
          // A modern-only child fails the legacy link with the legacy reason: its initialize gets an error.
          if (kind === 'modern') {
            await assert.rejects(
              () => attach(r, legacyEntry),
              (err: Error) => err instanceof BrokerError && /answered the initialize with an error/.test(err.message),
            )
            return undefined
          }
          return attach(r, legacyEntry)
        }
        const [first, second] = order === 'legacy first' ? (['legacy', 'auto'] as const) : (['auto', 'legacy'] as const)
        const a = await open(first)
        const b = await open(second)
        const autoLink = (first === 'auto' ? a : b)!
        const legacyLink = first === 'legacy' ? a : b
        assert.equal(eraOf(autoLink), 'modern')
        assert.equal(starts(r), 2, 'two children, one for each protocol value')
        assert.deepEqual(await toolNames(autoLink), ['echo', 'slow'])
        const autoPid = await pidOf(autoLink, true)
        if (legacyLink !== undefined) {
          assert.deepEqual(await legacyTools(legacyLink), ['echo', 'slow'])
          assert.notEqual(await pidOf(legacyLink, false), autoPid, 'no child is shared across the values')
        }
        // The failed legacy link took nothing from the auto one.
        assert.equal(await pidOf(autoLink, true), autoPid)
        assert.deepEqual(await toolNames(autoLink), ['echo', 'slow'])
      })
    }

  for (const kind of ['modern', 'dual'] as const)
    test(`${kind} child: two auto links give 1 child`, async () => {
      const r = await rig()
      const [a, b] = [await attach(r, r.entry([kind], 'auto')), await attach(r, r.entry([kind], 'auto'))]
      assert.equal(starts(r), 1)
      assert.equal(await pidOf(a, true), await pidOf(b, true))
      assert.equal(eraOf(b), 'modern')
    })

  test('dual child: two legacy links give 1 child', async () => {
    const r = await rig()
    const [a, b] = [await attach(r, r.entry(['dual'])), await attach(r, r.entry(['dual']))]
    assert.equal(starts(r), 1)
    await legacyTools(a)
    await legacyTools(b)
    assert.equal(await pidOf(a, false), await pidOf(b, false))
  })

  test('TOOLSCRIPT_LEGACY_SERVERS under an auto host is a legacy entry, so it keeps its own child', async () => {
    // The host sends no protocol for that server (entryOf), which is the same entry as a legacy host sends.
    const r = await rig()
    const legacy = await attach(r, r.entry(['dual']))
    const auto = await attach(r, r.entry(['dual'], 'auto'))
    assert.equal(starts(r), 2)
    assert.equal(eraOf(legacy), undefined)
    assert.equal(eraOf(auto), 'modern')
  })
})

describe('a modern shared child', () => {
  test('an initialize on a link of a modern child gets -32601 (why an SDK v1 host cannot use one: PR 10 makes the client)', async () => {
    const r = await rig()
    const link = await attach(r, r.entry(['modern'], 'auto'))
    const answer = (await link.client.legacyOpen()) as { error?: { code: number } }
    assert.equal(answer.error?.code, -32601)
    assert.ok(!methodsOf(received(r)).includes('initialize'), 'it reached no child')
  })

  test('each link gets its own answers and its own stream, and a tool added at the child reaches the links that listen', async () => {
    const r = await rig()
    const six = await Promise.all([0, 1, 2, 3, 4, 5].map(() => attach(r, r.entry(['modern'], 'auto'))))
    assert.equal(starts(r), 1)
    const pids = await Promise.all(six.map(l => pidOf(l, true)))
    assert.equal(new Set(pids).size, 1)
    // The same id on every link, at once: each answer reaches its caller.
    const answers = await Promise.all(
      six.map(
        (l, i) =>
          l.client.request('tools/call', { name: 'echo', arguments: { i } }) as Promise<{
            result: { content: { text: string }[] }
          }>,
      ),
    )
    answers.forEach((a, i) => assert.equal(JSON.parse(a.result.content[0]!.text).args.i, i))
    // Four listen, two do not.
    const listening = await Promise.all(six.slice(0, 4).map(l => l.client.listen()))
    await six[5]!.client.request('tools/call', { name: 'grow', arguments: {} })
    for (const [i, l] of six.slice(0, 4).entries()) {
      await l.client.waitUntil(() => listening[i]!.notifications().length > 0, 5000, 'the list change on a stream')
      assert.deepEqual(await toolNames(l), ['echo', 'slow', 'extra'])
    }
    for (const l of six.slice(4)) {
      assert.deepEqual(
        l.client.notifications(m => (m as { method?: string }).method === 'notifications/tools/list_changed'),
        [],
        'a link that did not listen sees no notice',
      )
    }
  })

  test('a link that leaves cancels its open request at the child, and the others see nothing', async () => {
    const r = await rig()
    const [a, b] = [await attach(r, r.entry(['modern'], 'auto')), await attach(r, r.entry(['modern'], 'auto'))]
    const slowA = a.client.start('tools/call', { name: 'slow', arguments: { ms: 30_000 } })
    slowA.answer.catch(() => {})
    const slowB = b.client.start('tools/call', { name: 'slow', arguments: { ms: 600 } })
    await until(
      'both requests reached the child',
      () => methodsOf(received(r)).filter(m => m === 'tools/call').length === 2,
    )
    a.socket.destroy()
    await until('the cancel reached the child', () => methodsOf(received(r)).includes('notifications/cancelled'))
    const done = (await slowB.answer) as { result: { content: { text: string }[] } }
    assert.deepEqual(JSON.parse(done.result.content[0]!.text), { done: true })
    assert.deepEqual(
      b.client.messages.filter(m => (m as { error?: unknown }).error !== undefined),
      [],
    )
  })

  test('the child dies: every open request and stream gets one error, and the next attach starts a new child', async () => {
    const r = await rig()
    const [a, b] = [await attach(r, r.entry(['modern'], 'auto')), await attach(r, r.entry(['modern'], 'auto'))]
    const stream = await b.client.listen()
    const pid = await pidOf(a, true)
    const pending = a.client.start('tools/call', { name: 'slow', arguments: { ms: 30_000 } })
    const failed = pending.answer.then(
      m => m as { error?: { message: string } },
      () => undefined,
    )
    await until(
      'the request reached the child',
      () => methodsOf(received(r)).filter(m => m === 'tools/call').length >= 1,
    )
    process.kill(pid)
    const outcome = await failed
    assert.equal(
      (outcome as { error?: { code: number } } | undefined)?.error?.code,
      -32000,
      'the open request got one error',
    )
    await Promise.all([a, b].map(l => l.client.closed))
    const streamErrors = b.client.messages.filter(
      m => (m as { id?: unknown }).id === stream.id && 'error' in (m as object),
    )
    assert.equal(streamErrors.length, 1, 'the open stream got one error')
    const again = await attach(r, r.entry(['modern'], 'auto'))
    assert.equal(starts(r), 2)
    assert.equal(eraOf(again), 'modern')
    assert.notEqual(await pidOf(again, true), pid)
    assert.equal(methodsOf(received(r)).filter(m => m === 'server/discover').length, 2, 'a new opening exchange')
  })
})
