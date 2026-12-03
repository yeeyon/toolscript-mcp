// End-to-end test of sharing (issue #63): 6 hosts of the built server (dist/host/main.js) start over stdio with one
// config and a temp HOME, and share one child of tests/pid-server.mjs through one broker. Then the same 6 hosts with
// sharing off. Run `npm run build` first.
//
//   node tests/share.e2e.mjs

import { Client, StdioClientTransport } from './sdk.mjs'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = path.join(ROOT, 'dist', 'host', 'main.js')
const SERVER = path.join(ROOT, 'tests', 'pid-server.mjs')
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-share-e2e-')))
const HOME = path.join(dir, 'home')
const TMP = path.join(dir, 'tmp')
fs.mkdirSync(HOME)
fs.mkdirSync(TMP)
const BROKER_DIR = path.join(HOME, '.toolscript-mcp', 'broker')
const IDLE_MS = 1500
const SECRET = `secret-${Date.now()}`
const configFile = path.join(dir, 'config.json')
fs.writeFileSync(
  configFile,
  JSON.stringify({
    sandbox: { timeoutSeconds: 20, callTimeoutSeconds: 15 },
    policy: [
      { match: 'mcp__pid__pid', action: 'allow' },
      { match: 'mcp__pid__sleep', action: 'allow' },
      { match: 'mcp__pid__env', action: 'allow' },
      { match: 'mcp__pid__grow', action: 'allow' },
      { match: 'mcp__pid__exit', action: 'allow' },
      // `cwd` matches no rule, so it asks.
    ],
    // The marker makes the child write `call <tool>` to its stderr, which the hosts get: the proof that a call reached the child.
    mcpServers: {
      pid: { command: process.execPath, args: [SERVER, '--marker=E2E-CALL'], env: { E2E_SECRET: SECRET }, share: true },
    },
  }),
)
const envOf = share => ({
  ...process.env,
  TOOLSCRIPT_SHARE: share ? '1' : '0',
  TOOLSCRIPT_BROKER_IDLE_MS: String(IDLE_MS),
  HOME,
  USERPROFILE: HOME,
  TMPDIR: TMP,
  TEMP: TMP,
  TMP,
})

/**
 * Connects a client to a host of the built server and returns a reader of the stderr of the host, which is piped. A host that
 * dies at the start gives the last 2 KB of it to the error of connect, which has no reason of its own (only "Connection closed").
 */
const connectLogged = async (client, config, env) => {
  let tail = ''
  let all = ''
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, '--config', config],
    env,
    stderr: 'pipe',
  })
  transport.stderr.on('data', d => {
    tail = (tail + d).slice(-2048)
    all += d
  })
  try {
    await client.connect(transport)
  } catch (err) {
    await client.close().catch(() => {})
    throw new Error(`${err.message}\nstderr of the host (last 2 KB):\n${tail}`, { cause: err })
  }
  return () => all
}

/** One host with a client that can be asked, and a count of what it was asked. */
const startHost = async (share, name) => {
  const asked = []
  const errors = []
  const client = new Client({ name, version: '0' }, { capabilities: { elicitation: {} } })
  client.setRequestHandler('elicitation/create', req => {
    asked.push(req.params.message)
    return { action: 'accept' }
  })
  client.onerror = err => errors.push(err.message)
  const stderr = await connectLogged(client, configFile, envOf(share))
  const run = async (code, options) => {
    const r = await client.callTool({ name: 'run_code', arguments: { code } }, options)
    return { text: r.content[0].text, isError: r.isError === true }
  }
  const search = async query => (await client.callTool({ name: 'search_tools', arguments: { query } })).content[0].text
  return { client, asked, errors, run, search, name, stderr }
}
const hosts = []
const track = async (share, n) => {
  const started = await startHosts(share, n)
  hosts.push(...started)
  return started
}
const closeAll = async list => {
  await Promise.all(list.map(h => h.client.close().catch(() => {})))
  hosts.splice(0, hosts.length, ...hosts.filter(h => !list.includes(h)))
}
/** Starts n hosts at once. When one fails, the ones that started are closed (so the broker can idle out) and the first reason is thrown. */
const startAll = async (n, make) => {
  const results = await Promise.allSettled(Array.from({ length: n }, (_, i) => make(i)))
  const failed = results.find(r => r.status === 'rejected')
  if (failed) {
    await closeAll(results.filter(r => r.status === 'fulfilled').map(r => r.value))
    throw failed.reason
  }
  return results.map(r => r.value)
}
const startHosts = (share, n = 6) => startAll(n, i => startHost(share, `host-${i}`))
/** A test that starts hosts must close them: a host left open keeps the broker alive and fails the tests after it. */
const assertNoHosts = () =>
  assert.equal(hosts.length, 0, `hosts of an earlier test are still open: ${hosts.map(h => h.name).join(', ')}`)
