// The first `search_tools` of a 2026-07-28 connection lists the built-in Workspace. On a modern connection the roots settle only in the
// retry of the first served call, which in a real session comes later than the first wait of the downstream (FIRST_WAIT_MS). The search
// then used to read the states before the bind and the in-memory connect ran, and said "workspace: still connecting". Each case here
// wires the host as main.ts does (roots, bind, downstream, host, `serveBoth`) with a raw peer, and passes the first wait by awaiting
// `downstream.settled` with a small `firstWaitMs`.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseConfig } from '../src/core/config.ts'
import { connectAll, type Downstream } from '../src/host/downstream.ts'
import { createHost } from '../src/host/server.ts'
import { serveBoth } from '../src/host/serve.ts'
import { bindStep, bindWorkspace, linkOf } from '../src/host/workspace/bind.ts'
import { createRoots } from '../src/host/workspace/roots.ts'
import { NO_WORKSPACE_LINE } from '../src/host/workspace/rootsround.ts'

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-ws-first-')))
const closers: (() => Promise<void> | void)[] = []
after(async () => {
  for (const close of closers.reverse()) await close()
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 })
})

const MODERN = '2026-07-28'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
type Msg = { id?: number | string; method?: string; params?: any; result?: any; error?: any }

const rawPair = () => {
  const inbox: Msg[] = []
  const wire = (m: unknown): Msg => JSON.parse(JSON.stringify(m))
  const server: any = {
    start: async () => {},
    send: async (m: unknown) => void inbox.push(wire(m)),
    close: async () => void server.onclose?.(),
  }
  let next = 1
  const request = async (method: string, params?: unknown): Promise<Msg> => {
    const id = next++
    queueMicrotask(() => server.onmessage?.({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) }))
    for (let waited = 0; waited <= 30_000; waited += 5) {
      const i = inbox.findIndex(m => m.id === id && m.method === undefined)
      if (i >= 0) return inbox.splice(i, 1)[0]!
      await sleep(5)
    }
    throw new Error(`no answer to ${method}`)
  }
  const notify = (method: string) =>
    queueMicrotask(() => server.onmessage?.({ jsonrpc: '2.0', method, params: wire({}) }))
  return { server, request, notify }
}

const textOf = (m: Msg): string => (m.result?.content ?? []).map((c: any) => c.text ?? '').join('\n')
const uri = (dir: string): string => pathToFileURL(dir).href

type Options = {
  /** Servers other than the Workspace. */
  readonly servers?: Record<string, unknown>
  /** The bind waits for `release()` before its first step, as a slow file system call would hold it. */
  readonly hold?: boolean
  /** The step of the bind fails with this reason once it is released. */
  readonly fail?: string
  /** The bound on the wait for a Workspace attempt that is still connecting. */
  readonly workspaceWaitMs?: number
}

/** A host as main.ts wires it, on a raw pair. The project folder holds `readme.txt`. */
const start = async (options: Options = {}) => {
  const project = fs.mkdtempSync(path.join(ROOT, 'project-'))
  fs.mkdirSync(path.join(project, 'app'))
  fs.writeFileSync(path.join(project, 'readme.txt'), 'hello')
  const home = fs.mkdtempSync(path.join(ROOT, 'home-'))
  const file = path.join(fs.mkdtempSync(path.join(ROOT, 'c-')), 'config.json')
  const text = JSON.stringify({ mcpServers: options.servers ?? {}, workspace: { roots: [{ path: project }] } })
  fs.writeFileSync(file, text)
  // The era is set here, not taken from the shell that runs the test: the hung server of case 6 is probed on auto.
  const parsed = parseConfig(text, { ...process.env, TOOLSCRIPT_PROTOCOL: 'auto' }, process.execPath, process.platform)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n'))
  const { config } = parsed
  const logs: string[] = []
  const log = (line: string) => void logs.push(line)
  const roots = createRoots({ log })
  let release!: () => void
  const gate = options.hold === true || options.fail !== undefined ? new Promise<void>(r => (release = r)) : undefined
  const real0 = bindStep({ workspace: config.workspace!, start: project, home, configFile: file })
  const step =
    gate === undefined
      ? real0
      : gate.then(async () =>
          options.fail !== undefined ? ({ ok: false, reason: options.fail } as const) : await real0,
        )
  const workspace = (async () =>
    bindWorkspace({
      workspace: config.workspace!,
      start: project,
      home,
      configFile: file,
      log,
      clientRoots: roots.read,
      step: await step,
    }))()
  const real = connectAll(config.servers, '0', log, { firstWaitMs: 100, workspace: workspace.then(linkOf) })
  const calls: { keys: readonly string[]; waitMs: number | undefined }[] = []
  const downstream: Downstream = {
    ...real,
    settledFor: (keys: readonly any[], waitMs?: number) => {
      calls.push({ keys, waitMs })
      return real.settledFor(keys, waitMs)
    },
  }
  const host = createHost(downstream, config, file, '0.0.0', log, undefined, false, {
    roots,
    ...(options.workspaceWaitMs !== undefined && { workspaceWaitMs: options.workspaceWaitMs }),
  })
  const pair = rawPair()
  const handle = serveBoth(host, {
    transport: pair.server,
    log: () => {},
    attachRoots: instance => roots.attach(instance),
  })
  // The timers of the host are unref'd (a real process is held by stdin): this one keeps the test process alive.
  const alive = setInterval(() => {}, 1000)
  closers.push(async () => {
    clearInterval(alive)
    roots.close()
    await handle.close()
    await host.stopRuns()
    await real.close()
    const w = await workspace
    if (w.ok) await w.bound.provider.close()
  })
  // The first wait of the downstream is over before the first call, as in a session where the model takes its time.
  await real.settled
  return {
    release: () => release?.(),
    project,
    request: pair.request,
    notify: pair.notify,
    logs,
    calls,
    workspace,
    real,
  }
}

