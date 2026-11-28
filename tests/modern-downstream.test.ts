// The 2026-07-28 protocol downstream, for direct and lazy stdio links and HTTP links (issue #154, PR 10): with `auto` the host
// probes with server/discover, speaks the new protocol to a server that answers, and ends on the old protocol, with the bytes of
// 1.0.5, for every old server kind. The peers are the raw JSON-RPC fakes of C0 (tests/modern-server.mjs, tests/modern-http.mjs).

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Protocol, ServerConfig, ServerKey } from '../src/core/config.ts'
import type { CachedList } from '../src/core/lazy.ts'
import { ChildTransport } from '../src/host/childtransport.ts'
import { connectAll, type ConnectOptions, type Downstream, type ToolsStore } from '../src/host/downstream.ts'
import { storeFile } from '../src/host/oauth.ts'
import { signRequest } from '../src/host/sigv4.ts'
import { startHttp } from './modern-http.mjs'
import { HTTP_KINDS, STDIO_KINDS, stdioArgs } from './modern-core.mjs'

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
ChildTransport.prototype.start = function () {
  ids.set(this, starts.length)
  starts.push(starts.length)
  return start.call(this)
}
ChildTransport.prototype.send = function (message, ...rest) {
  sent.push({ child: ids.get(this) ?? -1, message: message as { method?: string } })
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
          const { downstream } = await open(
            new Map([[KEY, server]]),
            flag,
            link === 'lazy' ? { lazy: { bridges: new Set(), idleMs: 60_000, cache: memoryStore() } } : {},
          )
          const want = stdioOutcome(kind, flag)
          const state = stateOf(downstream)
          if (want.protocol === 'failed') {
            assert.equal(state.status, 'failed')
          } else {
            assert.equal(state.status, 'connected', JSON.stringify(state))
            assert.equal(state.status === 'connected' && state.protocol, want.protocol)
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
        } else if (REFUSED.includes(kind)) {
          assert.equal(got.status, 'failed', JSON.stringify(got))
          // The reason on auto is the reason on legacy, byte for byte (the hang ends on a clock, so it is not compared).
          if (flag === 'auto' && kind !== 'probe-hang')
            assert.equal(got.reason, (await reasonOf(kind, 'legacy')).reason)
        } else {
          assert.equal(got.status, 'connected', JSON.stringify(got))
          assert.equal(got.protocol, 'legacy')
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
        assert.equal(state.status === 'connected' && state.protocol, kind === 'modern' ? 'modern' : 'legacy')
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