after(async () => {
  await closeAll([...hosts])
  const pid = brokerPid()
  if (pid !== undefined && alive(pid)) process.kill(pid)
  await new Promise(r => setTimeout(r, 300))
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (what, check, ms = 10_000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}
const brokerLog = () => {
  try {
    return fs.readFileSync(path.join(BROKER_DIR, 'broker.log'), 'utf8')
  } catch {
    return ''
  }
}
const brokerPids = () => [...brokerLog().matchAll(/start pid (\d+)/g)].map(m => Number(m[1]))
const brokerPid = () => brokerPids().at(-1)
// The broker that started last has written its own `exit` line. A proof by order, not by a pid: a pid that an earlier broker had
// can belong to another process by now (Windows reuses them at once), and `alive` of such a pid never turns false.
const lastBrokerExited = () => {
  const log = brokerLog()
  const start = log.lastIndexOf('start pid ')
  return start >= 0 && /^\S+ exit$/m.test(log.slice(start))
}
const pidOf = async host => {
  const r = await host.run('return "PID=" + String(await call("mcp__pid__pid", {}))')
  return Number(/PID=(\d+)/.exec(r.text)?.[1])
}

describe('sharing on', () => {
  let six
  after(() => closeAll([...hosts]))
  test('6 hosts start at once: one broker, and one server pid in all 6 results', async () => {
    six = await track(true)
    for (const h of six)
      assert.deepEqual(
        (await h.client.listTools()).tools.map(t => t.name),
        ['run_code', 'search_tools'],
      )
    const pids = await Promise.all(six.map(pidOf))
    assert.equal(new Set(pids).size, 1, `pids: ${pids}`)
    assert.ok(pids[0] > 0)
    assert.equal(brokerPids().length, 1, 'one broker')
    assert.ok(!brokerLog().includes(SECRET))
  })

  test('each result reaches only its caller under parallel calls with the same ids', async () => {
    for (let round = 0; round < 3; round++) {
      const results = await Promise.all(
        six.map((h, i) => h.run(`return "SLEPT=" + String(await call("mcp__pid__sleep", { ms: ${50 + i * 20} }))`)),
      )
      results.forEach((r, i) => assert.match(r.text, new RegExp(`SLEPT=slept ${50 + i * 20}\\b`)))
    }
  })

  test('the env of the entry reaches the shared child, and the broker env does not', async () => {
    const r = await six[0].run('return "V=" + String(await call("mcp__pid__env", { name: "E2E_SECRET" }))')
    assert.match(r.text, new RegExp(`V=${SECRET}`))
  })

  test('a recall handle and a saved file of A fail in B', async () => {
    const [a, b] = six
    // A keeps 45 results, more than B has: its last handle means nothing in B.
    const loop = 'let last; for (let i = 0; i < 45; i++) last = await call("mcp__pid__sleep", { ms: 1 }); return last'
    assert.match((await a.run(loop)).text, /slept 1/)
    assert.match((await a.run('return await recall(45)')).text, /slept 1/, 'A recalls its own result')
    const recalled = await b.run('try { return await recall(45) } catch (e) { return "CAUGHT " + e.message }')
    assert.match(recalled.text, /CAUGHT|error|not/i)
    assert.ok(!recalled.text.includes('slept'), `B got a result of A: ${recalled.text}`)
    const saved = await a.run('return "FILE=" + await saveFile("a.txt", "from A")')
    const file = /FILE=(.+)/.exec(saved.text)?.[1]?.trim()
    assert.ok(file, saved.text)
    const read = await b.run(
      `try { return await readFile(${JSON.stringify(file)}) } catch (e) { return "CAUGHT " + e.message }`,
    )
    assert.match(read.text, /CAUGHT|not a file from saveFile/)
    assert.ok(!read.text.includes('from A'))
  })

  test('an ask tool accepted in A still asks in B, and the question reaches the caller only', async () => {
    const [a, b, c] = six
    const code = 'return "CWD=" + String(await call("mcp__pid__cwd", {}))'
    const [before, ...rest] = [a, b, c].map(h => h.asked.length)
    assert.deepEqual([before, ...rest], [0, 0, 0])
    assert.match((await a.run(code)).text, /CWD=/)
    assert.deepEqual(
      [a, b, c].map(h => h.asked.length),
      [1, 0, 0],
    )
    assert.match((await b.run(code)).text, /CWD=/)
    assert.deepEqual(
      [a, b, c].map(h => h.asked.length),
      [1, 1, 0],
    )
  })

  test('tools/list_changed reaches all 6 hosts', async () => {
    const r = await six[0].run('return String(await call("mcp__pid__grow", {}))')
    assert.match(r.text, /grown/)
    for (const h of six)
      await until(`${h.name} sees the new tool`, async () => (await h.search('extra')).includes('mcp__pid__extra'))
  })

  test("A's cancel leaves B's call alone", async () => {
    const [a, b] = six
    const controller = new AbortController()
    const slowA = a
      .run('return await call("mcp__pid__sleep", { ms: 8000 })', { signal: controller.signal })
      .catch(e => e)
    const fastB = b.run('return "SLEPT=" + String(await call("mcp__pid__sleep", { ms: 1500 }))')
    await new Promise(r => setTimeout(r, 400))
    controller.abort()
    assert.ok((await slowA) instanceof Error)
    assert.match((await fastB).text, /SLEPT=slept 1500/)
    assert.match(
      (await a.run('return "SLEPT=" + String(await call("mcp__pid__sleep", { ms: 10 }))')).text,
      /SLEPT=slept 10/,
    )
  })

  test('a broker killed during the call of A: A gets a reason, and the next run works', async () => {
    const [a, b] = six
    const before = await pidOf(b)
    const sleeps = () => (a.stderr().match(/E2E-CALL call sleep/g) ?? []).length
    const seen = sleeps()
    const slow = a.run('return await call("mcp__pid__sleep", { ms: 8000 })')
    // Kill only once the call is at the child. A fixed 500 ms is not enough on a slow host: the sandbox may not have made the call
    // yet, the link then connects again on its own (a new broker) and the call ends as "slept 8000", with no failure to see.
    await until('the sleep reached the child', () => sleeps() > seen, 15_000)
    process.kill(brokerPid())
    const failed = await slow
    assert.match(failed.text, /connection closed|ended|not connected|broker/i, failed.text)
    // The link connects again on the next use, and a new broker starts.
    let after
    for (let i = 0; i < 20 && after === undefined; i++) {
      const next = await a.run('return "PID=" + String(await call("mcp__pid__pid", {}))')
      after = /PID=(\d+)/.exec(next.text)?.[1]
      if (after === undefined) await new Promise(r => setTimeout(r, 500))
    }
    assert.ok(after, 'the next run works')
    assert.notEqual(Number(after), before)
    assert.equal(brokerPids().length, 2)
  })

  test('stdout held only JSON-RPC, and no exchange dir is left', async () => {
    for (const h of six) assert.deepEqual(h.errors, [], h.name)
    const stale = () => fs.readdirSync(TMP).filter(f => f.startsWith('toolscript-'))
    await until('the exchange dirs are gone', () => stale().length === 0, 5000)
  })

  test('after close and the idle time: no broker, no child, no socket file', async () => {
    const child = await pidOf(six[0])
    const broker = brokerPid()
    // The socket name of endpointOf (src/core/broker.ts), computed here: Node 22.13 runs no .ts import of a .mjs file.
    // It sits in the broker folder or, when that path is too long, in the short folder. Windows uses a named pipe.
    const id = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(ROOT, 'dist', 'host', 'broker.js')))
      .digest('hex')
    const mac = crypto
      .createHmac('sha256', fs.readFileSync(path.join(BROKER_DIR, 'key')))
      .update(`toolscript-mcp build ${id}`)
      .digest('hex')
    const sockets =
      process.platform === 'win32'
        ? []
        : [BROKER_DIR, `/tmp/tsm-${process.getuid()}`].map(f => path.join(f, `tsm-${mac.slice(0, 12)}.sock`))
    if (sockets.length > 0)
      assert.ok(
        sockets.some(s => fs.existsSync(s)),
        'the live broker has its socket file',
      )
    await closeAll(six)
    await until('the child ends', () => !alive(child), 10_000)
    await until('the broker ends', () => !alive(broker), 10_000)
    assert.ok(!sockets.some(s => fs.existsSync(s)), 'no socket file')
  })
})

