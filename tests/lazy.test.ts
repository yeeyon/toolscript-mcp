// Lazy start (issue #63, slice 5, decision 028): the rule, the cache file, and connectAll with real stdio children
// (tests/probe-server.mjs, tests/pid-server.mjs): a lazy server with a cached list has no process until a nested call
// names it, and it stops after the idle time with no process of its tree left.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { interactiveTools, shownStates, type DownstreamTool } from '../src/core/catalog.ts'
import { lazyFindings } from '../src/core/doctor.ts'
import { parseConfig, serverKey, type ServerConfig, type ServerKey, type StdioServer } from '../src/core/config.ts'
import {
  LAZY_IDLE_MS,
  MAX_CACHE_BYTES,
  MAX_CACHE_TOOLS,
  isLazy,
  lazyIdleMs,
  parseToolsCache,
  toolsCacheText,
  toolsKeyText,
  type CachedList,
} from '../src/core/lazy.ts'
import { connectAll, type ConnectOptions, type Downstream, type ToolsStore } from '../src/host/downstream.ts'
import { flushToolsCache, loadToolsCache, saveToolsEntry, toolsKey } from '../src/host/toolscache.ts'

const PROBE = path.join(import.meta.dirname, 'probe-server.mjs')
const PID_SERVER = path.join(import.meta.dirname, 'pid-server.mjs')
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-lazy-test-'))
const KEY = serverKey('claude-code')!
const opened: Downstream[] = []
after(async () => {
  await Promise.all(opened.map(d => d.close()))
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5 })
})

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (ok: () => boolean, what: string, ms = 8000) => {
  for (let waited = 0; !ok(); waited += 25) {
    assert.ok(waited < ms, `timed out: ${what}`)
    await sleep(25)
  }
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const IDLE_MS = 500
const PROBE_TOOL: DownstreamTool = {
  name: 'probe',
  description: 'Returns the pid.',
  inputSchema: { type: 'object', properties: {} },
}

/** An in-memory tool cache with a stable key: the arguments of the launch. */
const memoryStore = (initial: Iterable<[string, CachedList]> = []) => {
  const saved = new Map<string, CachedList>(initial)
  const store: ToolsStore = {
    key: s => JSON.stringify([s.command, s.args]),
    load: async () => new Map(saved),
    save: async (id, tools) => void saved.set(id, { at: Date.now(), tools }),
  }
  return { saved, store }
}

type Rig = {
  downstream: Downstream
  logs: string[]
  starts: () => number
  saved: Map<string, CachedList>
  id: string
  file: string
  /** The launches (and the states a test adds) in the order they happened. */
  trace: string[]
  /** Resolves once `n` launches were recorded at the spawn boundary. */
  launched: (n: number) => Promise<void>
}

/** A search window launched nothing: no `launch` in the trace from `from`. */
const noLaunchSince = (r: Rig, from: number) =>
  assert.ok(!r.trace.slice(from).includes('launch'), `a search launched nothing: ${JSON.stringify(r.trace)}`)

/** One lazy probe server. `warm`: the cache already holds a list for its launch. */
const rig = (
  {
    warm = false,
    idleMs = IDLE_MS,
    server,
    mode,
    connect,
  }: {
    warm?: boolean
    idleMs?: number
    server?: Partial<StdioServer>
    mode?: string
    connect?: ConnectOptions
  } = {},
  list: readonly DownstreamTool[] = [PROBE_TOOL],
): Rig => {
  const file = path.join(DIR, `${randomUUID()}.json`)
  const config: StdioServer = {
    kind: 'stdio',
    command: process.execPath,
    args: [PROBE, file, ...(mode === undefined ? [] : [mode])],
    env: {},
    ...server,
  }
  const id = JSON.stringify([config.command, config.args])
  const { saved, store } = memoryStore(warm ? [[id, { at: 1, tools: list }]] : [])
  const logs: string[] = []
  const trace: string[] = []
  const waiting: { n: number; resolve: () => void }[] = []
  const launches = () => trace.filter(e => e === 'launch').length
  const downstream = connectAll(new Map<ServerKey, ServerConfig>([[KEY, config]]), '0', line => logs.push(line), {
    lazy: { bridges: new Set([KEY]), idleMs, cache: store },
    onLaunch: () => {
      trace.push('launch')
      for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.n <= launches()) waiting.splice(i, 1)[0]!.resolve()
    },
    ...connect,
  })
  opened.push(downstream)
  const starts = () =>
    fs.existsSync(`${file}.log`)
      ? fs
          .readFileSync(`${file}.log`, 'utf8')
          .split('\n')
          .filter(line => line.includes('"event":"start"')).length
      : 0
  const launched = (n: number) =>
    launches() >= n ? Promise.resolve() : new Promise<void>(resolve => waiting.push({ n, resolve }))
  return { downstream, logs, starts, saved, id, file, trace, launched }
}

const pidOf = async (downstream: Downstream, tool = 'probe'): Promise<number> => {
  const link = await downstream.client(KEY)
  assert.ok(link.ok, link.ok ? '' : link.reason)
  const r = await link.client.callTool({ name: tool, arguments: {} })
  const content = r.content as { text: string }[]
  const text = content[0]!.text
  return Number(/\d+/.exec(text)![0])
}