const CAPS = { roots: { listChanged: true }, elicitation: { form: {}, url: {} } }
const meta = (caps: object = CAPS) => ({
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': caps,
})
type Peer = Awaited<ReturnType<typeof start>>
const modernCall = (s: Peer, name: string, args: object, extra: object = {}, caps?: object) =>
  s.request('tools/call', { name, arguments: args, _meta: meta(caps), ...extra })
const search = (s: Peer, extra: object = {}, caps?: object) => modernCall(s, 'search_tools', { query: '' }, extra, caps)
const runCode = (s: Peer, code: string, extra: object = {}, caps?: object) =>
  modernCall(s, 'run_code', { code }, extra, caps)
const roundOf = (first: Msg) => {
  assert.equal(first.result?.resultType, 'input_required', JSON.stringify(first).slice(0, 400))
  return first.result.requestState as string
}
const retry = (state: string, roots: unknown) => ({
  requestState: state,
  inputResponses: { roots: { roots } },
})
/** Opens the modern connection as Claude Code does: a probe first. */
const open = async (s: Peer, caps: object = CAPS) => {
  const probe = await s.request('server/discover', { _meta: meta(caps) })
  assert.ok(probe.result, JSON.stringify(probe))
}

const LIST = 'return await call("mcp__workspace__list", { path: "." })'
const BUILT = 'const name = ["mcp__work", "space__list"].join(""); return await call(name, { path: "." })'

