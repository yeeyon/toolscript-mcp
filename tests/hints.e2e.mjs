// The hint proposal from end to end, on the built host (dist/host/main.js), with the raw client of C0 and a temp HOME. Run `npm run build` first.
//
//   node tests/hints.e2e.mjs
//
// A modern client calls add_hint; `toolscript-mcp hints list`, a dry `approve` (the hint folder is byte-equal), and `approve --apply` run
// as separate processes; a fresh server then serves the skill `jira-hints` with the hint and not the why; `discard` removes a
// second proposal; a legacy connection lists two tools and answers add_hint as an unknown tool.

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
const folders = []
const children = new Set()
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-hints-${name}-`)))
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

const home = tempDir('home')
fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
const hintsDir = path.join(home, '.toolscript-mcp', 'hints')
const pendingDir = path.join(hintsDir, 'pending')
const config = path.join(tempDir('config'), 'config.json')
fs.writeFileSync(
  config,
  JSON.stringify({
    mcpServers: { atlassian: { command: process.execPath, args: [FAKE] } },
    policy: [{ match: 'mcp__*', action: 'allow' }],
  }),
)
const cleanEnv = () => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TOOLSCRIPT_SHARE: '0',
  }
}

const server = (env = {}) => {
  const child = spawn(process.execPath, [MAIN, '--config', config], {
    env: { ...cleanEnv(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  child.stderr.resume()
  const transport = streamTransport(child.stdout, child.stdin)
  const client = createClient(transport, { capabilities: CLAUDE_CODE_CAPABILITIES, timeoutMs: 60_000 })
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)))
  return {
    client,
    close: async () => {
      client.close()
      await within(exited, 20_000, 'the host exit').catch(() => killTree(child.pid))
      await exited
    },
  }
}

/** `toolscript-mcp hints ...` in its own process: its exit code and its stderr. */
const cli = args =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, 'hints', ...args], {
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', d => (stderr += d))
    child.stdout.resume()
    child.on('error', reject)
    child.on('close', code => resolve({ code, stderr }))
  })

const ok = reply => {
  assert.ok(reply.error === undefined, JSON.stringify(reply.error))
  return reply.result
}
const snapshot = dir => {
  const out = {}
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}
const HINT = 'Use cloudId from getAccessibleAtlassianResources.'
const WHY = 'The first call failed without cloudId, and it worked with it.'
const propose = (host, text = HINT) =>
  host.client.request('tools/call', { name: 'add_hint', arguments: { server: 'atlassian', text, why: WHY } })

let step = 'start'
try {
  step = 'modern: add_hint is listed and writes one proposal'
  const modern = server()
  try {
    ok(await modern.client.discover())
    const tools = ok(await modern.client.request('tools/list', {})).tools
    assert.deepEqual(
      tools.map(t => t.name),
      ['run_code', 'search_tools', 'add_hint'],
    )
    assert.equal(tools[2]._meta, undefined, 'add_hint has no alwaysLoad')
    const reply = ok(await propose(modern))
    assert.ok(!reply.isError, JSON.stringify(reply))
    const text = reply.content[0].text
    assert.ok(text.length <= 400 && text.includes('toolscript-mcp hints list'))
    assert.ok(!text.includes(home) && !text.includes(HINT) && !text.includes(WHY) && !text.includes('--apply'))
    const files = fs.readdirSync(pendingDir)
    assert.equal(files.length, 1)
    assert.ok(text.includes(files[0]))
    assert.deepEqual(fs.readdirSync(hintsDir), ['pending'], 'nothing else in hints/')
    const again = ok(await propose(modern))
    assert.ok(again.isError && fs.readdirSync(pendingDir).length === 1, 'the same hint is not written twice')
    const bad = ok(
      await modern.client.request('tools/call', {
        name: 'add_hint',
        arguments: { server: 'nope', text: 'x', why: 'y' },
      }),
    )
    assert.ok(bad.isError && fs.readdirSync(pendingDir).length === 1)

    step = 'hints list and a dry approve'
    const file = files[0]
    const list = await cli(['list'])
    assert.equal(list.code, 0, list.stderr)
    assert.ok(list.stderr.includes(file) && list.stderr.includes(HINT) && list.stderr.includes(WHY))
    const before = snapshot(hintsDir)
    const dry = await cli(['approve', file])
    assert.equal(dry.code, 0, dry.stderr)
    assert.ok(dry.stderr.includes('--apply'))
    assert.deepEqual(snapshot(hintsDir), before, 'a dry run changes no byte')

    step = 'approve --apply, in a separate process'
    const applied = await cli(['approve', file, '--apply'])
    assert.equal(applied.code, 0, applied.stderr)
    assert.ok(applied.stderr.includes('jira.md') && applied.stderr.includes('toolscript:jira-hints'))
    assert.deepEqual(fs.readdirSync(pendingDir), [])
    assert.equal(
      fs.readFileSync(path.join(hintsDir, 'jira.md'), 'utf8'),
      `---\nservers: ["atlassian"]\n---\n- ${HINT}\n`,
    )
    assert.equal((await cli(['approve', file, '--apply'])).code, 2, 'a second approve of a gone file')

    step = 'approve to a search-only hint file'
    const searchOnly = path.join(hintsDir, 'search-only.md')
    fs.writeFileSync(searchOnly, '---\nservers: [atlassian]\nskill: off\n---\n- An earlier note.\n')
    const searchNote = 'Search-only results use a plain identifier.'
    ok(await propose(modern, searchNote))
    const [searchFile] = fs.readdirSync(pendingDir)
    const searchApplied = await cli(['approve', searchFile, '--as', 'search-only', '--apply'])
    assert.equal(searchApplied.code, 0, searchApplied.stderr)
    assert.match(searchApplied.stderr, /skill: off/)
    assert.doesNotMatch(searchApplied.stderr, /toolscript:search-only-hints|loads as a skill/)
    assert.match(fs.readFileSync(searchOnly, 'utf8'), /skill: off/)
    assert.ok(fs.readFileSync(searchOnly, 'utf8').includes(searchNote))
    fs.rmSync(searchOnly)

    step = 'a proposal and discard'
    ok(await propose(modern, 'Another fact about the format.'))
    const [other] = fs.readdirSync(pendingDir)
    assert.equal((await cli(['discard', other, '--apply'])).code, 0)
    assert.deepEqual(fs.readdirSync(pendingDir), [])
  } finally {
    await modern.close()
  }

  step = 'a fresh server serves the skill with the hint and not the why'
  const fresh = server()
  try {
    ok(await fresh.client.discover())
    const skills = ok(await fresh.client.request('skills/list', {})).skills
    const uri = 'skill://toolscript/jira-hints/SKILL.md'
    assert.deepEqual(
      skills.map(s => s.uri),
      [uri],
      'the hint merged into the skill of its file: no new skill',
    )
    assert.ok(
      skills.some(s => s.uri === uri),
      JSON.stringify(skills.map(s => s.uri)),
    )
    const resources = ok(await fresh.client.request('resources/list', {})).resources
    assert.ok(resources.some(r => r.uri === uri))
    const read = ok(await fresh.client.request('resources/read', { uri })).contents[0].text
    assert.ok(
      read.includes(HINT) &&
        read.includes('atlassianUserInfo') &&
        !read.includes(WHY) &&
        !read.includes('Another fact'),
    )
  } finally {
    await fresh.close()
  }

  step = 'legacy: two tools, and add_hint is an unknown tool'
  for (const [env, open] of [
    [{ TOOLSCRIPT_PROTOCOL: 'legacy' }, 'initialize'],
    [{}, 'initialize'],
    [{ TOOLSCRIPT_SKILLS: '0' }, 'modern'],
  ]) {
    const host = server(env)
    try {
      const legacy = open === 'initialize'
      if (legacy) ok(await host.client.legacyOpen())
      else ok(await host.client.discover())
      const ask = (method, params) =>
        legacy ? host.client.legacyRequest(method, params) : host.client.request(method, params)
      assert.deepEqual(
        ok(await ask('tools/list', {})).tools.map(t => t.name),
        ['run_code', 'search_tools'],
        JSON.stringify(env),
      )
      const call = await ask('tools/call', {
        name: 'add_hint',
        arguments: { server: 'atlassian', text: 'x', why: 'y' },
      })
      assert.ok(
        call.result?.isError && call.result.content[0].text === 'Unknown tool: add_hint',
        JSON.stringify(call).slice(0, 300),
      )
      assert.deepEqual(fs.readdirSync(pendingDir), [])
    } finally {
      await host.close()
    }
  }
  console.log('hints.e2e: all cases passed')
} catch (error) {
  console.error(`hints.e2e failed at: ${step}`)
  console.error(error)
  process.exitCode = 1
} finally {
  for (const c of children) if (c.exitCode === null) killTree(c.pid)
  for (const f of folders) fs.rmSync(f, { recursive: true, force: true, maxRetries: 5 })
}
