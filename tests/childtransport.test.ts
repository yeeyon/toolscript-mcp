import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChildTransport, HURRY_WAIT_MS, TERM_WAIT_MS, appendPastCut } from '../src/host/childtransport.ts'
import { FrameReader } from '../src/core/codec.ts'

const CHILD = path.join(import.meta.dirname, 'sigterm-child.mjs')
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-childtransport-'))
after(() => fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5 }))

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('the stop of a child that ignores EOF', () => {
  // Windows has no SIGTERM: its tree ends at once, and the e2e test of lazy start covers it.
  test(
    'outside Windows the group gets SIGTERM first, so the child cleans up, and the stop is well inside 2 s',
    {
      skip: process.platform === 'win32',
    },
    async () => {
      const marker = path.join(DIR, 'marker')
      const transport = new ChildTransport({ command: process.execPath, args: [CHILD, marker], env: {} })
      await transport.start()
      for (let i = 0; i < 200 && !fs.existsSync(`${marker}.started`); i++) await sleep(25)
      const pid = Number(fs.readFileSync(`${marker}.started`, 'utf8'))
      assert.ok(alive(pid))
      transport.hurry()
      const began = Date.now()
      await transport.close()
      const ms = Date.now() - began
      console.error(`stop ms: ${ms}`)
      assert.equal(fs.readFileSync(marker, 'utf8'), 'cleaned up', 'the SIGTERM handler ran')
      assert.ok(!alive(pid), 'the child is gone')
      assert.ok(ms < 1500, `the stop took ${ms} ms (hurry ${HURRY_WAIT_MS} + term ${TERM_WAIT_MS})`)
    },
  )
})

const NOISY = path.join(import.meta.dirname, 'noisy-server.mjs')

/** A started transport to tests/noisy-server.mjs, with what it delivered, what it called noise, and whether it closed. */
const noisy = async (mode: string) => {
  const transport = new ChildTransport({ command: process.execPath, args: [NOISY, mode], env: {} })
  const ids: unknown[] = []
  const noise: string[] = []
  let arrived = () => {}
  let closed = false
  transport.onmessage = message => {
    ids.push('id' in message ? message.id : undefined)
    arrived()
  }
  transport.onnoise = line => void noise.push(line)
  const gone = new Promise<void>(resolve => (transport.onclose = () => void ((closed = true), resolve())))
  await transport.start()
  const until = async (count: number) => {
    while (ids.length < count && !closed) await Promise.race([new Promise<void>(r => (arrived = r)), gone])
  }
  const ping = (id: number) => transport.send({ jsonrpc: '2.0', id, method: 'ping' })
  return { transport, ids, noise, until, ping, gone, closed: () => closed }
}

describe('a line on stdout that is no MCP message', () => {
  test('is skipped, and the messages before and after it in the same chunk arrive in order', async () => {
    const { transport, ids, noise, until, ping, closed } = await noisy('noise')
    await ping(1)
    await until(1)
    await ping(2)
    await until(2)
    assert.deepEqual(ids, [1, 2])
    assert.equal(closed(), false)
    // An empty line says nothing, so it is no noise to report.
    assert.deepEqual(noise, [
      '> fake@1.0.0 start',
      '{"level":"info","msg":"listening"}',
      'ready',
      'debug: handling ping',
      'debug: handling ping',
    ])
    assert.equal(transport.noisy, true)
    await transport.close()
  })

  test('a message split over two chunks arrives whole', async () => {
    const { transport, ids, noise, until, ping } = await noisy('split')
    await ping(1)
    await until(1)
    assert.deepEqual(ids, [1])
    await ping(2)
    await until(2)
    assert.deepEqual(ids, [1, 2])
    assert.deepEqual(noise, [])
    await transport.close()
  })

  test('a line over the 10 MB cap still ends the child', async () => {
    const { gone, closed, ids } = await noisy('flood')
    await gone
    assert.equal(closed(), true)
    assert.deepEqual(ids, [])
  })
})

describe('a reply over the cap', () => {
  test('answers each open request with the reason, closes, and hands no part of the reply on', async () => {
    const { transport, ping, gone, closed, noise } = await noisy('long')
    const got: unknown[] = []
    transport.onmessage = message => void got.push({ message, closed: closed() })
    await ping(1)
    await gone
    const error = {
      code: -32000,
      message: 'a reply of the server was too large: over 10 MiB. The connection closed. Ask for less data',
    }
    assert.deepEqual(got, [{ message: { jsonrpc: '2.0', id: 1, error }, closed: false }])
    assert.deepEqual(
      noise.map(line => line.length),
      [],
    )
  })
})

