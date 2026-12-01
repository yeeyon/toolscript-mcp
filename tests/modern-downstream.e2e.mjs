// The 2026-07-28 protocol downstream of #154, PR 10, on the built host (dist/host/main.js), with raw JSON-RPC and no SDK. Run
// `npm run build` first.
//
//   node tests/modern-downstream.e2e.mjs
//
// Case 1: with `TOOLSCRIPT_PROTOCOL=auto`, a modern stdio server, an old server that answers the probe with -32601, an old server
//   that exits on the probe, a lazy one, and an old HTTP server all serve a call of `echo` through run_code.
// Case 2: with `TOOLSCRIPT_LEGACY_SERVERS=m`, the modern server is held on the old protocol (it refuses an initialize), and the
//   others are as before.
// Every process has a temp HOME, USERPROFILE and APPDATA. Each wait polls with a deadline, and each case ends its processes.

import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHttp } from './modern-http.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const PEER = path.join(ROOT, 'tests', 'modern-server.mjs')
const WIN = process.platform === 'win32'

const children = new Set()
const folders = []
const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}
const killPid = pid => {
  if (WIN) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
  else
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
}
const until = async (what, check, ms = 15_000) => {
  const end = Date.now() + ms
  for (;;) {
    const got = await check()
    if (got) return got
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s: ${what}`)
    await new Promise(r => setTimeout(r, 40))
  }
}
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-moddown-${name}-`)))
  folders.push(dir)
  return dir
}
const newHome = () => {
  const home = path.join(tempDir('home'), 'home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  homes.add(home)
  return home
}
const homes = new Set()
const brokersAlive = home => {
  let log = ''
  try {
    log = fs.readFileSync(path.join(home, '.toolscript-mcp', 'broker', 'broker.log'), 'utf8')
  } catch {}
  return [...new Set([...log.matchAll(/start pid (\d+)/g)].map(m => Number(m[1])))].filter(alive)
}
const envOf = (home, extra) => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TOOLSCRIPT_SHARE: '1',
    TOOLSCRIPT_BROKER_IDLE_MS: '1000',
    TOOLSCRIPT_LAZY_IDLE_MS: '1000',
    ...extra,
  }
}
const cleanup = async () => {
  for (const child of children) if (child.pid !== undefined && child.exitCode === null) killPid(child.pid)
  children.clear()
  for (const home of homes) for (const pid of brokersAlive(home)) killPid(pid)
  homes.clear()
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/** A host over stdio, spoken to with raw JSON-RPC. */
const startHost = (configFile, home, extra = {}) => {
  const child = spawn(process.execPath, [MAIN, '--config', configFile], {
    env: envOf(home, extra),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  let stderr = ''
  child.stderr.on('data', d => (stderr = (stderr + d).slice(-4000)))
  let buffer = ''
  const waiting = new Map()
  child.stdout.on('data', d => {
    buffer += d
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      try {
        const msg = JSON.parse(line)
        waiting.get(msg.id)?.(msg)
      } catch {}
    }
  })
  let exited = false
  child.on('exit', () => (exited = true))
  let id = 0
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const mine = ++id
      const timer = setTimeout(() => reject(new Error(`${method} timed out. stderr: ${stderr.trim()}`)), 60_000)
      waiting.set(mine, msg => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n')
    })
  const host = {
    stderr: () => stderr,
    async open() {
      const init = await ask('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'protocol-flag', version: '0' },
      })
      assert.ok(!init.error && init.result?.serverInfo, `initialize: ${JSON.stringify(init)}`)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      host.init = init
      return host
    },
    ask,
    async tool(name, args) {
      const reply = await ask('tools/call', { name, arguments: args })
      assert.ok(!reply.error, `${name}: ${JSON.stringify(reply.error)}`)
      return {
        reply,
        text: reply.result.content.map(b => b.text ?? '').join(''),
        isError: reply.result.isError === true,
      }
    },
    run: code => host.tool('run_code', { code }),
    async close() {
      child.stdin.end()
      await until('host exit', () => exited, 20_000).catch(() => killPid(child.pid))
      await until('host exit after a kill', () => exited, 10_000)
    },
  }
  return host
}

const writeConfig = config => {
  const file = path.join(tempDir('config'), 'config.json')
  fs.writeFileSync(file, JSON.stringify(config))
  return file
}

const ECHO = 'const r = await call("mcp__KEY__echo", { a: 1 }); return JSON.stringify(r)'
const peers = (extra = {}) => ({
  policy: [{ match: 'mcp__*', action: 'allow' }],
  mcpServers: {
    m: { command: process.execPath, args: [PEER, 'modern'], share: false },
    e: { command: process.execPath, args: [PEER, 'e32601'], share: false },
    x: { command: process.execPath, args: [PEER, 'exits'], share: false },
    l: { command: process.execPath, args: [PEER, 'e32601'], share: false, lazy: true },
    ...extra,
  },
})