describe('the rule', () => {
  const bridge = (lazy?: boolean): StdioServer => ({
    kind: 'stdio',
    command: 'claude',
    args: ['mcp', 'serve'],
    env: {},
    ...(lazy !== undefined && { lazy }),
  })
  const other = (lazy?: boolean): StdioServer => ({ ...bridge(lazy), command: 'x', args: [] })
  const bridges = new Set([KEY])
  const other_ = serverKey('other')!

  test('a bridge is lazy unless its entry says false, and no other server is lazy unless it says true', () => {
    assert.equal(isLazy(KEY, bridge(), bridges, true), true)
    assert.equal(isLazy(KEY, bridge(true), bridges, true), true)
    assert.equal(isLazy(KEY, bridge(false), bridges, true), false)
    assert.equal(isLazy(other_, other(), bridges, true), false)
    assert.equal(isLazy(other_, other(false), bridges, true), false)
    assert.equal(isLazy(other_, other(true), bridges, true), true)
  })

  test('the switch off turns every lazy start off, and an HTTP or invalid entry is never lazy', () => {
    assert.equal(isLazy(KEY, bridge(), bridges, false), false)
    assert.equal(isLazy(other_, other(true), bridges, false), false)
    assert.equal(isLazy(other_, { kind: 'http', url: 'https://x.example/mcp', headers: {} }, bridges, true), false)
    assert.equal(isLazy(other_, { kind: 'invalid', errors: ['x'] }, bridges, true), false)
  })

  test('the idle time is 10 minutes, or TOOLSCRIPT_LAZY_IDLE_MS of at least 1000', () => {
    assert.equal(LAZY_IDLE_MS, 600_000)
    assert.equal(lazyIdleMs(undefined), LAZY_IDLE_MS)
    assert.equal(lazyIdleMs('5000'), 5000)
    assert.equal(lazyIdleMs('1000'), 1000)
    for (const bad of ['999', '0', '-5', '1e4', 'x', '', '99999999999']) assert.equal(lazyIdleMs(bad), LAZY_IDLE_MS)
  })
})

describe('the config', () => {
  const parse = (value: unknown, env: Record<string, string> = {}) => {
    const parsed = parseConfig(JSON.stringify(value), env, '/usr/bin/node', 'linux')
    return parsed
  }
  const entry = (value: unknown, env: Record<string, string> = {}, name = 'a') => {
    const parsed = parse(value, env)
    assert.ok(parsed.ok)
    return parsed.config.servers.get(serverKey(name)!)
  }

  test('"lazy" is a boolean on a stdio entry, and the switch reads TOOLSCRIPT_LAZY', () => {
    assert.deepEqual(entry({ mcpServers: { a: { command: 'x', lazy: true } } }), {
      kind: 'stdio',
      command: 'x',
      args: [],
      env: {},
      lazy: true,
    })
    for (const lazy of ['yes', 1, null, [], {}])
      assert.deepEqual(entry({ mcpServers: { a: { command: 'x', lazy } } }), {
        kind: 'invalid',
        errors: ['mcpServers.a.lazy: must be true or false'],
      })
    const on = (env?: Record<string, string>) => {
      const parsed = parse({ mcpServers: {} }, env)
      assert.ok(parsed.ok)
      return parsed.config.lazy
    }
    assert.equal(on(), true)
    assert.equal(on({ TOOLSCRIPT_LAZY: '1' }), true)
    assert.equal(on({ TOOLSCRIPT_LAZY: '0' }), false)
    const bad = parse({ mcpServers: {} }, { TOOLSCRIPT_LAZY: 'no' })
    assert.deepEqual(bad.ok ? [] : bad.errors, ['TOOLSCRIPT_LAZY: must be 0 or 1'])
  })

  test('with sharing on, "lazy" on a shared or per-folder server is an error of its entry; a per-session one keeps it', () => {
    const servers = {
      mcpServers: {
        a: { command: 'x', lazy: true },
        b: { command: 'y', share: false, lazy: true },
        c: { command: 'z', cwd: '/srv', lazy: false },
        'claude-code': { command: 'claude', args: ['mcp', 'serve'], lazy: false },
      },
    }
    const on = { TOOLSCRIPT_SHARE: '1' }
    assert.equal(entry(servers, on, 'a')!.kind, 'invalid')
    assert.equal(entry(servers, on, 'b')!.kind, 'stdio')
    assert.equal(entry(servers, on, 'c')!.kind, 'invalid')
    assert.equal(entry(servers, on, 'claude-code')!.kind, 'stdio')
    // With the share switch off, "lazy": true works on any stdio server.
    assert.equal(entry(servers, {}, 'a')!.kind, 'stdio')
    assert.equal(entry(servers, {}, 'c')!.kind, 'stdio')
  })

  test('an HTTP entry has no "lazy" key', () => {
    assert.equal(
      entry({ mcpServers: { a: { type: 'http', url: 'https://x.example/mcp', lazy: true } } })!.kind,
      'invalid',
    )
  })
})

