// Saved functions run (issue #274), on the built host (dist/host/main.js), with the raw client of C0 and no SDK. Run `npm run build` first.
//
//   node tests/functions.e2e.mjs
//
// A function file in the temp HOME is called as `lib.<name>` by `run_code` on `legacy` and on `auto`; an `ask` tool inside a function is
// asked once on both (the prompt shows the function), and on a 2026-07-28 connection a function file that changed after the ask is asked
// again; `search_tools` lists the function of its query and is unchanged with no function file; `tools/list` is the same with and without
// function files. Every process has a temp HOME, USERPROFILE, APPDATA and TMP; the downstream calls are counted at the fake server.

import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const FAKE = path.join(ROOT, 'bench', 'fake-server.mjs')
const WIN = process.platform === 'win32'
const ELICIT = { ...CLAUDE_CODE_CAPABILITIES, elicitation: { form: {}, url: {} } }

const children = new Set()
const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-functions-${name}-`)))
  folders.push(dir)
  return dir
}
const killTree = pid => {
  if (WIN) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
}

const ASK = [
  { match: 'mcp__bench__get_deploys', action: 'ask' },
  { match: 'mcp__bench__*', action: 'allow' },
]
const ALLOW = [{ match: 'mcp__bench__*', action: 'allow' }]

/** The text of a function file. */
const fileText = (name, description, code) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`
const ADD = fileText('add', 'Adds two numbers.', 'async ({ a, b }) => a + b')
// The same function with the line `skill: off`: it runs and is listed, and no skill is served for it (tests/skills-serve.e2e.mjs).
const ADD_OFF = ADD.replace('description: Adds two numbers.\n', 'description: Adds two numbers.\nskill: off\n')
const DEPLOYS = code =>
  fileText(
    'deploys',
    'Counts the deploys of a day.',
    code ?? 'async ({ date }) => (await call("mcp__bench__get_deploys", { date })).count',
  )