const autoCase = async () => {
  const web = await startHttp('legacy')
  try {
    const home = newHome()
    const host = await startHost(writeConfig(peers({ w: { type: 'http', url: web.url } })), home, {
      TOOLSCRIPT_PROTOCOL: 'auto',
    }).open()
    for (const key of ['m', 'e', 'x', 'l', 'w']) {
      const r = await host.run(ECHO.replace('KEY', key))
      assert.equal(r.isError, false, `${key}: ${r.text}`)
      assert.ok(r.text.includes('"content"') || r.text.includes('pid'), `${key}: ${r.text}`)
    }
    await host.close()
  } finally {
    await web.close()
  }
}

const legacyListCase = async () => {
  const home = newHome()
  const host = await startHost(writeConfig(peers()), home, {
    TOOLSCRIPT_PROTOCOL: 'auto',
    TOOLSCRIPT_LEGACY_SERVERS: 'm',
  }).open()
  const held = await host.run(ECHO.replace('KEY', 'm'))
  assert.ok(
    held.isError || /not connected|failed|-32022/u.test(held.text),
    `the modern server on the old protocol: ${held.text}`,
  )
  for (const key of ['e', 'x', 'l']) {
    const r = await host.run(ECHO.replace('KEY', key))
    assert.equal(r.isError, false, `${key}: ${r.text}`)
  }
  await host.close()
}

// Case 3 (048): with no variable the host value is auto, so a direct, a lazy and an HTTP link to a legacy server open with the probe
// and then send the initialize of 1.0.5. A shared child and the Workspace are not probed by a host (the broker owns the shared link).
const defaultCase = async () => {
  const web = await startHttp('legacy')
  try {
    const home = newHome()
    const logs = { d: path.join(tempDir('log'), 'd.log'), l: path.join(tempDir('log'), 'l.log') }
    const pending = {
      policy: [{ match: 'mcp__*', action: 'allow' }],
      mcpServers: {
        d: { command: process.execPath, args: [PEER, 'e32601'], env: { MODERN_SERVER_LOG: logs.d }, share: false },
        l: {
          command: process.execPath,
          args: [PEER, 'e32601'],
          env: { MODERN_SERVER_LOG: logs.l },
          share: false,
          lazy: true,
        },
        w: { type: 'http', url: web.url },
      },
    }
    const host = await startHost(writeConfig(pending), home, {}).open()
    for (const key of ['d', 'l', 'w']) {
      const r = await host.run(ECHO.replace('KEY', key))
      assert.equal(r.isError, false, `${key}: ${r.text}`)
    }
    const methodsOf = file =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line).method)
    for (const key of ['d', 'l']) {
      const methods = methodsOf(logs[key])
      assert.equal(methods[0], 'server/discover', `${key}: the first message is the probe: ${methods}`)
      assert.equal(methods[1], 'initialize', `${key}: the probe is followed by the initialize of 1.0.5: ${methods}`)
    }
    const posts = web.requests.filter(q => q.json !== undefined).map(q => q.json.method)
    assert.equal(posts[0], 'server/discover', `web: the first request is the probe: ${posts}`)
    assert.equal(posts[1], 'initialize', `web: the probe is followed by the initialize of 1.0.5: ${posts}`)
    await host.close()
  } finally {
    await web.close()
  }
}

const paramHeadersCase = async () => {
  const web = await startHttp('params')
  try {
    await web.control('set-tools', undefined, {
      tools: [
        {
          name: 't',
          description: 'A declared parameter.',
          inputSchema: {
            type: 'object',
            properties: { owner: { type: 'string', 'x-mcp-header': 'Owner' }, repo: { type: 'string' } },
          },
        },
      ],
    })
    const home = newHome()
    const host = await startHost(writeConfig(peers({ w: { type: 'http', url: web.url } })), home, {
      TOOLSCRIPT_PROTOCOL: 'auto',
    }).open()
    const r = await host.run(
      'const r = await call("mcp__w__t", { owner: "octo", repo: "r" }); return JSON.stringify(r)',
    )
    assert.equal(r.isError, false, r.text)
    const call = web.requests.find(q => q.json?.method === 'tools/call')
    assert.ok(call, 'the server got a tools/call')
    assert.equal(call.headers['mcp-param-owner'], 'octo')
    assert.equal(call.headers['mcp-param-repo'], undefined)
    await host.close()
  } finally {
    await web.close()
  }
}

const cases = [
  [
    '3: with no variable (auto by default) a legacy server gets the probe and then the initialize of 1.0.5',
    defaultCase,
  ],
  ['1: auto serves a modern, an old, an exiting, a lazy and an HTTP server', autoCase],
  ['2: a server in TOOLSCRIPT_LEGACY_SERVERS stays on the old protocol', legacyListCase],
  ['4: an HTTP call on a modern link sends the Mcp-Param header of an x-mcp-header parameter (#264)', paramHeadersCase],
]
let failed = 0
for (const [name, run] of cases) {
  const t = Date.now()
  try {
    await run()
    console.log(`pass  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed++
    console.log(
      `FAIL  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s): ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    await cleanup()
  }
}
process.exit(failed === 0 ? 0 : 1)
