// The real broker, spawned from dist/host/broker.js by the host code, on a temp HOME with a short idle time. Run
// `npm run build` first, then:
//
//   node --experimental-strip-types tests/broker.integration.ts

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client, getDefaultEnvironment } from './sdk.mjs'
import { brokerFolder } from '../src/core/paths.ts'
import { BrokerError, BrokerTransport, openLink } from '../src/host/brokerlink.ts'
import { endpointFor, loadKey } from '../src/host/brokerwire.ts'
import type { Entry } from '../src/core/broker.ts'
import { alive, privateBytes, SERVER, serverEntry, staleSocket, text, until } from './broker-rig.ts'
import { rawLink, type Raw } from './broker-raw.ts'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BROKER = path.join(ROOT, 'dist', 'host', 'broker.js')
assert.ok(fs.existsSync(BROKER), 'run `npm run build` first')

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-broker-int-')))
// The spawned broker finds its folder through os.homedir(), so it reads the environment of this process.
const saved = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  IDLE: process.env.TOOLSCRIPT_BROKER_IDLE_MS,
}
const IDLE_MS = 1500
process.env.TOOLSCRIPT_BROKER_IDLE_MS = String(IDLE_MS)

const clients: Client[] = []
const homes: string[] = []
/** A new HOME for one test: every test gets its own key, so its own broker. */
const newHome = (): string => {
  const home = fs.mkdtempSync(path.join(root, 'h-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  homes.push(home)
  return home
}
after(async () => {
  for (const c of clients) await c.close().catch(() => {})
  for (const home of homes) for (const pid of brokerPids(home)) if (alive(pid)) process.kill(pid)
  await new Promise(r => setTimeout(r, 300))
  Object.assign(process.env, { HOME: saved.HOME, USERPROFILE: saved.USERPROFILE })
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const logOf = (home: string): string => {
  try {
    return fs.readFileSync(`${brokerFolder(home)}/broker.log`, 'utf8')
  } catch {
    return ''
  }
}
const brokerPids = (home: string): number[] => [...logOf(home).matchAll(/start pid (\d+)/g)].map(m => Number(m[1]))
const listens = (home: string): number => (logOf(home).match(/ listen$/gm) ?? []).length

const connect = async (home: string, entry = serverEntry(root), file = BROKER): Promise<Client> => {
  const client = new Client({ name: 'test', version: '0' })
  clients.push(client)
  await client.connect(new BrokerTransport({ home, brokerFile: file, entry }))
  return client
}

describe('a real broker', () => {
  test('six starts at once give one broker and one child, and all six links work', async () => {
    const home = newHome()
    const six = await Promise.all([0, 1, 2, 3, 4, 5].map(() => connect(home)))
    const pids = await Promise.all(six.map(c => text(c, 'pid')))
    assert.equal(new Set(pids).size, 1, 'one child')
    assert.equal(listens(home), 1, 'one broker')
    assert.equal(brokerPids(home).length, 1)
    assert.ok(alive(Number(pids[0])))
  })

  test(
    'six starts at once against a stale socket file give one broker and one child',
    { skip: process.platform === 'win32' && 'pipes vanish with their process' },
    async () => {
      const home = newHome()
      const id = crypto.createHash('sha256').update(fs.readFileSync(BROKER)).digest('hex')
      const endpoint = endpointFor(home, loadKey(home), id)
      await staleSocket(endpoint)
      const six = await Promise.all([0, 1, 2, 3, 4, 5].map(() => connect(home)))
      const pids = await Promise.all(six.map(c => text(c, 'pid')))
      assert.equal(new Set(pids).size, 1, 'one child')
      assert.equal(listens(home), 1, 'one broker')
    },
  )

  test(
    'a broker that ends while it takes one last connection: the link dials again and a new broker answers',
    { skip: process.platform === 'win32' && 'pipes vanish with their process' },
    async () => {
      const home = newHome()
      const id = crypto.createHash('sha256').update(fs.readFileSync(BROKER)).digest('hex')
      const endpoint = endpointFor(home, loadKey(home), id)
      // What a kill leaves: the first connection is accepted and closed, then the process dies and its file stays.
      const code =
        "const s = require('net').createServer(c => { c.destroy(); process.kill(process.pid, 'SIGKILL') });" +
        "s.listen(process.argv[1], () => process.stdout.write('ready'))"
      const dying = spawn(process.execPath, ['-e', code, endpoint], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      await new Promise(resolve => dying.stdout.once('data', resolve))
      const client = await connect(home)
      assert.ok(Number(await text(client, 'pid')) > 0, 'the new broker answers')
      assert.equal(brokerPids(home).length, 1, 'one broker was started')
    },
  )

  test('idle: the child, then the broker, are gone, with no socket file left', async () => {
    const home = newHome()
    const client = await connect(home)
    const child = Number(await text(client, 'pid'))
    const [broker] = brokerPids(home)
    await client.close()
    await until('the child stops', () => !alive(child), 8000)
    await until('the broker leaves', () => !alive(broker!), 8000)
    if (process.platform !== 'win32')
      assert.ok(
        !fs.existsSync(
          endpointFor(home, loadKey(home), crypto.createHash('sha256').update(fs.readFileSync(BROKER)).digest('hex')),
        ),
      )
    assert.match(logOf(home), / exit$/m)
  })

  test('a killed broker: the links close, the next use starts a new broker, and the old child ends', async () => {
    const home = newHome()
    const client = await connect(home)
    const child = Number(await text(client, 'pid'))
    const closed = new Promise<void>(r => (client.onclose = r))
    process.kill(brokerPids(home)[0]!, 'SIGKILL')
    await closed
    const again = await connect(home)
    assert.notEqual(Number(await text(again, 'pid')), child)
    assert.equal(listens(home), 2)
    await until('the old child ends', () => !alive(child), 8000)
  })

  test('two build ids give two brokers', async () => {
    const home = newHome()
    const other = path.join(root, `broker-${path.basename(home)}.js`)
    fs.writeFileSync(other, `${fs.readFileSync(BROKER, 'utf8')}\n// another build\n`)
    const [a, b] = [await connect(home), await connect(home, serverEntry(root), other)]
    assert.notEqual(await text(a, 'pid'), await text(b, 'pid'))
    assert.equal(listens(home), 2)
    assert.equal(new Set(brokerPids(home)).size, 2)
  })

  test('a child that floods stdout with no newline dies with a reason, and another link keeps working', async () => {
    const home = newHome()
    const other = await connect(home)
    const flooder = await connect(home, serverEntry(root, {}, ['--flooder']))
    const errors: string[] = []
    flooder.onerror = e => errors.push(e.message)
    const flooderPid = Number(await text(flooder, 'pid'))
    const [broker] = brokerPids(home)
    let worst = 0
    let running = true
    const pinger = (async () => {
      while (running) {
        const at = performance.now()
        await text(other, 'pid')
        worst = Math.max(worst, performance.now() - at)
        await new Promise(r => setTimeout(r, 50))
      }
    })()
    const result = await flooder.callTool({ name: 'flood', arguments: {} }, undefined, { timeout: 20_000 }).then(
      () => 'answered',
      (e: Error) => e.message,
    )
    running = false
    await pinger
    assert.match(result, /ended|closed/i)
    assert.ok(worst < 5000, `the other link waited ${Math.round(worst)} ms`)
    assert.equal((await text(other, 'pid')).length > 0, true)
    assert.match(logOf(home), /child [0-9a-f]{8} exit line over the cap/)
    await until('the flooder is gone', () => !alive(flooderPid), 8000)
    assert.ok(alive(broker!), 'the broker lives')
    assert.ok(
      errors.some(m => /longer than 10 MB/.test(m)),
      `the link got the reason: ${errors.join(' | ')}`,
    )
  })

  test('a stderr flood of 1 MB a second for 5 s: another server answers under 1 s, and the broker stays small', async () => {
    const home = newHome()
    const other = await connect(home, serverEntry(root, { ZONE: 'other' }))
    const noisy = await connect(home)
    const [broker] = brokerPids(home)
    let worst = 0
    let running = true
    const pinger = (async () => {
      while (running) {
        const at = performance.now()
        await text(other, 'pid')
        worst = Math.max(worst, performance.now() - at)
        await new Promise(r => setTimeout(r, 100))
      }
    })()
    await noisy.callTool({ name: 'noise', arguments: { ms: 5000, mb: 1 } }, undefined, { timeout: 30_000 })
    running = false
    await pinger
    assert.ok(worst < 1000, `the other server waited ${Math.round(worst)} ms`)
    const size = privateBytes(broker!)
    assert.ok(
      size === undefined || size < 100 * 1024 * 1024,
      `the broker holds ${Math.round((size ?? 0) / 1048576)} MB`,
    )
    assert.ok(!logOf(home).includes('zzzz'), 'no stderr text in the log')
  })

  test('a squatter on the endpoint fails the link, and no child starts in its place', async () => {
    const home = newHome()
    const id = crypto.createHash('sha256').update(fs.readFileSync(BROKER)).digest('hex')
    const endpoint = endpointFor(home, loadKey(home), id)
    const squatter = net.createServer(() => {})
    await new Promise<void>(r => squatter.listen(endpoint, r))
    const marker = path.join(home, 'child-started')
    const entry = serverEntry(root, {}, [], process.execPath)
    const marked = { ...entry, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`] }
    await assert.rejects(openLink({ home, brokerFile: BROKER, entry: marked }), BrokerError)
    await new Promise(r => setTimeout(r, 500))
    squatter.close()
    assert.ok(!fs.existsSync(marker), 'no direct child')
  })

  test('a wrapper server and a server that ignores stdin EOF leave no process after the idle stop', async () => {
    const home = newHome()
    const wrapped =
      process.platform === 'win32'
        ? serverEntry(root, {}, ['--ignore-eof'], 'cmd')
        : serverEntry(root, {}, ['--ignore-eof'], 'sh')
    const entry =
      process.platform === 'win32'
        ? { ...wrapped, args: ['/c', 'node', SERVER, '--ignore-eof'] }
        : { ...wrapped, args: ['-c', `"${process.execPath}" "${SERVER}" --ignore-eof; true`] }
    const client = await connect(home, entry)
    const server = Number(await text(client, 'pid'))
    assert.ok(alive(server))
    await client.close()
    await until('the whole tree ends', () => !alive(server), 10_000)
  })

  // Windows has no SIGTERM handler for a process: there the broker ends by its idle time, tested above.
  test(
    'SIGTERM stops every child first, then the broker ends',
    { skip: process.platform === 'win32' && 'pipes vanish with their process' },
    async () => {
      const home = newHome()
      const client = await connect(home)
      const child = Number(await text(client, 'pid'))
      const [broker] = brokerPids(home)
      process.kill(broker!, 'SIGTERM')
      await until('the child ends', () => !alive(child), 8000)
      await until('the broker ends', () => !alive(broker!), 8000)
    },
  )

  test('a crash writes a line with the class and code of the error, never its message, and the broker exits 1', async () => {
    const home = newHome()
    // Loaded before broker.js: throws once the broker listens, with a path in the message.
    const preload = path.join(home, 'crash.mjs')
    fs.writeFileSync(
      preload,
      [
        "import fs from 'node:fs'",
        "import os from 'node:os'",
        'const file = `${os.homedir()}/.toolscript-mcp/broker/broker.log`',
        'const read = () => { try { return fs.readFileSync(file, "utf8") } catch { return "" } }',
        'const timer = setInterval(() => {',
        '  if (!/ listen$/m.test(read())) return',
        '  clearInterval(timer)',
        '  throw Object.assign(new Error(`message with ${file}`), { code: "EFAKE" })',
        '}, 20)',
      ].join('\n'),
    )
    const broker = spawn(process.execPath, ['--import', pathToFileURL(preload).href, BROKER], {
      stdio: 'ignore',
      windowsHide: true,
    })
    assert.equal(await new Promise(r => broker.on('exit', r)), 1)
    assert.match(logOf(home), / crash Error EFAKE$/m)
    assert.ok(!logOf(home).includes('message with'))
  })

  test('a host that is gone leaves the call of the other host alone and the child up', async () => {
    const home = newHome()
    const [a, b] = [await connect(home), await connect(home)]
    const child = await text(a, 'pid')
    void text(a, 'sleep', { ms: 4000 }).catch(() => {})
    await a.close()
    assert.equal(await text(b, 'pid'), child)
  })
})

// The 2026-07-28 era (#154, PR 12): the same cases with a modern child of tests/modern-server.mjs, through raw links (no SDK
// host speaks that era before the modern client of PR 10).
describe('a real broker with a modern child', () => {
  const PEER = path.join(ROOT, 'tests', 'modern-server.mjs')
  const entryOf = (kind: string, protocol?: 'auto'): Entry => ({
    command: process.execPath,
    args: [PEER, kind],
    env: { ...getDefaultEnvironment() },
    folder: root,
    ...(protocol === 'auto' && { protocol }),
  })
  const open = (home: string, entry: Entry): Promise<Raw> => rawLink(home, BROKER, entry)
  const pidOf = async (link: Raw): Promise<number> => {
    const answer = (await link.client.request('tools/call', { name: 'echo', arguments: {} })) as {
      result: { content: { text: string }[] }
    }
    return (JSON.parse(answer.result.content[0]!.text) as { pid: number }).pid
  }
  const toolNames = async (link: Raw): Promise<string[]> =>
    ((await link.client.request('tools/list', {})) as { result: { tools: { name: string }[] } }).result.tools.map(
      t => t.name,
    )
  const starts = (home: string): number => (logOf(home).match(/child \w+ start$/gm) ?? []).length

  test('6 links on one child: one pid, each call answered to its caller, a tool added at the child reaches all 6, one link killed, the others go on', async () => {
    const home = newHome()
    const six = await Promise.all([0, 1, 2, 3, 4, 5].map(() => open(home, entryOf('modern', 'auto'))))
    assert.ok(six.every(l => l.era === 'modern'))
    const pids = await Promise.all(six.map(pidOf))
    assert.equal(new Set(pids).size, 1, `pids: ${pids}`)
    assert.equal(starts(home), 1)
    assert.equal(listens(home), 1, 'one broker')
    const answers = await Promise.all(
      six.map(
        (l, i) =>
          l.client.request('tools/call', { name: 'echo', arguments: { i } }) as Promise<{
            result: { content: { text: string }[] }
          }>,
      ),
    )
    answers.forEach((a, i) => assert.equal(JSON.parse(a.result.content[0]!.text).args.i, i))
    const streams = await Promise.all(six.map(l => l.client.listen()))
    await six[0]!.client.request('tools/call', { name: 'grow', arguments: {} })
    for (const [i, l] of six.entries()) {
      await l.client.waitUntil(() => streams[i]!.notifications().length > 0, 5000, 'the list change')
      assert.ok((await toolNames(l)).includes('extra'), `link ${i} lists the new tool`)
    }
    // A host killed hard: its socket ends with no goodbye. The others go on, on the same child.
    six[2]!.socket.destroy()
    await until('the broker saw the detach', () => /detach/.test(logOf(home)))
    for (const l of six.filter((_, i) => i !== 2)) assert.equal(await pidOf(l), pids[0])
    assert.equal(starts(home), 1)
  })

  test('the child killed: every link ends, and the next attach starts a new child with a new opening', async () => {
    const home = newHome()
    const links = await Promise.all([0, 1, 2].map(() => open(home, entryOf('modern', 'auto'))))
    const child = await pidOf(links[0]!)
    process.kill(child, 'SIGKILL')
    await Promise.all(links.map(l => l.client.closed))
    const again = await open(home, entryOf('modern', 'auto'))
    assert.equal(again.era, 'modern')
    assert.notEqual(await pidOf(again), child)
    assert.equal(starts(home), 2)
    assert.equal(listens(home), 1, 'the broker stayed')
  })

  test('idle: no child, no broker and no socket file are left', async () => {
    const home = newHome()
    const link = await open(home, entryOf('modern', 'auto'))
    const child = await pidOf(link)
    const [broker] = brokerPids(home)
    link.close()
    await until('the child stops', () => !alive(child), 8000)
    await until('the broker leaves', () => !alive(broker!), 8000)
    if (process.platform !== 'win32')
      assert.ok(
        !fs.existsSync(
          endpointFor(home, loadKey(home), crypto.createHash('sha256').update(fs.readFileSync(BROKER)).digest('hex')),
        ),
      )
  })

  test('G9: a legacy link and an auto link of one dual command get 2 children that both answer, and none is left', async () => {
    const home = newHome()
    const legacy = await open(home, entryOf('dual'))
    const auto = await open(home, entryOf('dual', 'auto'))
    assert.equal(legacy.era, undefined)
    assert.equal(auto.era, 'modern')
    assert.equal(starts(home), 2)
    assert.equal(listens(home), 1)
    const autoPid = await pidOf(auto)
    assert.deepEqual(await toolNames(auto), ['echo', 'slow'])
    const init = (await legacy.client.legacyOpen()) as { error?: unknown }
    assert.equal(init.error, undefined)
    const legacyPid = (
      JSON.parse(
        (
          (await legacy.client.legacyRequest('tools/call', { name: 'echo', arguments: {} })) as {
            result: { content: { text: string }[] }
          }
        ).result.content[0]!.text,
      ) as { pid: number }
    ).pid
    assert.notEqual(legacyPid, autoPid)
    const [broker] = brokerPids(home)
    legacy.close()
    auto.close()
    await until('both children stop', () => !alive(autoPid) && !alive(legacyPid), 8000)
    await until('the broker leaves', () => !alive(broker!), 8000)
  })
})