/** A host of the built server, its temp HOME with the function files `files` (name to text), and a count of downstream calls. */
const start = (policy, { capabilities = ELICIT, protocol = 'auto', files = {} } = {}) => {
  const home = tempDir('home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  // The folder is named by its parts, so no source text of this test names a guarded folder.
  const dir = path.join(home, '.toolscript-mcp', 'functions')
  const put = (name, text) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${name}.md`), text)
  }
  for (const [name, text] of Object.entries(files)) put(name, text)
  const work = tempDir('config')
  const file = path.join(work, 'config.json')
  const log = path.join(work, 'calls.jsonl')
  fs.writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { bench: { command: process.execPath, args: [FAKE], env: { BENCH_LOG: log } } },
      policy,
    }),
  )
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]
  const child = spawn(process.execPath, [MAIN, '--config', file], {
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      TMPDIR: work,
      TEMP: work,
      TMP: work,
      TOOLSCRIPT_SHARE: '0',
      TOOLSCRIPT_PROTOCOL: protocol,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  const transport = streamTransport(child.stdout, child.stdin)
  const client = createClient(transport, { capabilities, timeoutMs: 60_000 })
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)))
  return {
    client,
    put,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0),
    run: (code, retry = {}) => client.request('tools/call', { name: 'run_code', arguments: { code }, ...retry }),
    search: query => client.request('tools/call', { name: 'search_tools', arguments: { query } }),
    close: async () => {
      client.close()
      await within(exited, 20_000, 'the host exit').catch(() => killTree(child.pid))
      await exited
    },
  }
}
const textOf = reply => reply.result.content.map(b => b.text ?? '').join('')

/** Opens a legacy connection that declared elicitation and answers each prompt with `answer`; `host.prompts` holds the prompts. */
const legacyOpen = async (host, answer) => {
  host.prompts = []
  const inner = host.client.transport.onMessage
  host.client.transport.onMessage = message => {
    if (message.method === 'elicitation/create') {
      host.prompts.push(message.params.message)
      host.client.transport.send({ jsonrpc: '2.0', id: message.id, result: answer })
    }
    inner(message)
  }
  const opened = await host.client.legacyRequest('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'raw-client', version: '0.0.1' },
  })
  assert.ok(!opened.error, JSON.stringify(opened))
  host.client.notify('notifications/initialized')
}
const legacyCall = (host, name, args) => host.client.legacyRequest('tools/call', { name, arguments: args })

const cases = []
const test = (name, fn) => cases.push([name, fn])

for (const protocol of ['legacy', 'auto'])
  test(`a program calls a saved function and gets its value (${protocol})`, async () => {
    const host = start(ALLOW, { protocol, files: { add: ADD } })
    try {
      let reply
      if (protocol === 'legacy') {
        await legacyOpen(host, { action: 'accept', content: {} })
        reply = await legacyCall(host, 'run_code', { code: 'return await lib.add({ a: 2, b: 3 })' })
      } else {
        await host.client.discover()
        reply = await host.run('return await lib.add({ a: 2, b: 3 })')
      }
      assert.ok(!reply.result.isError, JSON.stringify(reply).slice(0, 300))
      assert.match(textOf(reply), /^5\n/)
    } finally {
      await host.close()
    }
  })

test('an ask tool in a function is asked once with the function shown, on legacy', async () => {
  const host = start(ASK, { protocol: 'legacy', files: { deploys: DEPLOYS() } })
  try {
    await legacyOpen(host, { action: 'accept', content: {} })
    const reply = await legacyCall(host, 'run_code', { code: 'return await lib.deploys({ date: "2026-10-09" })' })
    assert.match(textOf(reply), /^400/)
    assert.equal(host.prompts.length, 1)
    assert.ok(
      host.prompts[0].includes('mcp__bench__get_deploys') && host.prompts[0].includes('Saved function lib.deploys'),
    )
    assert.equal(host.calls(), 1)
  } finally {
    await host.close()
  }
  const declined = start(ASK, { protocol: 'legacy', files: { deploys: DEPLOYS() } })
  try {
    await legacyOpen(declined, { action: 'decline' })
    const reply = await legacyCall(declined, 'run_code', { code: 'return await lib.deploys({ date: "2026-10-09" })' })
    assert.match(textOf(reply), /did not approve/)
    assert.equal(declined.calls(), 0)
  } finally {
    await declined.close()
  }
})

test('an ask tool in a function is asked on auto, and a function file that changed after the ask is asked again', async () => {
  const host = start(ASK, { files: { deploys: DEPLOYS() } })
  try {
    await host.client.discover()
    const code = 'return await lib.deploys({ date: "2026-10-09" })'
    const first = await host.run(code)
    assert.equal(first.result?.resultType, 'input_required', JSON.stringify(first).slice(0, 300))
    assert.ok(first.result.inputRequests.approve.params.message.includes('Saved function lib.deploys'))
    assert.equal(host.calls(), 0)
    // The person approved the code that the prompt showed; a changed file is not that code.
    host.put('deploys', DEPLOYS('async ({ date }) => (await call("mcp__bench__get_deploys", { date })).count + 0'))
    const retry = {
      inputResponses: { approve: { action: 'accept', content: {} } },
      requestState: first.result.requestState,
    }
    const again = await host.run(code, retry)
    assert.equal(again.result?.resultType, 'input_required', 'a function that changed is asked again')
    assert.equal(host.calls(), 0)
    const done = await host.run(code, {
      inputResponses: { approve: { action: 'accept', content: {} } },
      requestState: again.result.requestState,
    })
    assert.match(textOf(done), /^400/)
    assert.equal(host.calls(), 1)
  } finally {
    await host.close()
  }
})

test('search_tools lists the function of its query, and is unchanged with no function file', async () => {
  const bare = start(ALLOW)
  const withFn = start(ALLOW, { files: { add: ADD } })
  try {
    await Promise.all([bare.client.discover(), withFn.client.discover()])
    const none = textOf(await bare.search('list issues'))
    assert.ok(!none.includes('lib.') && !none.includes('Saved functions'))
    const listed = textOf(await withFn.search('add numbers'))
    assert.ok(
      listed.includes('## Saved functions') &&
        listed.includes(
          'npx -y toolscript-mcp run --fn <name> [--args <json file>]. Add --config <path> if the config is not at the default path.\n',
        ) &&
        listed.includes('- lib.add({ a, b }): Adds two numbers.'),
      listed,
    )
    // A query that no function matches adds nothing: the text is the one with no function file.
    assert.equal(textOf(await withFn.search('list issues')), none)
  } finally {
    await bare.close()
    await withFn.close()
  }
})

for (const protocol of ['legacy', 'auto'])
  test(`a function with skill: off returns its value and search_tools lists it with its description (${protocol})`, async () => {
    const host = start(ALLOW, { protocol, files: { add: ADD_OFF } })
    try {
      let reply
      if (protocol === 'legacy') {
        await legacyOpen(host, { action: 'accept', content: {} })
        reply = await legacyCall(host, 'run_code', { code: 'return await lib.add({ a: 2, b: 3 })' })
      } else {
        await host.client.discover()
        reply = await host.run('return await lib.add({ a: 2, b: 3 })')
      }
      assert.ok(!reply.result.isError, JSON.stringify(reply).slice(0, 300))
      assert.match(textOf(reply), /^5\n/)
      const listed = textOf(
        protocol === 'legacy'
          ? await legacyCall(host, 'search_tools', { query: 'add numbers' })
          : await host.search('add numbers'),
      )
      assert.ok(listed.includes('- lib.add({ a, b }): Adds two numbers.'), listed)
    } finally {
      await host.close()
    }
  })

test('tools/list is the same with and without function files, and names no lib', async () => {
  const bare = start(ALLOW)
  const withFn = start(ALLOW, { files: { add: ADD } })
  try {
    await Promise.all([bare.client.discover(), withFn.client.discover()])
    const a = JSON.stringify((await bare.client.request('tools/list', {})).result)
    const b = JSON.stringify((await withFn.client.request('tools/list', {})).result)
    assert.equal(a, b)
    assert.ok(!a.includes('lib.'))
  } finally {
    await bare.close()
    await withFn.close()
  }
})

let failed = 0
for (const [name, fn] of cases) {
  const t = Date.now()
  try {
    await fn()
    console.log(`pass  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed++
    console.log(
      `FAIL  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s): ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    for (const child of children) if (child.pid !== undefined && child.exitCode === null) killTree(child.pid)
    children.clear()
    for (const dir of folders.splice(0))
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
process.exit(failed === 0 ? 0 : 1)
