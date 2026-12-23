// The pool of `serverFetch`: a socket to an HTTPS server stays open past the 4 s of fetch's own pool. Every proof is a
// count of sockets and requests at a local server, never a time. The local server speaks `http:`, so the socket tests
// name it for the long pool by the second argument.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { serverFetch } from '../src/host/downstream.ts'

const servers: http.Server[] = []
after(() => {
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
})

type Seen = { path: string; socket: Socket }

/** A server that holds idle sockets and sends no `Keep-Alive` header: Node adds none when the answer sets `Connection`. */
const listen = async (answer?: (req: Seen, res: http.ServerResponse, seen: readonly Seen[]) => void) => {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const entry = { path: req.url ?? '', socket: req.socket }
    seen.push(entry)
    req.resume().on('end', () => {
      res.setHeader('connection', 'keep-alive')
      if (answer) answer(entry, res, seen)
      else res.end('ok')
    })
  })
  server.keepAliveTimeout = 120_000
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return { url, seen, sockets: () => new Set(seen.map(entry => entry.socket)).size }
}

const serverOf = (url: string) => ({ kind: 'http', url, headers: {} }) as Parameters<typeof serverFetch>[0]
const fetchOf = (url: string) => serverFetch(serverOf(url), () => true)
const post = async (fetchFn: ReturnType<typeof fetchOf>, url: string) =>
  (await fetchFn(url, { method: 'POST', body: '{}' })).text()

const symbol = Symbol.for('undici.globalDispatcher.1')
type Dispatcher = { dispatch: (...args: unknown[]) => boolean }
const globals = globalThis as unknown as Record<symbol, Dispatcher>

/** A socket is free a moment after its answer was read: a request at once can open a second one. */
const idle = () => sleep(100)

// First in the file: a pool that was made once stays.
test('with no Agent class to copy, a request runs on the pool of fetch, with no error', async () => {
  const { url } = await listen()
  new Headers()
  const own = globals[symbol]!
  let dispatched = 0
  const count = (...args: unknown[]) => {
    dispatched++
    return own.dispatch(...args)
  }
  class Agent {
    dispatch = count
    constructor(options?: object) {
      if (options) throw new Error('not this class')
    }
  }
  try {
    for (const other of [{ dispatch: count }, new Agent()]) {
      globals[symbol] = other
      assert.equal(await post(fetchOf(url), url), 'ok')
    }
  } finally {
    globals[symbol] = own
  }
  assert.equal(dispatched, 2)
})

test('an https: request takes the long pool, an http: one the pool of fetch', async () => {
  const real = globalThis.fetch
  const pools: unknown[] = []
  globalThis.fetch = async (_url, init) => {
    pools.push(init?.dispatcher)
    return new Response()
  }
  try {
    for (const url of ['http://127.0.0.1/mcp', 'https://example.invalid/mcp']) await serverFetch(serverOf(url))(url)
  } finally {
    globalThis.fetch = real
  }
  assert.equal(pools[0], undefined)
  assert.ok(pools[1])
})

test('a socket is used again after more than 4 s idle', async () => {
  const kept = await listen()
  const plain = await listen()
  const fetchFn = fetchOf(kept.url)
  const both = () => Promise.all([post(fetchFn, kept.url), fetch(plain.url, { method: 'POST' }).then(r => r.text())])
  await both()
  await sleep(5_000)
  await both()
  assert.equal(kept.seen.length, 2)
  assert.equal(kept.sockets(), 1)
  assert.equal(plain.sockets(), 2, 'the pool of fetch dropped its socket, so the 5 s proves something')
})

test('a server that closes an idle socket with no notice costs no request', async () => {
  const server = await listen((req, res) => {
    res.end('ok', () => setTimeout(() => req.socket.destroy(), 100))
  })
  const fetchFn = fetchOf(server.url)
  await post(fetchFn, server.url)
  await sleep(500)
  assert.equal(await post(fetchFn, server.url), 'ok')
  assert.equal(server.seen.length, 2)
  assert.equal(server.sockets(), 2)
})

test('a socket that closes under a request fails the call, and the request is not sent again', async () => {
  const server = await listen((req, res, seen) => {
    if (seen.length === 2) req.socket.destroy()
    else res.end('ok')
  })
  const fetchFn = fetchOf(server.url)
  await post(fetchFn, server.url)
  await idle()
  await assert.rejects(post(fetchFn, server.url), { name: 'TypeError', message: 'fetch failed' })
  assert.equal(server.seen.length, 2)
  assert.equal(server.sockets(), 1)
})

test('the Keep-Alive hint of a server still wins', async () => {
  const server = await listen((_req, res) => {
    res.setHeader('keep-alive', 'timeout=1')
    res.end('ok')
  })
  const fetchFn = fetchOf(server.url)
  await post(fetchFn, server.url)
  await idle()
  await post(fetchFn, server.url)
  assert.equal(server.sockets(), 2)
})

test('a redirect is followed on the kept pool', async () => {
  const server = await listen((req, res) => {
    if (req.path === '/mcp') res.writeHead(307, { location: '/moved' }).end()
    else res.end('ok')
  })
  assert.equal(await post(fetchOf(server.url), server.url), 'ok')
  assert.deepEqual(
    server.seen.map(entry => entry.path),
    ['/mcp', '/moved'],
  )
})

test('an idle socket does not keep the process alive', async () => {
  const server = await listen()
  // The unref'd timer fires only when something else holds the process for 20 s, which the 30 s of the pool would.
  const program = `
    const { serverFetch } = await import(process.argv[1])
    const url = process.argv[2]
    const response = await serverFetch({ kind: 'http', url, headers: {} }, () => true)(url, { method: 'POST' })
    process.stdout.write(await response.text())
    setTimeout(() => process.stdout.write(' held'), 20_000).unref()
  `
  const module = new URL('../src/host/downstream.ts', import.meta.url).href
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', program, module, server.url],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] },
  )
  let out = ''
  child.stdout.on('data', chunk => (out += chunk))
  const code = await new Promise(resolve => child.on('close', resolve))
  assert.equal(code, 0)
  assert.equal(out, 'ok')
})