describe('the calls beside a reply over the cap', () => {
  const error = {
    code: -32000,
    message: 'a reply of the server was too large: over 10 MiB. The connection closed. Ask for less data',
  }
  const collect = async (mode: string) => {
    const server = await noisy(mode)
    const got: unknown[] = []
    server.transport.onmessage = message => void got.push(message)
    const call = (id: number, method: string) => server.transport.send({ jsonrpc: '2.0', id, method })
    return { ...server, got, call }
  }

  test('a good answer that comes while the child stops is delivered, and each call gets one answer', async () => {
    const { call, gone, got, noise } = await collect('pair')
    await call(1, 'slow')
    await call(2, 'big')
    await gone
    assert.deepEqual(got, [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, error },
    ])
    assert.deepEqual(noise, [])
  })

  test('a child that exits in the middle of the cut line leaves the reason and no part of the reply', async () => {
    const { call, gone, got, noise } = await collect('halfway')
    await call(1, 'big')
    await gone
    assert.deepEqual(got, [{ jsonrpc: '2.0', id: 1, error }])
    assert.deepEqual(noise, [])
  })
})

describe('the drop of a line over the cap', () => {
  /** The chunks through a reader of 16 bytes: the lines that it gave, and the times that the cap was passed. */
  const feed = (...chunks: string[]) => {
    const reader = new FrameReader<string>(
      line => line,
      b => Buffer.from(b).toString(),
      16,
    )
    const lines: string[] = []
    let cut = false
    let overflows = 0
    for (const chunk of chunks) {
      cut = appendPastCut(reader, Buffer.from(chunk), cut, () => overflows++)
      for (let line = reader.read(); line !== null; line = reader.read()) lines.push(line)
    }
    return { lines, overflows, cut }
  }
  const over = 'x'.repeat(12)

  test('the chunk that passes the cap holds the end of the cut line and a whole line after it', () => {
    assert.deepEqual(feed(over, 'xxxx\nxx\ngood\n'), { lines: ['xx', 'good'], overflows: 1, cut: false })
  })

  test('the end of the cut line and the next line come in later chunks, the next line split', () => {
    assert.deepEqual(feed(over, 'xxxxx', 'xxx', 'x\ngo', 'od\n'), { lines: ['good'], overflows: 1, cut: false })
  })

  test('the newline of the cut line is the last byte of a chunk', () => {
    assert.deepEqual(feed(over, 'xxxx\n', 'good\n'), { lines: ['good'], overflows: 1, cut: false })
    assert.deepEqual(feed(over, 'xxxxx', 'x\n', 'good\n'), { lines: ['good'], overflows: 1, cut: false })
  })

  test('a second line over the cap is dropped too', () => {
    const got = feed(over, 'xxxxx', `\n${over}`, 'yyyyy', 'y\ngood\n')
    assert.deepEqual(got, { lines: ['good'], overflows: 2, cut: false })
  })

  test('a cut line with no end gives no line', () => {
    assert.deepEqual(feed(over, 'xxxxx', 'xxx'), { lines: [], overflows: 1, cut: true })
  })
})

describe('a send that cannot be written', () => {
  const big = (size: number) => ({ jsonrpc: '2.0' as const, method: 'x', params: { p: 'a'.repeat(size) } })

  test('a server that dies while it reads gives the closed connection, as part of the message was sent', async () => {
    const { transport, gone } = await noisy('dies')
    await assert.rejects(transport.send(big(8 * 1024 * 1024)), { message: 'Connection closed' })
    await gone
    await assert.rejects(transport.send(big(1)), { message: 'Not connected' })
  })

  test('many sends that wait at one time add no listener of their own', async () => {
    const { transport } = await noisy('noise')
    const warnings: string[] = []
    const onWarning = (w: Error) => void warnings.push(w.message)
    process.on('warning', onWarning)
    try {
      await Promise.all(Array.from({ length: 12 }, () => transport.send(big(300 * 1024))))
      await new Promise(r => setImmediate(r))
      assert.deepEqual(warnings, [])
    } finally {
      process.off('warning', onWarning)
      await transport.close()
    }
  })

  test('rejects while the child stops, before the child is gone', async () => {
    const { transport, ping } = await noisy('deaf')
    transport.hurry()
    const closing = transport.close()
    const first = await Promise.race([
      ping(1).then(
        () => 'sent',
        () => 'rejected',
      ),
      closing.then(() => 'the child was gone first'),
    ])
    assert.equal(first, 'rejected')
    await closing
  })

  test('that waits for a child that reads nothing rejects when the transport closes', async () => {
    const { transport } = await noisy('deaf')
    const sending = transport.send({ jsonrpc: '2.0', method: 'x', params: { p: 'a'.repeat(8 * 1024 * 1024) } }).then(
      () => 'sent',
      () => 'rejected',
    )
    transport.hurry()
    await transport.close()
    assert.equal(await sending, 'rejected')
  })
})