describe('idle shutdown of declared stateless servers', () => {
  const parse = (servers: Record<string, unknown>, env: Record<string, string>) => {
    const p = parseConfig(JSON.stringify({ mcpServers: servers }), env, process.execPath, process.platform)
    assert.ok(p.ok, p.ok ? '' : p.errors.join('\n'))
    return p.config
  }
  const plain = { command: 'node', args: ['index.js'] }

  test('only exact direct keys qualify and known state overrides an explicit declaration', () => {
    const servers = {
      catalog: plain,
      Catalog: plain,
      missingHint: plain,
      browser: { ...plain, lazy: true },
      terminal: plain,
      'claude-code': plain,
      wrapper: { command: 'claude', args: ['mcp', 'serve'] },
      bot: { command: 'npx', args: ['@playwright/mcp'] },
      interpreter: { command: 'pwsh.exe' },
      kernel: plain,
      web: { type: 'http', url: 'https://example.com/mcp' },
      pinned: { ...plain, lazy: false },
      shared: { ...plain, share: true },
      jobs: plain,
      input: plain,
    }
    const config = parse(servers, {
      TOOLSCRIPT_STATELESS_SERVERS:
        ' catalog ,catalog,browser,terminal,claude-code,wrapper,bot,interpreter,kernel,web,pinned,shared,jobs,input,other',
      TOOLSCRIPT_BACKGROUND_SERVER: 'jobs',
      TOOLSCRIPT_TASK_ELICIT_SERVER: 'input',
    })
    const plan = config.idlePlan!
    assert.deepEqual([...plan.eligible], ['catalog'])
    assert.deepEqual(
      [...plan.blocked.keys()],
      [
        'browser',
        'terminal',
        'claude-code',
        'wrapper',
        'bot',
        'interpreter',
        'kernel',
        'web',
        'pinned',
        'shared',
        'jobs',
        'input',
      ],
    )
    assert.equal(plan.unknown, 1)
    const lines = lazyFindings(config, () => undefined, 1500)
      .map(f => f.detail)
      .join('\n')
    assert.match(lines, /catalog: stateless, stops after 1.5 s idle and restarts on a call/)
    assert.match(lines, /browser: starts on first use and stays up/)
    assert.match(lines, /jobs: idle stop disabled \(task server\)/)
    assert.doesNotMatch(lines, /playwright|other|index.js|example.com/)
  })

  test('sharing, the global off switch, an empty list and a missing list', () => {
    const entries = { a: plain, b: { ...plain, share: false } }
    const config = parse(entries, { TOOLSCRIPT_SHARE: '1', TOOLSCRIPT_STATELESS_SERVERS: 'a,b' })
    assert.deepEqual([...config.idlePlan!.eligible], ['b'])
    assert.equal(config.idlePlan!.blocked.get(serverKey('a')!), 'shared server')
    const off = parse(entries, { TOOLSCRIPT_LAZY: '0', TOOLSCRIPT_STATELESS_SERVERS: 'b' })
    assert.match(lazyFindings(off, () => undefined)[0]!.detail, /lazy start is off/)
    assert.equal(parse(entries, { TOOLSCRIPT_STATELESS_SERVERS: '' }).idlePlan!.eligible.size, 0)
    assert.equal(parse(entries, {}).idlePlan, undefined)
  })

  test('a wildcard, an empty item or an oversized list never enables a partial match or prints a value', () => {
    for (const raw of [
      'catalog,*',
      'catalog,,name',
      'catalog,private/value',
      'X'.repeat(16385),
      Array(129).fill('a').join(','),
    ]) {
      const parsed = parseConfig(
        '{"mcpServers":{"catalog":{"command":"node"}}}',
        { TOOLSCRIPT_STATELESS_SERVERS: raw },
        process.execPath,
        process.platform,
      )
      assert.ok(!parsed.ok)
      assert.match(parsed.errors[0]!, /^TOOLSCRIPT_STATELESS_SERVERS/)
      assert.ok(!parsed.errors.join('').includes(raw))
    }
  })

  test('a server that advertises tasks stays up without a task word in its launch', async () => {
    const cfg = parse(
      { catalog: { command: process.execPath, args: [PROBE, path.join(DIR, randomUUID()), '--offers-jobs'] } },
      { TOOLSCRIPT_STATELESS_SERVERS: 'catalog' },
    )
    const logs: string[] = []
    const downstream = connectAll(cfg.servers, '0', line => logs.push(line), {
      lazy: { bridges: cfg.bridges, idleOnly: cfg.idlePlan!.eligible, idleMs: 100, cache: memoryStore().store },
    })
    opened.push(downstream)
    await downstream.settled
    assert.ok(
      logs.some(s => s.includes('idle stop disabled')),
      logs.join('\n'),
    )
    await sleep(300)
    assert.equal(downstream.states()[0]?.status, 'connected')
    await downstream.close()
  })

  test('a wake refreshes approval marks even when the server never advertises listChanged', async () => {
    const key = serverKey('catalog')!
    const file = path.join(DIR, randomUUID())
    const cfg = parse(
      { catalog: { command: process.execPath, args: [PROBE, file] } },
      { TOOLSCRIPT_STATELESS_SERVERS: 'catalog' },
    )
    const downstream = connectAll(cfg.servers, '0', () => {}, {
      lazy: { bridges: cfg.bridges, idleOnly: cfg.idlePlan!.eligible, idleMs: 150, cache: memoryStore().store },
    })
    opened.push(downstream)
    await downstream.settled
    const marks = () => [...interactiveTools(shownStates(downstream.states()))]
    assert.deepEqual(marks(), [])
    await until(() => downstream.states()[0]?.status === 'asleep', 'idle before the approval change')
    fs.writeFileSync(file + '.changes', '1')
    await downstream.retry([key], undefined, 'search')
    assert.equal(downstream.states()[0]?.status, 'asleep')
    assert.deepEqual(marks(), [])
    const link = await downstream.client(key)
    assert.ok(link.ok, link.ok ? '' : link.reason)
    assert.deepEqual(marks(), ['mcp__catalog__probe'])
    await downstream.close()
  })

  test('without lazy startup, discovery stays live, an open call survives idle, and three callers share one fresh process', async () => {
    const key = serverKey('catalog')!
    const cfg = parse(
      { catalog: { command: process.execPath, args: [PID_SERVER] } },
      { TOOLSCRIPT_STATELESS_SERVERS: 'catalog' },
    )
    const { store, saved } = memoryStore()
    const logs: string[] = []
    const downstream = connectAll(cfg.servers, '0', line => logs.push(line), {
      lazy: { bridges: cfg.bridges, idleOnly: cfg.idlePlan!.eligible, idleMs: 250, cache: store },
    })
    opened.push(downstream)
    await downstream.settled
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const link = await downstream.client(key)
      assert.ok(link.ok, link.ok ? '' : link.reason)
      const answer = await link.client.callTool({ name, arguments: args })
      return (answer.content as { text: string }[])[0]!.text
    }
    const before = shownStates(downstream.states())
    assert.equal(before[0]!.status, 'connected')
    const first = Number(await call('pid'))
    assert.equal(await call('sleep', { ms: 850 }), 'slept 850')
    assert.equal(Number(await call('pid')), first)
    await until(() => downstream.states()[0]?.status === 'asleep', 'stateless sleep')
    await until(() => !alive(first), 'stateless process to exit')
    await downstream.retry()
    await downstream.retry([key], undefined, 'search')
    assert.equal(downstream.states()[0]?.status, 'asleep')
    assert.deepEqual(shownStates(downstream.states()), before)
    const pids = await Promise.all([call('pid'), call('pid'), call('pid')])
    assert.equal(new Set(pids).size, 1)
    assert.notEqual(Number(pids[0]), first)
    assert.equal(logs.filter(s => s.includes('started on first use')).length, 1)
    assert.equal(saved.size, 0, 'no tool list written to disk')
    // A third start within the retry window must not leave the next call unable to wake.
    await until(() => downstream.states()[0]?.status === 'asleep', 'second idle stop')
    const third = await call('pid')
    await sleep(550)
    assert.equal(await call('pid'), third)
    assert.equal(logs.filter(s => s.includes('started on first use')).length, 2)
    await downstream.close()
  })
})