// A host that dies at the start (here on an empty config file, which a host read when a test of this file truncated its file)
// fails connect, and the error carries the stderr of the host.
describe('a host that cannot start', () => {
  test('an empty config file: connect fails and the error has the stderr of the host', async () => {
    const empty = path.join(dir, 'empty.json')
    fs.writeFileSync(empty, '')
    const client = new Client({ name: 'empty', version: '0' })
    await assert.rejects(connectLogged(client, empty, envOf(false)), err => {
      assert.match(err.message, /stderr of the host/)
      assert.match(err.message, /JSON/i, err.message)
      return true
    })
  })
})

// The 2026-07-28 era (#154, PR 12), through real hosts of this build: a shared server of the modern kind and the dual kind of
// tests/modern-server.mjs, on `auto` and on `legacy`. The broker probes the child, tells each host its era, and the host makes its
// client for it. One child for each share key, whatever the number of hosts.
describe('sharing a server of the 2026-07-28 era', () => {
  const PEER = path.join(ROOT, 'tests', 'modern-server.mjs')
  // Each config is written once, here, before any host starts: a host reads its file at boot and again at each run (the policy), and
  // a write (which truncates first) that overlaps a read gives the host an empty file.
  const configs = {}
  for (const kind of ['modern', 'dual']) {
    configs[kind] = path.join(dir, `era-${kind}.json`)
    fs.writeFileSync(
      configs[kind],
      JSON.stringify({
        sandbox: { timeoutSeconds: 20, callTimeoutSeconds: 15 },
        policy: [{ match: 'mcp__srv__*', action: 'allow' }],
        mcpServers: {
          srv: { command: process.execPath, args: [PEER, kind], env: { MODERN_SERVER_GROW: '1' }, share: true },
        },
      }),
    )
  }
  before(assertNoHosts)
  after(() => closeAll([...hosts]))
  const hostOf = async (kind, protocol, name) => {
    const client = new Client({ name, version: '0' })
    const errors = []
    client.onerror = err => errors.push(err.message)
    await connectLogged(client, configs[kind], {
      ...envOf(true),
      ...(protocol === 'auto' ? { TOOLSCRIPT_PROTOCOL: 'auto' } : { TOOLSCRIPT_PROTOCOL: 'legacy' }),
    })
    const run = async code => (await client.callTool({ name: 'run_code', arguments: { code } })).content[0].text
    const search = async query =>
      (await client.callTool({ name: 'search_tools', arguments: { query } })).content[0].text
    const pid = async () =>
      Number(/pid\\?":(\d+)/.exec(await run('return JSON.stringify(await call("mcp__srv__echo", {}))'))?.[1])
    const host = { client, run, search, pid, errors, name }
    hosts.push(host)
    return host
  }
  const childrenStarted = () => (brokerLog().match(/child \w+ start$/gm) ?? []).length
  const settleBroker = async () => {
    await until('the broker wrote its exit line', lastBrokerExited, 15_000)
  }

  for (const kind of ['modern', 'dual']) {
    test(`${kind} server on auto: 6 hosts, one child, each host lists and calls, a tool added at the child reaches all`, async () => {
      const before = childrenStarted()
      const six = await startAll(6, i => hostOf(kind, 'auto', `era-${kind}-${i}`))
      try {
        for (const h of six) assert.ok((await h.search('echo')).includes('mcp__srv__echo'), `${h.name} lists the tool`)
        const pids = await Promise.all(six.map(h => h.pid()))
        assert.equal(new Set(pids).size, 1, `pids: ${pids}`)
        assert.ok(pids[0] > 0)
        assert.equal(childrenStarted() - before, 1, 'one child for the share key')
        assert.match(await six[0].run('return JSON.stringify(await call("mcp__srv__grow", {}))'), /grown/)
        for (const h of six)
          await until(`${h.name} sees the new tool`, async () => (await h.search('extra')).includes('mcp__srv__extra'))
        for (const h of six) assert.deepEqual(h.errors, [], h.name)
      } finally {
        await closeAll(six)
      }
      await settleBroker()
    })
  }

  test('a dual server on legacy: 3 hosts, one child, each lists and calls', async () => {
    const before = childrenStarted()
    const three = await startAll(3, i => hostOf('dual', 'legacy', `era-legacy-${i}`))
    try {
      const pids = await Promise.all(three.map(h => h.pid()))
      assert.equal(new Set(pids).size, 1, `pids: ${pids}`)
      assert.equal(childrenStarted() - before, 1)
    } finally {
      await closeAll(three)
    }
    await settleBroker()
  })

  test('a modern-only server on legacy fails its link with a reason, and the host stays up', async () => {
    const host = await hostOf('modern', 'legacy', 'era-modern-legacy')
    try {
      await until('the reason', async () => /initialize with an error|failed/i.test(await host.search('')))
    } finally {
      await closeAll([host])
    }
    await settleBroker()
  })

  test('a legacy host and an auto host of one dual server get 2 children, both answer, and none is left', async () => {
    const before = childrenStarted()
    const [a, b] = await startAll(2, i =>
      i === 0 ? hostOf('dual', 'legacy', 'era-key-legacy') : hostOf('dual', 'auto', 'era-key-auto'),
    )
    let pa, pb
    try {
      ;[pa, pb] = await Promise.all([a.pid(), b.pid()])
      assert.notEqual(pa, pb)
      assert.equal(childrenStarted() - before, 2)
    } finally {
      await closeAll([a, b])
    }
    await until('both children end', () => !alive(pa) && !alive(pb), 15_000)
    await settleBroker()
  })
})

// The shared rows of tests/conformance.json on `auto`, through a real host: each kind of the C0 peer gives a session (the broker
// probes, the host makes its client for the era, a tool is listed and a call is answered). A modern kind is a modern session, any
// other a legacy one, never a direct child in place of the shared one.
describe('the shared auto rows of the conformance matrix', () => {
  before(assertNoHosts)
  const ROWS = [
    ['conformance shared | modern | auto', ['modern'], 'modern'],
    ['conformance shared | dual | auto', ['dual'], 'modern'],
    ['conformance shared | e32601 | auto', ['e32601'], 'legacy'],
    ['conformance shared | eother-32600 | auto', ['eother'], 'legacy'],
    ['conformance shared | eother-32602 | auto', ['eother', '32602'], 'legacy'],
    ['conformance shared | eother-32000 | auto', ['eother', '32000'], 'legacy'],
    ['conformance shared | exits | auto', ['exits'], 'legacy'],
    ['conformance shared | closes | auto', ['closes'], 'legacy'],
    ['conformance shared | silent | auto', ['silent'], 'legacy'],
    ['conformance shared | garbage | auto', ['garbage'], 'legacy'],
    ['conformance shared | e32022-legacy | auto', ['e32022'], 'legacy'],
    ['conformance shared | e32022-modern | auto', ['e32022', 'modern'], 'legacy'],
    ['conformance shared | slow | auto', ['slow', '300'], 'legacy'],
  ]
  for (const [name, args, era] of ROWS)
    test(
      name,
      {
        skip:
          name.includes('| closes |') &&
          process.platform === 'win32' &&
          'a Windows process cannot close its stdout pipe',
      },
      async () => {
        const file = path.join(dir, `row-${name.replace(/\W+/g, '-')}.json`)
        fs.writeFileSync(
          file,
          JSON.stringify({
            sandbox: { timeoutSeconds: 20, callTimeoutSeconds: 15 },
            policy: [{ match: 'mcp__srv__*', action: 'allow' }],
            mcpServers: {
              srv: {
                command: process.execPath,
                args: [path.join(ROOT, 'tests', 'modern-server.mjs'), ...args],
                share: true,
              },
            },
          }),
        )
        const logFrom = brokerLog().length
        const client = new Client({ name: 'row', version: '0' })
        await connectLogged(client, file, { ...envOf(true), TOOLSCRIPT_PROTOCOL: 'auto' })
        try {
          assert.ok(
            (await client.callTool({ name: 'search_tools', arguments: { query: 'echo' } })).content[0].text.includes(
              'mcp__srv__echo',
            ),
          )
          const text = (
            await client.callTool({
              name: 'run_code',
              arguments: { code: 'return JSON.stringify(await call("mcp__srv__echo", {}))' },
            })
          ).content[0].text
          assert.match(text, /pid\\?":\d+/)
          // The era that the broker told the host: the last one logged for the child of this row.
          const eras = [
            ...brokerLog()
              .slice(logFrom)
              .matchAll(/era (modern|legacy)$/gm),
          ].map(m => m[1])
          assert.equal(eras.at(-1), era, `the era of ${name}: ${eras}`)
        } finally {
          await client.close()
        }
        await until('the broker wrote its exit line', lastBrokerExited, 15_000)
      },
    )
})

describe('sharing off', () => {
  test('6 hosts have 6 children, and no broker starts', async () => {
    const before = brokerPids().length
    const six = await track(false)
    try {
      const pids = await Promise.all(six.map(pidOf))
      assert.equal(new Set(pids).size, 6, `pids: ${pids}`)
      assert.equal(brokerPids().length, before, 'no new broker')
    } finally {
      await closeAll(six)
    }
  })

  test('with sharing off from the start, no broker folder is made', async () => {
    const fresh = fs.mkdtempSync(path.join(dir, 'fresh-'))
    const env = { ...envOf(false), HOME: fresh, USERPROFILE: fresh }
    const client = new Client({ name: 'off', version: '0' })
    await connectLogged(client, configFile, env)
    try {
      const r = await client.callTool({
        name: 'run_code',
        arguments: { code: 'return String(await call("mcp__pid__pid", {}))' },
      })
      assert.match(r.content[0].text, /\d+/)
    } finally {
      await client.close().catch(() => {})
    }
    assert.ok(!fs.existsSync(path.join(fresh, '.toolscript-mcp', 'broker')), 'no broker folder')
  })
})

describe('the stderr of a shared server', () => {
  const MARKER = 'E2E-STDERR-MARKER'
  const markerConfig = path.join(dir, 'marker.json')
  fs.writeFileSync(
    markerConfig,
    JSON.stringify({
      policy: [{ match: 'mcp__pid__pid', action: 'allow' }],
      mcpServers: { pid: { command: process.execPath, args: [SERVER, `--marker=${MARKER}`], share: true } },
    }),
  )
  /** A host with sharing on or off, whose own stderr (the log of the client) is kept. */
  const hostWithLog = async share => {
    const client = new Client({ name: 'log', version: '0' })
    const log = await connectLogged(client, markerConfig, envOf(share))
    const call = async () =>
      (
        await client.callTool({
          name: 'run_code',
          arguments: { code: 'return String(await call("mcp__pid__pid", {}))' },
        })
      ).content[0].text
    return { client, call, log }
  }

  test('two hosts with sharing on have the marker of each call in their stderr, and none in a result', async () => {
    const pair = await startAll(2, () => hostWithLog(true))
    try {
      const [a, b] = pair
      const results = [await a.call(), await b.call()]
      await until('both logs hold both calls', () =>
        pair.every(h => (h.log().match(new RegExp(`${MARKER} call pid`, 'g')) ?? []).length >= 2),
      )
      for (const text of results) assert.ok(!text.includes(MARKER))
      assert.ok(!brokerLog().includes(MARKER), 'the broker log holds none')
    } finally {
      await closeAll(pair)
    }
  })

  test('with sharing off the stderr of the direct child is in the log, as with sharing on', async () => {
    const host = await hostWithLog(false)
    try {
      await host.call()
      await until('the marker', () => host.log().includes(`${MARKER} call pid`))
    } finally {
      await closeAll([host])
    }
  })

  test('a shared server that writes to stderr and exits at the start: the log has the text, the reason does not', async () => {
    const SECRET_TEXT = 'E2E-DEAD-AT-START'
    const deadConfig = path.join(dir, 'dead.json')
    fs.writeFileSync(
      deadConfig,
      JSON.stringify({
        mcpServers: {
          dead: {
            command: process.execPath,
            args: ['-e', `console.error(${JSON.stringify(SECRET_TEXT)}); process.exit(2)`],
            share: true,
          },
        },
      }),
    )
    const client = new Client({ name: 'dead', version: '0' })
    const log = await connectLogged(client, deadConfig, envOf(true))
    try {
      let reason = ''
      await until('the failed reason', async () => {
        reason = (await client.callTool({ name: 'search_tools', arguments: { query: '' } })).content[0].text
        return /exit code 2/.test(reason)
      })
      await until('the text in the log', () => log().includes(SECRET_TEXT))
      assert.match(reason, /Its stderr is not shown here/)
      assert.ok(!reason.includes(SECRET_TEXT), 'the model reads no stderr text')
      assert.ok(!brokerLog().includes(SECRET_TEXT))
    } finally {
      await client.close().catch(() => {})
    }
  })
})