describe('the first search of a modern connection, after the first wait', () => {
  test('case 1: a search that is asked, then retried with a root inside the bound root, lists the Workspace', async () => {
    const s = await start()
    await open(s)
    const state = roundOf(await search(s))
    const found = textOf(await search(s, retry(state, [{ uri: uri(s.project) }])))
    assert.match(found, /workspace: 6 tools: diff, list/)
    assert.doesNotMatch(found, /workspace: still connecting/)
  })

  test('case 2: run_code first lists the folder by a literal name and by a built one, and a search then lists the Workspace', async () => {
    const s = await start()
    await open(s)
    const state = roundOf(await runCode(s, LIST))
    const listed = textOf(await runCode(s, LIST, retry(state, [{ uri: uri(s.project) }])))
    assert.match(listed, /readme\.txt/)
    assert.match(textOf(await runCode(s, BUILT)), /readme\.txt/)
    const found = textOf(await search(s))
    assert.match(found, /workspace: 6 tools: diff, list/)
    assert.doesNotMatch(found, /still connecting/)
  })

  test('case 3: no roots declared lists the Workspace; no usable roots entry, or no retry: the settled reason', async () => {
    // No roots capability: never asked, and the bound root is used.
    const none = await start()
    await open(none, {})
    const text = textOf(await search(none, {}, {}))
    assert.match(text, /workspace: 6 tools: diff, list/)
    assert.doesNotMatch(text, /still connecting/)
    // A retry with an answer of no usable shape.
    const bad = await start()
    await open(bad)
    const state = roundOf(await search(bad))
    const badText = textOf(await search(bad, { requestState: state, inputResponses: { roots: { nope: 1 } } }))
    assert.doesNotMatch(badText, /still connecting/)
    assert.doesNotMatch(badText, /workspace: 6 tools: diff, list/)
    // A client that never retries: the first call is asked, the second, and the third goes on with no Workspace.
    const never = await start()
    await open(never)
    roundOf(await search(never))
    roundOf(await search(never))
    const third = textOf(await search(never))
    assert.doesNotMatch(third, /still connecting/)
    assert.doesNotMatch(third, /workspace: 6 tools: diff, list/)
  })

  test('case 4: a bind that fails after the roots settled shows the reason of the bind', async () => {
    const s = await start({ fail: 'the root cannot be opened (test)' })
    await open(s)
    const state = roundOf(await search(s))
    s.release()
    const found = textOf(await search(s, retry(state, [{ uri: uri(s.project) }])))
    assert.doesNotMatch(found, /still connecting/)
    assert.doesNotMatch(found, /workspace: 6 tools: diff, list/)
    assert.match(found, /workspace: the root cannot be opened \(test\)/)
  })

  test('case 5: a held bind is waited for at most the bound, once for the process, counted from the settle of the roots', async () => {
    const s = await start({ hold: true, workspaceWaitMs: 150 })
    try {
      await open(s)
      const state = roundOf(await search(s))
      const first = textOf(await search(s, retry(state, [{ uri: uri(s.project) }])))
      assert.match(first, /workspace: still connecting/, 'the bind is still held, so the bound ended the wait')
      assert.deepEqual(
        s.calls.map(c => [...c.keys, c.waitMs]),
        [['workspace', 150]],
        'one wait, with the injected bound',
      )
      assert.match(textOf(await search(s)), /workspace: still connecting/)
      assert.equal(s.calls.length, 1, 'a later search never waits for the attempt that still hangs')
    } finally {
      s.release()
    }
  })

  test('case 5: two searches in flight during a held bind both wait for it, with one wait', async () => {
    const s = await start({ hold: true, workspaceWaitMs: 600_000 })
    await open(s)
    const state = roundOf(await search(s))
    const a = search(s, retry(state, [{ uri: uri(s.project) }]))
    const b = search(s)
    while (s.calls.length === 0) await sleep(5)
    s.release()
    for (const found of [textOf(await a), textOf(await b)]) {
      assert.match(found, /workspace: 6 tools: diff, list/)
      assert.doesNotMatch(found, /still connecting/)
    }
    assert.equal(s.calls.length, 1, 'the second search awaited the same wait, and started none')
  })

  test('case 5: a bind released inside the bound is waited for, and the search lists the Workspace', async () => {
    // A bound that the test never reaches: only the release of the bind can end the wait.
    const s = await start({ hold: true, workspaceWaitMs: 600_000 })
    await open(s)
    const state = roundOf(await search(s))
    const found = search(s, retry(state, [{ uri: uri(s.project) }]))
    // The search is in its wait once it asked for the Workspace attempt.
    while (s.calls.length === 0) await sleep(5)
    s.release()
    const text = textOf(await found)
    assert.match(text, /workspace: 6 tools: diff, list/)
    assert.doesNotMatch(text, /still connecting/)
  })

  test('case 6: a server that hangs is never waited for after the first wait', async () => {
    const hang = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1e6)'] }
    const s = await start({ servers: { hang } })
    await open(s)
    const state = roundOf(await search(s))
    const found = textOf(await search(s, retry(state, [{ uri: uri(s.project) }])))
    assert.match(found, /workspace: 6 tools: diff, list/)
    assert.match(found, /hang: still connecting/)
    assert.ok(s.calls.length > 0, 'the Workspace attempt was waited for')
    assert.ok(
      s.calls.every(c => c.keys.length === 1 && c.keys[0] === 'workspace'),
      'only the Workspace attempt is ever waited for: the hung server is not',
    )
  })
})

describe('a legacy connection gets no new wait', () => {
  test('a search after the first wait never calls settledFor', async () => {
    const s = await start()
    const init = await s.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'raw', version: '0' },
    })
    assert.ok(init.result, JSON.stringify(init))
    s.notify('notifications/initialized')
    const out = await s.request('tools/call', { name: 'search_tools', arguments: { query: '' } })
    assert.ok(out.result, JSON.stringify(out))
    assert.deepEqual(s.calls, [])
  })
})