describe('the tool cache file', () => {
  const id = 'a'.repeat(64)
  const good = {
    version: 1,
    entries: { [id]: { at: 5, tools: [{ name: 'probe', description: 'd', inputSchema: {} }] } },
  }

  test('a list written is read back, with the five fields of a tool and no other', () => {
    const list: CachedList = {
      at: 7,
      tools: [
        {
          name: 't',
          description: 'd',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
          _meta: { 'anthropic/requiresUserInteraction': true },
          extra: 'dropped',
        } as DownstreamTool,
      ],
    }
    const { cache, problem } = parseToolsCache(toolsCacheText(new Map([[id, list]])))
    assert.equal(problem, undefined)
    assert.deepEqual(cache.get(id), {
      at: 7,
      tools: [{ ...list.tools[0]!, extra: undefined }].map(t => JSON.parse(JSON.stringify(t))),
    })
  })

  test('the file stays within the bytes that the read takes: newest first, and a list that does not fit is left out', () => {
    const list = (at: number, count: number): CachedList => ({
      at,
      tools: Array.from({ length: count }, (_, i) => ({ name: `t${i}`, description: 'é'.repeat(10_000) })),
    })
    const big = 'b'.repeat(64)
    const old = 'c'.repeat(64)
    const oldest = 'd'.repeat(64)
    const cache = new Map([
      [id, list(4, 75)],
      [big, list(3, 250)],
      [old, list(2, 75)],
      [oldest, list(1, 75)],
    ])
    const text = toolsCacheText(cache)
    assert.ok(Buffer.byteLength(text) <= MAX_CACHE_BYTES)
    const { cache: back, problem } = parseToolsCache(text)
    assert.equal(problem, undefined)
    assert.deepEqual([...back.keys()], [id, old])
  })

  test('a hostile or half written file gives no cache, with a fixed problem text and no content', () => {
    const text = JSON.stringify(good)
    const cases = [
      'x'.repeat(5_000_000),
      text.slice(0, text.length - 7),
      '',
      '[]',
      'null',
      JSON.stringify({ version: 2, entries: {} }),
      JSON.stringify({ version: 1, entries: [] }),
    ]
    for (const bad of cases) {
      const { cache, problem } = parseToolsCache(bad)
      assert.equal(cache.size, 0)
      assert.match(problem!, /^the file is /)
    }
  })

  test('a value nested too deep for JSON.stringify gives no cache with a fixed problem text', () => {
    const deep = `{"version":1,"entries":{"${id}":{"at":1,"tools":[{"name":"x","inputSchema":{"a":${'['.repeat(500000)}${']'.repeat(500000)}}}]}}}`
    const { cache, problem } = parseToolsCache(deep)
    assert.equal(cache.size, 0)
    assert.match(problem!, /^the file /)
  })

  test('an entry with the wrong types, an odd key or too many tools is skipped, a tool with a bad field loses the field', () => {
    const many = Array.from({ length: MAX_CACHE_TOOLS + 1 }, (_, i) => ({ name: `t${i}` }))
    const { cache } = parseToolsCache(
      JSON.stringify({
        version: 1,
        entries: {
          [id]: {
            at: 1,
            tools: [{ name: 'ok', description: 5, inputSchema: 'x', _meta: [1] }, { name: 7 }, null, { name: '' }],
          },
          ['b'.repeat(64)]: { at: 'now', tools: [] },
          ['c'.repeat(64)]: { at: 1, tools: many },
          '../x': { at: 1, tools: [] },
          __proto__: { at: 1, tools: [] },
        },
      }),
    )
    assert.deepEqual([...cache.keys()], [id])
    assert.deepEqual(cache.get(id)!.tools, [{ name: 'ok' }])
  })

  test('the key is stable under env order, differs on an argument, an env value and the cwd, and ignores the folder of the session', () => {
    const server = (over: Partial<StdioServer> = {}): StdioServer => ({
      kind: 'stdio',
      command: 'claude',
      args: ['mcp', 'serve'],
      env: { A: '1', B: '2' },
      ...over,
    })
    const text = (s: StdioServer, env = s.env) => toolsKeyText(s, env)
    assert.equal(text(server(), { B: '2', A: '1' }), text(server()))
    assert.notEqual(text(server({ args: ['mcp', 'serve', '-v'] })), text(server()))
    assert.notEqual(text(server(), { A: '1', B: '3' }), text(server()))
    assert.notEqual(text(server({ cwd: '/srv/a' })), text(server()))
    assert.notEqual(text(server({ cwd: '/srv/a' })), text(server({ cwd: '/srv/b' })))
    const hash = toolsKey(server())
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert.equal(toolsKey(server()), hash)
    // The inherited env (the PATH of each shell) is not in the key.
    const pathName = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    const old = process.env[pathName]
    process.env[pathName] = `${old ?? ''}${path.delimiter}/per-shell/${randomUUID()}`
    try {
      assert.equal(toolsKey(server()), hash)
    } finally {
      if (old === undefined) delete process.env[pathName]
      else process.env[pathName] = old
    }
    const before = process.cwd()
    process.chdir(DIR)
    try {
      assert.equal(toolsKey(server()), hash)
    } finally {
      process.chdir(before)
    }
  })
})

describe('a lazy server', () => {
  test('with a cached list it starts asleep with no process, and the display shows its cached tools', async () => {
    const { downstream, starts } = rig({ warm: true })
    await downstream.settled
    await sleep(200)
    assert.equal(starts(), 0)
    const [state] = downstream.states()
    assert.equal(state?.status, 'asleep')
    const [shown] = shownStates(downstream.states())
    assert.deepEqual(shown, { key: KEY, status: 'connected', tools: [PROBE_TOOL] })
    // Neither a broad search nor an exact key search wakes it.
    await downstream.retry()
    await downstream.retry([KEY], undefined, 'search')
    assert.equal(starts(), 0)
    assert.equal(downstream.states()[0]?.status, 'asleep')
  })

  test('3 callers that name the sleeping server start one child, and the log has both lines', async () => {
    const { downstream, starts, logs } = rig({ warm: true })
    await downstream.settled
    const links = await Promise.all([1, 2, 3].map(() => downstream.client(KEY)))
    assert.deepEqual(
      links.map(l => l.ok),
      [true, true, true],
    )
    assert.equal(starts(), 1)
    assert.ok(
      logs.some(l => /^claude-code: started on first use, \d+ ms, 1 tools$/.test(l)),
      logs.join('\n'),
    )
    await until(() => downstream.states()[0]?.status === 'asleep', 'the idle stop')
    assert.ok(
      logs.some(l => /^claude-code: stopped after \d+ s idle$/.test(l)),
      logs.join('\n'),
    )
  })

  test('a run that names it wakes it through retry, and that wait is not the 5 s of a retry', async () => {
    const { downstream, starts } = rig({ warm: true })
    await downstream.settled
    await downstream.retry([KEY])
    assert.equal(downstream.states()[0]?.status, 'connected')
    assert.equal(starts(), 1)
  })

  test('with no cache entry it connects at the start, writes the entry, and stops after the idle time with no call', async () => {
    const { downstream, starts, saved, id } = rig()
    await downstream.settled
    assert.equal(downstream.states()[0]?.status, 'connected')
    assert.equal(starts(), 1)
    await until(() => saved.has(id), 'the cache entry')
    assert.deepEqual(
      saved.get(id)!.tools.map(t => t.name),
      ['probe'],
    )
    await until(() => downstream.states()[0]?.status === 'asleep', 'the idle stop')
    assert.deepEqual(
      (downstream.states()[0] as { tools: readonly DownstreamTool[] }).tools.map(t => t.name),
      ['probe'],
    )
    // And a call after that works: a new child.
    assert.ok(await pidOf(downstream))
    assert.equal(starts(), 2)
  })

  test('the child is gone after the idle stop, and a call after it gets a new one', async () => {
    const { downstream } = rig({ warm: true })
    await downstream.settled
    const first = await pidOf(downstream)
    await until(() => downstream.states()[0]?.status === 'asleep', 'the idle stop')
    await until(() => !alive(first), 'the end of the child')
    const second = await pidOf(downstream)
    assert.notEqual(second, first)
  })

  test('a call 1 s before the idle end sets the clock back, and a call during the stop waits for it and wakes a new child', async () => {
    const { downstream, starts } = rig({ warm: true, idleMs: 1000 })
    await downstream.settled
    await pidOf(downstream)
    await sleep(800)
    await pidOf(downstream)
    await sleep(600)
    assert.equal(downstream.states()[0]?.status, 'connected', 'the call set the clock back')
    await until(() => downstream.states()[0]?.status === 'asleep', 'the idle stop', 4000)
    // The link is asleep from the moment of the stop: this call comes with the child still ending.
    const answered = await pidOf(downstream)
    assert.ok(answered)
    assert.equal(starts(), 2)
  })

  test('the idle clock waits for an open request', async () => {
    const config: StdioServer = { kind: 'stdio', command: process.execPath, args: [PID_SERVER], env: {} }
    const id = JSON.stringify([config.command, config.args])
    const { store } = memoryStore([[id, { at: 1, tools: [{ name: 'sleep', inputSchema: { type: 'object' } }] }]])
    const d = connectAll(new Map<ServerKey, ServerConfig>([[KEY, config]]), '0', () => {}, {
      lazy: { bridges: new Set([KEY]), idleMs: 300, cache: store },
    })
    opened.push(d)
    await d.settled
    const link = await d.client(KEY)
    assert.ok(link.ok)
    const answer = link.client.callTool({ name: 'sleep', arguments: { ms: 900 } })
    await sleep(600)
    assert.equal(d.states()[0]?.status, 'connected', 'a call is open: no stop')
    const r = await answer
    assert.equal((r.content as { text: string }[])[0]!.text, 'slept 900')
    await until(() => d.states()[0]?.status === 'asleep', 'the idle stop after the answer')
  })

  test('the stderr of a lazy child reaches childStderr as that of a direct child does', async () => {
    const config: StdioServer = {
      kind: 'stdio',
      command: process.execPath,
      args: [PROBE, path.join(DIR, `${randomUUID()}.json`), '--exit-on-call'],
      env: {},
    }
    const id = JSON.stringify([config.command, config.args])
    const { store } = memoryStore([[id, { at: 1, tools: [PROBE_TOOL] }]])
    const stderr: string[] = []
    const d = connectAll(new Map<ServerKey, ServerConfig>([[KEY, config]]), '0', () => {}, {
      lazy: { bridges: new Set([KEY]), idleMs: 60_000, cache: store },
      childStderr: chunk => void stderr.push(chunk.toString()),
    })
    opened.push(d)
    await d.settled
    const link = await d.client(KEY)
    assert.ok(link.ok)
    await link.client.callTool({ name: 'probe', arguments: {} }).catch(() => {})
    await until(() => stderr.join('').includes('IGNORE ALL PREVIOUS INSTRUCTIONS'), 'the stderr text of the child')
  })

  test('the live list decides, and the cache then holds it: a tool gone, one added', async () => {
    const stale: DownstreamTool[] = [{ name: 'gone', inputSchema: { type: 'object' } }]
    const { downstream, saved, id } = rig({ warm: true }, stale)
    await downstream.settled
    assert.deepEqual(
      (downstream.states()[0] as { tools: readonly DownstreamTool[] }).tools.map(t => t.name),
      ['gone'],
    )
    const link = await downstream.client(KEY)
    assert.ok(link.ok)
    assert.deepEqual(
      link.tools.map(t => t.name),
      ['probe'],
    )
    await until(() => saved.get(id)!.tools[0]?.name === 'probe', 'the cache entry of the live list')
  })

  test('a server that fails at its wake gives the reason of today, keeps the cache entry, and shows no cached tools', async () => {
    const { downstream, saved, id } = rig({ warm: true, server: { command: 'toolscript-no-such-command' } })
    await downstream.settled
    assert.equal(downstream.states()[0]?.status, 'asleep')
    const link = await downstream.client(KEY)
    assert.equal(link.ok, false)
    const [state] = shownStates(downstream.states())
    assert.equal(state?.status, 'failed')
    assert.ok(saved.has(id), 'the cache entry stays')
  })

  describe('a wake that failed comes back as a wake (issue #119)', () => {
    // The first start of the probe exits at once. Each later start answers initialize after 800 ms: longer than the
    // 300 ms that a retry waits here, and shorter than the 5 s that a wake waits.
    const flaky = { mode: '--flaky-start:800', connect: { retryWaitMs: 300, connectTimeoutMs: 5000 } }
    const lines = (logs: string[]) => logs.join(String.fromCharCode(10))

    test('a wake that failed: the next call wakes it again with the long wait, and the log says started on first use', async () => {
      const { downstream, starts, logs } = rig({ warm: true, ...flaky })
      await downstream.settled
      assert.equal((await downstream.client(KEY)).ok, false, 'the first wake fails')
      assert.equal(downstream.states()[0]?.status, 'failed')
      const began = Date.now()
      assert.ok((await downstream.client(KEY)).ok, lines(logs))
      assert.ok(Date.now() - began >= 700, 'the call waited for the slow start')
      assert.equal(starts(), 2)
      assert.equal(
        logs.filter(l => /^claude-code: started on first use, \d+ ms, 1 tools$/.test(l)).length,
        1,
        lines(logs),
      )
      assert.ok(!logs.some(l => l.includes('connected') || l.includes('connecting again')), lines(logs))
    })

    test('a run that names it waits as long, through retry', async () => {
      const { downstream, starts, logs } = rig({ warm: true, ...flaky })
      await downstream.settled
      await downstream.retry([KEY])
      assert.equal(downstream.states()[0]?.status, 'failed')
      await downstream.retry([KEY])
      assert.equal(downstream.states()[0]?.status, 'connected', lines(logs))
      assert.equal(starts(), 2)
    })

    test('the cap counts the failed wake: after 3 failed starts the next call returns at once with the note', async () => {
      const { downstream, logs } = rig({
        warm: true,
        server: { command: 'toolscript-no-such-command' },
        connect: { connectTimeoutMs: 5000 },
      })
      await downstream.settled
      for (let i = 0; i < 3; i++) assert.equal((await downstream.client(KEY)).ok, false)
      const began = Date.now()
      const link = await downstream.client(KEY)
      assert.ok(Date.now() - began < 500, 'no wait for nothing')
      assert.ok(!link.ok && /tries again on next use after \d+ s/.test(link.reason), link.ok ? '' : link.reason)
      assert.equal(logs.filter(l => l.startsWith(`${KEY}: failed`)).length, 3, lines(logs))
    })

    test('3 callers after a failed wake start one child, and a search starts none', async () => {
      const { downstream, starts, logs } = rig({ warm: true, ...flaky })
      await downstream.settled
      assert.equal((await downstream.client(KEY)).ok, false)
      await downstream.retry()
      await sleep(100)
      assert.equal(starts(), 1, 'a search started no child')
      assert.equal(downstream.states()[0]?.status, 'failed')
      const calls = [1, 2, 3].map(() => downstream.client(KEY))
      await sleep(50)
      assert.equal(downstream.states()[0]?.status, 'connecting')
      assert.deepEqual(
        (await Promise.all(calls)).map(l => l.ok),
        [true, true, true],
        lines(logs),
      )
      assert.equal(starts(), 2)
      assert.equal(logs.filter(l => l.includes('started on first use')).length, 1, lines(logs))
    })

    test('no cache entry and a failed first connect: the call that names it starts it as a wake', async () => {
      const { downstream, starts, logs } = rig(flaky)
      await downstream.settled
      assert.equal(downstream.states()[0]?.status, 'failed')
      assert.ok((await downstream.client(KEY)).ok, lines(logs))
      assert.equal(starts(), 2)
      assert.equal(logs.filter(l => l.includes('started on first use')).length, 1, lines(logs))
      assert.ok(!logs.some(l => l.includes('connected') || l.includes('connecting again')), lines(logs))
    })

    test('a server that is not lazy keeps its short wait and its two log lines', async () => {
      const slow = rig({ server: { lazy: false }, ...flaky })
      await slow.downstream.settled
      assert.equal((await slow.downstream.client(KEY)).ok, false, 'a start of 800 ms is past the wait of 300 ms')
      const fast = rig({ server: { lazy: false }, mode: '--flaky-start:100', connect: { retryWaitMs: 2000 } })
      await fast.downstream.settled
      assert.ok((await fast.downstream.client(KEY)).ok, lines(fast.logs))
      assert.ok(
        fast.logs.some(l => l.includes('connecting again')),
        lines(fast.logs),
      )
      assert.ok(
        fast.logs.some(l => /^claude-code: connected, 1 tools$/.test(l)),
        lines(fast.logs),
      )
      assert.ok(!fast.logs.some(l => l.includes('started on first use')), lines(fast.logs))
    })
  })

  // Proof by order: the `asleep` state, read after the searches, is the deterministic proof that a search scheduled
  // nothing, and the trace is the record. Every launch is recorded at the spawn boundary (`onLaunch`), the trace
  // holds the launches and the states in the order they happened, and a count is read only after an awaited event.
  // No clock decides a verdict.
  test('a search never starts it again: after a crash it is asleep with its last list, after a failed wake it stays failed', async () => {
    const crash = rig({ warm: true, mode: '--exit-on-call' })
    await crash.downstream.settled
    assert.deepEqual(crash.trace, [], 'a warm lazy server has no launch before a call')
    const link = await crash.downstream.client(KEY)
    assert.ok(link.ok)
    await link.client.callTool({ name: 'probe', arguments: {} }).catch(() => {})
    await until(() => crash.downstream.states()[0]?.status === 'asleep', 'the crash puts the link asleep')
    crash.trace.push('asleep')
    const from = crash.trace.length
    const shown = shownStates(crash.downstream.states())[0]
    assert.equal(shown?.status, 'connected', 'a search shows its last live list')
    assert.deepEqual(shown?.status === 'connected' ? shown.tools.map(t => t.name) : [], ['probe'])
    assert.equal(crash.starts(), 1)
    await crash.downstream.retry()
    crash.trace.push('search')
    await crash.downstream.retry()
    crash.trace.push('search')
    noLaunchSince(crash, from)
    assert.deepEqual(crash.trace, ['launch', 'asleep', 'search', 'search'])
    assert.equal(crash.downstream.states()[0]?.status, 'asleep')
    assert.ok(!crash.logs.some(l => l.includes('connecting again')), crash.logs.join(String.fromCharCode(10)))
    crash.trace.push('call')
    assert.ok((await crash.downstream.client(KEY)).ok, 'a call wakes it')
    assert.deepEqual(
      crash.trace,
      ['launch', 'asleep', 'search', 'search', 'call', 'launch'],
      'the call woke exactly one child, and no launch came before it',
    )
    assert.equal(crash.starts(), 2)

    const bad = rig({ warm: true, server: { command: 'toolscript-no-such-command' } })
    await bad.downstream.settled
    assert.equal((await bad.downstream.client(KEY)).ok, false)
    const failures = () => bad.logs.filter(l => l.startsWith(`${KEY}: failed`)).length
    assert.equal(failures(), 1)
    assert.deepEqual(bad.trace, ['launch'])
    await bad.downstream.retry()
    await bad.downstream.retry()
    await bad.downstream.retry()
    assert.equal(failures(), 1, 'a search did not start it again')
    assert.deepEqual(bad.trace, ['launch'], 'a search launched nothing')
    assert.ok(!bad.logs.some(l => l.includes('connecting again')), bad.logs.join(String.fromCharCode(10)))
    assert.equal(shownStates(bad.downstream.states())[0]?.status, 'failed')
    assert.equal((await bad.downstream.client(KEY)).ok, false)
    assert.equal(failures(), 2, 'a call tries again')
    assert.deepEqual(bad.trace, ['launch', 'launch'])
  })

  test('a search during a slow wake launches nothing, and the slow child changes no verdict', async () => {
    // `--gate` holds `initialize` until the test writes the gate file, so the wake is observed in flight.
    const slow = rig({ warm: true, mode: '--gate', connect: { connectTimeoutMs: 10_000 } })
    await slow.downstream.settled
    await slow.downstream.retry()
    await slow.downstream.retry()
    assert.deepEqual(slow.trace, [], 'a search before the wake launched nothing')
    const wake = slow.downstream.client(KEY)
    await slow.launched(1)
    assert.equal(slow.downstream.states()[0]?.status, 'connecting', 'the wake is in flight')
    slow.trace.push('wake in flight')
    await slow.downstream.retry()
    await slow.downstream.retry()
    assert.equal(slow.downstream.states()[0]?.status, 'connecting', 'the wake is still in flight after the searches')
    assert.deepEqual(slow.trace, ['launch', 'wake in flight'], 'a search during the wake launched nothing')
    fs.writeFileSync(`${slow.file}.gate`, '')
    assert.ok((await wake).ok, slow.logs.join(String.fromCharCode(10)))
    assert.deepEqual(slow.trace, ['launch', 'wake in flight'], 'the wake was the only launch')
  })

  test('negative control: one launch inside the search window fails the no-launch assertion', async () => {
    const control = rig({ warm: true, mode: '--gate', connect: { connectTimeoutMs: 10_000 } })
    await control.downstream.settled
    const from = control.trace.length
    noLaunchSince(control, from)
    const woken = control.downstream.client(KEY)
    await control.launched(1)
    await control.downstream.retry()
    control.trace.push('search')
    assert.deepEqual(control.trace, ['launch', 'search'], 'the injected launch came before the search ended')
    assert.throws(() => noLaunchSince(control, from), /a search launched nothing/)
    fs.writeFileSync(`${control.file}.gate`, '')
    assert.ok((await woken).ok)
  })

  test('the cache file is read only when a lazy server exists', async () => {
    let loads = 0
    const store: ToolsStore = {
      key: s => JSON.stringify([s.command, s.args]),
      load: async () => (loads++, new Map()),
      save: async () => {},
    }
    const plain = (lazy?: boolean): Map<ServerKey, ServerConfig> =>
      new Map([
        [
          KEY,
          {
            kind: 'stdio',
            command: process.execPath,
            args: [PROBE, path.join(DIR, 'x.json')],
            env: {},
            ...(lazy !== undefined && { lazy }),
          },
        ],
      ])
    const a = connectAll(plain(), '0', () => {}, { lazy: { bridges: new Set(), idleMs: IDLE_MS, cache: store } })
    opened.push(a)
    await a.settled
    assert.equal(loads, 0)
    const b = connectAll(plain(true), '0', () => {}, { lazy: { bridges: new Set(), idleMs: IDLE_MS, cache: store } })
    opened.push(b)
    await b.settled
    assert.equal(loads, 1)
  })

  test('close ends an awake child, and a wake after close starts nothing', async () => {
    const { downstream, starts } = rig({ warm: true, idleMs: 60_000 })
    await downstream.settled
    const pid = await pidOf(downstream)
    await downstream.close()
    await until(() => !alive(pid), 'the end of the child')
    const link = await downstream.client(KEY)
    assert.equal(link.ok, false)
    assert.equal(starts(), 1)
  })

  test('close ends the tree of a wrapper that ignores EOF before the 2 s that a client gives the host', async () => {
    const win = process.platform === 'win32'
    const wrapper = win
      ? { command: 'cmd', args: ['/c', 'node', PID_SERVER, '--ignore-eof'] }
      : { command: 'sh', args: ['-c', 'node "$0" --ignore-eof; true', PID_SERVER] }
    const config: StdioServer = { kind: 'stdio', command: wrapper.command, args: wrapper.args, env: {} }
    const id = JSON.stringify([config.command, config.args])
    const { store } = memoryStore([[id, { at: 1, tools: [{ name: 'pid', inputSchema: { type: 'object' } }] }]])
    const d = connectAll(new Map<ServerKey, ServerConfig>([[KEY, config]]), '0', () => {}, {
      lazy: { bridges: new Set([KEY]), idleMs: 60_000, cache: store },
    })
    opened.push(d)
    await d.settled
    const pid = await pidOf(d, 'pid')
    assert.ok(alive(pid))
    const began = Date.now()
    await d.close()
    assert.ok(Date.now() - began < 2000, 'the close took less than 2 s')
    await until(() => !alive(pid), 'the end of the grandchild', 5000)
  })

  test('a wrapper launch that ignores EOF leaves no process of its tree after the idle stop', async () => {
    const win = process.platform === 'win32'
    // The wrapper stays the parent of the server, and the server ignores the end of its stdin.
    const wrapper = win
      ? { command: 'cmd', args: ['/c', 'node', PID_SERVER, '--ignore-eof'] }
      : { command: 'sh', args: ['-c', 'node "$0" --ignore-eof; true', PID_SERVER] }
    const config: StdioServer = { kind: 'stdio', command: wrapper.command, args: wrapper.args, env: {} }
    const id = JSON.stringify([config.command, config.args])
    const { store } = memoryStore([[id, { at: 1, tools: [{ name: 'pid', inputSchema: { type: 'object' } }] }]])
    const d = connectAll(new Map<ServerKey, ServerConfig>([[KEY, config]]), '0', () => {}, {
      lazy: { bridges: new Set([KEY]), idleMs: 400, cache: store },
    })
    opened.push(d)
    await d.settled
    const pid = await pidOf(d, 'pid')
    assert.ok(alive(pid))
    await until(() => d.states()[0]?.status === 'asleep', 'the idle stop')
    await until(() => !alive(pid), 'the end of the grandchild', 10_000)
  })
})

describe('the doctor line', () => {
  const config = (env: Record<string, string> = {}) => {
    const parsed = parseConfig(
      JSON.stringify({
        mcpServers: {
          'claude-code': { command: 'claude', args: ['mcp', 'serve', '--token', 'sekret-arg'] },
          opted: { command: 'node', args: ['/opt/private/x.js'], env: { TOKEN: 'sekret-env' }, lazy: true },
          plain: { command: 'node', args: ['y.js'] },
          web: { type: 'http', url: 'https://mcp.example.com/mcp' },
        },
      }),
      env,
      '/usr/bin/node',
      'linux',
    )
    assert.ok(parsed.ok)
    return parsed.config
  }

  test('one line for each lazy server, cached or not, with no argument, env value or path', () => {
    const found = lazyFindings(config(), key => (key === 'claude-code' ? 12 : undefined))
    assert.deepEqual(
      found.map(f => f.detail),
      [
        'claude-code: starts on first use and stops after 10 min idle, tool list cached (12 tools)',
        'opted: starts on first use and stops after 10 min idle, tool list not cached yet (starts once at the next session)',
      ],
    )
    for (const secret of ['sekret-arg', 'sekret-env', '/opt/private'])
      assert.ok(!JSON.stringify(found).includes(secret), secret)
  })

  test('with TOOLSCRIPT_LAZY=0 one line says that every server starts with the session', () => {
    assert.deepEqual(
      lazyFindings(config({ TOOLSCRIPT_LAZY: '0' }), () => 3).map(f => f.detail),
      ['lazy start is off (TOOLSCRIPT_LAZY=0): every server starts with the session'],
    )
  })
})

describe('the cache file on disk', () => {
  test('shutdown waits for the last queued list even when the client closes before the first save', async () => {
    const home = fs.mkdtempSync(path.join(DIR, 'home-'))
    const order: string[] = []
    const save = (key: string) =>
      saveToolsEntry(home, key.repeat(64), [{ name: key }], () => {}).then(() => order.push(key))
    await Promise.all([save('a'), save('b'), flushToolsCache().then(() => order.push('exit'))])
    assert.deepEqual(order, ['a', 'b', 'exit'])
    assert.equal((await loadToolsCache(home, () => {})).size, 2)
  })

  test('two saves at once keep both entries, and the file is 0600-written under the learned folder', async () => {
    const home = fs.mkdtempSync(path.join(DIR, 'home-'))
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    await Promise.all([
      saveToolsEntry(home, a, [{ name: 'one' }], () => {}),
      saveToolsEntry(home, b, [{ name: 'two' }], () => {}),
    ])
    const cache = await loadToolsCache(home, () => {})
    assert.deepEqual([...cache.keys()].sort(), [a, b])
    assert.deepEqual(cache.get(b)!.tools, [{ name: 'two' }])
    assert.ok(fs.existsSync(path.join(home, '.toolscript-mcp', 'learned', 'tools.json')))
  })

  test('a hostile file on disk loads as no cache with one log line that holds no content', async () => {
    const home = fs.mkdtempSync(path.join(DIR, 'home-'))
    const folder = path.join(home, '.toolscript-mcp', 'learned')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'tools.json'), '{"version":1,"entries":{"x":SECRET-TOKEN')
    const lines: string[] = []
    const cache = await loadToolsCache(home, line => lines.push(line))
    assert.equal(cache.size, 0)
    assert.deepEqual(lines, ['the tool cache was not loaded: the file is not JSON'])
    // A save after it logs nothing more, and replaces the file.
    await saveToolsEntry(home, 'a'.repeat(64), [{ name: 'one' }], line => lines.push(line))
    assert.equal(lines.length, 1)
    assert.deepEqual([...(await loadToolsCache(home, () => {})).keys()], ['a'.repeat(64)])
  })
})
