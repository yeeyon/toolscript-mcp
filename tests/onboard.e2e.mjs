// `toolscript-mcp onboard` (issue #216, P0) on the built host (dist/host/main.js), in separate processes, with a temp HOME and
// synthetic Claude Code files. Run `npm run build` first.
//
//   node tests/onboard.e2e.mjs
//
// 1 a fresh empty home goes to the demo server, writes only the checkpoint, and a second run leaves it byte-equal
// 2 an existing config with deny and ask rules, and the client file, stay byte-equal through every onboard command
// 3 20 onboard processes at once give one attempt and a checkpoint that parses
// 4 a process killed while it writes leaves no checkpoint, or one that parses
// 5 a server that started before the attempt does not stamp, one that started after it does, and verify says ready only then
// 6 a config path with a space gets quoted commands, and one with a character that a shell changes gets none and exit 1
// 7 a client file that does not parse, and a toolscript entry in the project scope: one line each, exit 1, nothing changed
// 8 onboard tasks in a fixture monorepo prints each task, runs no script and writes nothing, and apply needs its flags
// 9 dry run, apply, allow, then a session on the written config runs a taken task with start_task and read_task
// 10 two apply processes at once lose no task

import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client, StdioClientTransport } from './sdk.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const DEMO = path.join(ROOT, 'demo', 'server.mjs')
const WIN = process.platform === 'win32'

const children = new Set()
const folders = []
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
    if (Date.now() > end) throw new Error('timed out after ' + ms / 1000 + ' s: ' + what)
    await new Promise(r => setTimeout(r, 40))
  }
}
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-onboard-' + name + '-')))
  folders.push(dir)
  return dir
}
const newHome = () => {
  const home = path.join(tempDir('home'), 'home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  fs.mkdirSync(path.join(home, 'proj'), { recursive: true })
  return home
}
const envOf = home => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_') || name.startsWith('CLAUDE')) delete env[name]
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TOOLSCRIPT_SHARE: '0',
    TOOLSCRIPT_LAZY: '0',
  }
}
const cleanup = () => {
  for (const child of children) if (child.pid !== undefined && child.exitCode === null) killPid(child.pid)
  children.clear()
  // A killed process can hold its folder for a moment on Windows: a temp folder that stays is no failure.
  for (const dir of folders.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {}
  }
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const bytesOf = file => (fs.existsSync(file) ? sha(fs.readFileSync(file)) : 'none')

const cli = (home, args, cwd = path.join(home, 'proj')) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    cwd,
    env: envOf(home),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  })
  assert.notEqual(r.status, null, 'onboard timed out: ' + r.stderr)
  return { code: r.status, text: r.stderr, stdout: r.stdout }
}
const checkpointFile = home => path.join(home, '.toolscript-mcp', 'onboard.json')
const checkpoint = home => JSON.parse(fs.readFileSync(checkpointFile(home), 'utf8'))
const MARKER = /^ *\/\/ toolscript-onboard ([0-9a-f-]{36})$/mu

const POLICY = [
  { match: 'mcp__demo__list_pull_requests', action: 'allow' },
  { match: 'mcp__demo__get_pull_request', action: 'ask' },
  { match: 'mcp__demo__delete_*', action: 'deny' },
]
const writeConfigFile = (dir, name = 'config.json', extra = {}) => {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(
    file,
    JSON.stringify(
      { mcpServers: { demo: { command: process.execPath, args: [DEMO] } }, policy: POLICY, ...extra },
      null,
      2,
    ),
  )
  return file
}
/** A Claude Code user-scope entry for toolscript, with a config. */
const writeClaudeJson = (home, config) => {
  const file = path.join(home, '.claude.json')
  fs.writeFileSync(
    file,
    JSON.stringify(
      { mcpServers: { toolscript: { command: process.execPath, args: [MAIN, '--config', config] } } },
      null,
      2,
    ),
  )
  return file
}

const freshCase = async () => {
  const home = newHome()
  const cfg = path.join(tempDir('cfg'), 'config.json')
  const first = cli(home, ['onboard', '--config', cfg])
  assert.equal(first.code, 0, first.text)
  assert.match(first.text, /claude mcp add --scope user demo "--" node /u)
  assert.match(first.text, / init --config /u)
  assert.equal(checkpoint(home).state, 'discovered')
  assert.deepEqual(
    fs.readdirSync(path.join(home, '.toolscript-mcp')),
    ['onboard.json'],
    'onboard wrote only the checkpoint',
  )
  assert.ok(!fs.existsSync(cfg), 'onboard wrote a config')
  assert.ok(!fs.existsSync(path.join(home, '.claude.json')), 'onboard wrote a client file')
  const before = bytesOf(checkpointFile(home))
  const second = cli(home, ['onboard', '--config', cfg])
  assert.equal(second.text, first.text)
  assert.equal(bytesOf(checkpointFile(home)), before)
  const reset = cli(home, ['onboard', 'reset', '--config', cfg])
  assert.equal(reset.code, 0)
  assert.ok(!fs.existsSync(checkpointFile(home)))
  for (const line of first.text.split('\n').filter(l => l.startsWith('    ')))
    assert.match(line, /^ {4}(node|npx|claude|pushd) /u)
}

const byteEqualCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'))
  const client = writeClaudeJson(home, cfg)
  const project = path.join(home, 'proj', '.mcp.json')
  const files = [cfg, client]
  const before = files.map(bytesOf)
  const first = cli(home, ['onboard', '--config', cfg])
  assert.equal(first.code, 0, first.text)
  assert.equal(checkpoint(home).state, 'configured')
  assert.equal(checkpoint(home).server, 'demo')
  assert.match(first.text, MARKER)
  const fixed = bytesOf(checkpointFile(home))
  for (const args of [['onboard'], ['onboard', 'verify'], ['onboard', '--server', 'demo']]) {
    cli(home, [...args, '--config', cfg])
    assert.deepEqual(files.map(bytesOf), before, args.join(' ') + ' changed a file')
    if (args[1] !== 'verify')
      assert.equal(bytesOf(checkpointFile(home)), fixed, args.join(' ') + ' changed the checkpoint')
  }
  cli(home, ['onboard', 'reset', '--config', cfg])
  assert.deepEqual(files.map(bytesOf), before, 'reset changed a file')
  assert.ok(!fs.existsSync(project))
}

const concurrentCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'))
  writeClaudeJson(home, cfg)
  const runs = await Promise.all(
    Array.from(
      { length: 20 },
      () =>
        new Promise(resolve => {
          const child = spawn(process.execPath, [MAIN, 'onboard', '--config', cfg], {
            cwd: path.join(home, 'proj'),
            env: envOf(home),
            windowsHide: true,
          })
          children.add(child)
          let text = ''
          child.stderr.on('data', d => (text += d))
          child.on('exit', code => resolve({ code, text }))
        }),
    ),
  )
  for (const r of runs) assert.equal(r.code, 0, r.text)
  const ids = new Set(runs.map(r => MARKER.exec(r.text)?.[1]))
  assert.equal(ids.size, 1, 'one attempt: ' + [...ids].join(' '))
  assert.equal(checkpoint(home).attempt, [...ids][0])
  assert.equal(checkpoint(home).state, 'configured')
}

const killedCase = async () => {
  for (let i = 0; i < 12; i++) {
    const home = newHome()
    const cfg = writeConfigFile(tempDir('cfg'))
    writeClaudeJson(home, cfg)
    const child = spawn(process.execPath, [MAIN, 'onboard', '--config', cfg], {
      cwd: path.join(home, 'proj'),
      env: envOf(home),
      windowsHide: true,
      stdio: 'ignore',
    })
    children.add(child)
    await new Promise(r => setTimeout(r, 20 + i * 15))
    if (child.exitCode === null) killPid(child.pid)
    await until(
      'the process to end',
      () => child.exitCode !== null || child.signalCode !== null || !child.pid,
      10_000,
    ).catch(() => {})
    const file = checkpointFile(home)
    if (fs.existsSync(file)) JSON.parse(fs.readFileSync(file, 'utf8'))
  }
}

/** A host over stdio, spoken to with raw JSON-RPC. */
const startHost = (configFile, home) => {
  const child = spawn(process.execPath, [MAIN, '--config', configFile], {
    env: envOf(home),
    cwd: path.join(home, 'proj'),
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
  let id = 0
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const mine = ++id
      const timer = setTimeout(() => reject(new Error(method + ' timed out. stderr: ' + stderr.trim())), 60_000)
      waiting.set(mine, msg => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n')
    })
  return {
    async open() {
      const init = await ask('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'onboard-e2e', version: '0' },
      })
      assert.ok(!init.error, JSON.stringify(init))
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      return this
    },
    async run(code) {
      const reply = await ask('tools/call', { name: 'run_code', arguments: { code } })
      assert.ok(!reply.error, JSON.stringify(reply.error))
      return reply.result.content.map(b => b.text ?? '').join('')
    },
    async close() {
      child.stdin.end()
      await until('host exit', () => child.exitCode !== null, 20_000).catch(() => killPid(child.pid))
    },
  }
}
const runLines = home => {
  const file = path.join(home, '.toolscript-mcp', 'runs.jsonl')
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []
}

const boundCase = async () => {
  const home = newHome()
  const a = writeConfigFile(tempDir('config-a'))
  const b = writeConfigFile(tempDir('config-b'))
  const registration = writeClaudeJson(home, a)
  const first = cli(home, ['onboard', '--config', a])
  assert.equal(first.code, 0, first.text)
  const marker = MARKER.exec(first.text)[1]
  const code =
    '// toolscript-onboard ' +
    marker +
    '\nreturn (await call("mcp__demo__list_pull_requests", {})).pull_requests.length'
  const run = async file => {
    const host = await startHost(file, home).open()
    try {
      assert.match(await host.run(code), /^\d+/u)
    } finally {
      await host.close()
    }
  }
  const verify = file => cli(home, ['onboard', 'verify', '--config', file])
  await run(b)
  assert.equal(verify(a).code, 1)
  assert.equal(verify(b).code, 1)
  const original = fs.readFileSync(a, 'utf8')
  fs.writeFileSync(a, original + '\n')
  await run(a)
  fs.writeFileSync(a, original)
  assert.ok(runLines(home).every(r => r.attempt === undefined))
  assert.equal(verify(a).code, 1)
  await run(a)
  writeClaudeJson(home, b)
  assert.equal(verify(a).code, 1)
  writeClaudeJson(home, a)
  const ready = verify(a)
  assert.equal(ready.code, 0, ready.text)
  assert.match(ready.text, /client identity is unverified/)
  assert.equal(verify(b).code, 1)
  assert.equal(cli(home, ['onboard', '--config', a, '--server', 'another']).code, 1)
  fs.writeFileSync(a, original + '\n')
  assert.equal(verify(a).code, 1)
  fs.writeFileSync(a, original)
  const changed = JSON.parse(fs.readFileSync(registration, 'utf8'))
  changed.mcpServers.toolscript.env = { EXAMPLE: 'PRIVATE-TEST-VALUE' }
  fs.writeFileSync(registration, JSON.stringify(changed))
  const mismatch = verify(a)
  assert.equal(mismatch.code, 1)
  assert.ok(!mismatch.text.includes('PRIVATE-TEST-VALUE'))
  assert.equal(cli(home, ['onboard', '--config', a]).code, 1)
  fs.rmSync(registration)
  assert.equal(verify(a).code, 1)
  const log = JSON.stringify(runLines(home))
  for (const secret of [a, b, checkpoint(home).configHash, checkpoint(home).registrationHash])
    assert.ok(!log.includes(JSON.stringify(secret).slice(1, -1)))
  cli(home, ['onboard', 'reset'])
  writeClaudeJson(home, b)
  assert.equal(cli(home, ['onboard', '--config', a]).code, 1)
  assert.ok(!fs.existsSync(checkpointFile(home)))
}

const stampCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'))
  writeClaudeJson(home, cfg)
  // A server that started before the attempt began.
  const early = await startHost(cfg, home).open()
  const first = cli(home, ['onboard', '--config', cfg])
  assert.equal(first.code, 0, first.text)
  const attempt = MARKER.exec(first.text)[1]
  assert.equal(checkpoint(home).attempt, attempt)
  const program =
    '// toolscript-onboard ' +
    attempt +
    '\nreturn JSON.stringify(await call("mcp__demo__list_pull_requests", {})).length'
  const answer = await early.run(program)
  assert.ok(!/error/iu.test(answer.slice(0, 40)), answer)
  assert.ok(
    runLines(home).every(l => l.attempt === undefined),
    'a server that started before the attempt stamped a run',
  )
  const none = cli(home, ['onboard', 'verify', '--config', cfg])
  assert.equal(none.code, 1)
  assert.match(none.text, /no run of this attempt/u)
  assert.equal(checkpoint(home).state, 'configured')
  await early.close()
  // A server that started after it.
  const late = await startHost(cfg, home).open()
  const plain = '// toolscript-onboard ' + attempt.replace(/.$/u, c => (c === '0' ? '1' : '0')) + '\nreturn 1'
  await late.run(plain)
  await late.run('return JSON.stringify(await call("mcp__demo__list_pull_requests", {})).length')
  assert.ok(
    runLines(home)
      .slice(1)
      .every(l => l.attempt === undefined),
    'a run with no marker, or another marker, was stamped',
  )
  assert.equal(cli(home, ['onboard', 'verify', '--config', cfg]).code, 1)
  await late.run(program)
  await late.close()
  const stamped = runLines(home).filter(l => l.attempt === attempt)
  assert.equal(stamped.length, 1)
  const ready = cli(home, ['onboard', 'verify', '--config', cfg])
  assert.equal(ready.code, 0, ready.text)
  assert.match(ready.text, /ready: "demo"/u)
  assert.match(ready.text, /ada 7, bruno 6, chen 5, dara 4, emil 3, farah 1/u)
  const done = checkpoint(home)
  assert.equal(done.state, 'ready')
  assert.equal(done.run, stamped[0].id)
  const fixed = bytesOf(checkpointFile(home))
  const again = cli(home, ['onboard', '--config', cfg])
  assert.equal(again.code, 0)
  assert.equal(again.text.trim().split('\n').length, 1, 'one line on ready')
  assert.equal(bytesOf(checkpointFile(home)), fixed)
  // The secrets of the config never reach an output or the checkpoint.
  for (const text of [first.text, none.text, ready.text, again.text, fs.readFileSync(checkpointFile(home), 'utf8')])
    assert.ok(!text.includes(DEMO + ' '), 'an argument was printed')
}

const serverCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'), 'config.json', {
    mcpServers: {
      demo: { command: process.execPath, args: [DEMO] },
      other: { command: process.execPath, args: [DEMO] },
    },
  })
  writeClaudeJson(home, cfg)
  const first = cli(home, ['onboard', '--config', cfg])
  assert.equal(first.code, 0, first.text)
  assert.match(first.text, /onboard will check "demo"/u)
  const before = bytesOf(checkpointFile(home))
  const other = cli(home, ['onboard', '--server', 'other', '--config', cfg])
  assert.equal(other.code, 1)
  assert.match(other.text, /this attempt checks "demo", not "other"/u)
  assert.ok(!other.text.includes('will check "other"'))
  assert.equal(bytesOf(checkpointFile(home)), before, 'a refused --server changed the checkpoint')
  assert.equal(cli(home, ['onboard', 'reset', '--config', cfg]).code, 0)
  const again = cli(home, ['onboard', '--server', 'other', '--config', cfg])
  assert.equal(again.code, 0, again.text)
  assert.match(again.text, /onboard will check "other"/u)
  assert.equal(checkpoint(home).server, 'other')
  assert.notEqual(checkpoint(home).attempt, MARKER.exec(first.text)[1], 'a new attempt after reset')
}

const badCheckpointCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'))
  writeClaudeJson(home, cfg)
  fs.mkdirSync(path.join(home, '.toolscript-mcp'), { recursive: true })
  fs.writeFileSync(checkpointFile(home), '{ not a checkpoint')
  const runs = await Promise.all(
    Array.from(
      { length: 10 },
      () =>
        new Promise(resolve => {
          const child = spawn(process.execPath, [MAIN, 'onboard', '--config', cfg], {
            cwd: path.join(home, 'proj'),
            env: envOf(home),
            windowsHide: true,
          })
          children.add(child)
          let text = ''
          child.stderr.on('data', d => (text += d))
          child.on('exit', code => resolve({ code, text }))
        }),
    ),
  )
  for (const r of runs) assert.equal(r.code, 0, r.text)
  const markers = runs.map(r => MARKER.exec(r.text)?.[1])
  assert.ok(
    markers.every(m => m !== undefined),
    'every run prints the marker of its attempt',
  )
  assert.equal(new Set(markers).size, 1, 'one attempt over a bad checkpoint')
  assert.equal(checkpoint(home).attempt, markers[0])
}

const scopedCase = async () => {
  const entry = { command: 'node', args: ['server.js'] }
  // Servers only in the project scope (.mcp.json) or only in the local scope of Claude Code: a plain init imports nothing from them.
  for (const [name, write] of [
    [
      'project',
      home => fs.writeFileSync(path.join(home, 'proj', '.mcp.json'), JSON.stringify({ mcpServers: { other: entry } })),
    ],
    [
      'local',
      home => {
        const proj = path.join(home, 'proj')
        const projects = {
          [proj]: { mcpServers: { other: entry } },
          [proj.replaceAll('\\', '/')]: { mcpServers: { other: entry } },
        }
        fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects }))
      },
    ],
  ]) {
    const home = newHome()
    write(home)
    const cfg = path.join(tempDir('cfg'), 'config.json')
    const r = cli(home, ['onboard', '--config', cfg])
    assert.equal(r.code, 0, name + ': ' + r.text)
    assert.match(r.text, / init --list --config /u, name + ': ' + r.text)
    assert.ok(!/ init --config /u.test(r.text), name + ': a plain init cannot import this server')
    assert.equal(checkpoint(home).state, 'discovered')
  }
}

const pathCase = async () => {
  const home = newHome()
  const spaced = writeConfigFile(path.join(tempDir('cfg'), 'with space'))
  writeClaudeJson(home, spaced)
  const ok = cli(home, ['onboard', '--config', spaced])
  assert.equal(ok.code, 0, ok.text)
  assert.ok(ok.text.includes('verify --config "' + spaced.replaceAll('\\', '/') + '"'), ok.text)
  const home2 = newHome()
  const odd = path.join(tempDir('cfg'), 'a$b')
  const refused = cli(home2, ['onboard', '--config', odd])
  assert.equal(refused.code, 1)
  assert.match(refused.text, /no command: a shell can change the path of the config file/u)
  assert.ok(!fs.existsSync(checkpointFile(home2)), 'a checkpoint for a case that stops onboarding')
}

const brokenCase = async () => {
  const home = newHome()
  const cfg = writeConfigFile(tempDir('cfg'))
  const client = path.join(home, '.claude.json')
  fs.writeFileSync(client, '{ not json')
  const before = bytesOf(client)
  const r = cli(home, ['onboard', '--config', cfg])
  assert.equal(r.code, 1)
  assert.match(r.text, /a file of claude-code \(local scope\) cannot be read|a file of claude-code/u)
  assert.ok(!r.text.includes('not json'), 'the text of a client file was printed')
  assert.equal(bytesOf(client), before)
  assert.ok(!fs.existsSync(checkpointFile(home)))
  const home2 = newHome()
  const cfg2 = writeConfigFile(tempDir('cfg'))
  fs.writeFileSync(
    path.join(home2, 'proj', '.mcp.json'),
    JSON.stringify({ mcpServers: { toolscript: { command: 'node', args: ['x', '--token', 'SECRET-VALUE'] } } }),
  )
  const project = cli(home2, ['onboard', '--config', cfg2])
  assert.equal(project.code, 1)
  assert.match(project.text, /project scope of Claude Code/u)
  assert.ok(!project.text.includes('SECRET-VALUE'))
}

const tasksCase = async () => {
  const home = newHome()
  const repo = tempDir('repo')
  const write = (name, text) => {
    fs.mkdirSync(path.join(repo, path.dirname(name)), { recursive: true })
    fs.writeFileSync(path.join(repo, name), text)
  }
  write('package.json', JSON.stringify({ scripts: { test: 'echo ran > ran.txt' } }))
  write('packages/app/package.json', JSON.stringify({ scripts: { build: 'echo ran > ran.txt' } }))
  write('My App.sln', 'Microsoft Visual Studio Solution File\n')
  const tree = dir =>
    fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .sort()
      .map(name => {
        const stat = fs.statSync(path.join(dir, name))
        return name + ' ' + (stat.isFile() ? bytesOf(path.join(dir, name)) : 'folder')
      })
  const before = [tree(repo), tree(home)]
  const r = cli(home, ['onboard', 'tasks'], repo)
  assert.equal(r.code, 0, r.text)
  assert.equal(r.stdout, '')
  assert.deepEqual([tree(repo), tree(home)], before, 'onboard tasks wrote a file')
  assert.match(r.text, /^tasks found: 4$/mu)
  // Windows paths print with /.
  const shown = w => JSON.stringify(WIN ? w.replaceAll('\\', '/') : w)
  const list = words => '[' + words.map(shown).join(', ') + ']'
  const node = fs.realpathSync.native(process.execPath)
  // On Windows the long path of node and npm-cli.js prints one time.
  const npm = words => (WIN ? 'npm + ' + list(words) : list(['npm', ...words]))
  const lines = r.text.split('\n')
  if (WIN)
    assert.ok(
      lines.includes(
        'npm is ' + list([node, path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js')]),
      ),
      r.text,
    )
  for (const part of [
    'command ' + npm(['run', 'test']),
    'command ' + npm(['run', 'build']),
    'command ' + list(['dotnet', 'build', 'My App.sln']),
    'cwd "packages/app"',
  ])
    assert.ok(
      lines.some(l => l.startsWith('- ') && l.includes(part)),
      part + '\n---\n' + r.text,
    )
  assert.match(r.text, /^plan: [0-9a-f]{16}$/mu)
  const apply = cli(home, ['onboard', 'tasks', '--apply'], repo)
  assert.equal(apply.code, 2, apply.text)
  assert.deepEqual([tree(repo), tree(home)], before)
}

/** A repository below a temp home, with two npm scripts that each leave a file. */
const taskRepo = home => {
  const repo = path.join(home, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const script = name =>
    "node -e \"require('fs').writeFileSync('" + name + ".txt','ran');console.log('" + name + ' done\')"'
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ scripts: { build: script('build'), test: script('test') } }),
  )
  return repo
}
const planOf = text => /^plan: ([0-9a-f]{16})$/mu.exec(text)[1]

const wholeWayCase = async () => {
  const home = newHome()
  const repo = taskRepo(home)
  const cfg = writeConfigFile(tempDir('cfg'))
  const dry = cli(home, ['onboard', 'tasks', '--config', cfg], repo)
  assert.equal(dry.code, 0, dry.text)
  const applied = cli(
    home,
    ['onboard', 'tasks', '--apply', '--config', cfg, '--take', 'build', '--plan', planOf(dry.text)],
    repo,
  )
  assert.equal(applied.code, 0, applied.text)
  assert.ok(!fs.existsSync(path.join(repo, 'build.txt')), 'apply ran a task')
  assert.match(applied.text, / allow --config \S+ "mcp__workspace__start_task"$/mu)
  const allowed = cli(home, ['allow', '--apply', '--config', cfg, 'mcp__workspace__start_task'], repo)
  assert.equal(allowed.code, 0, allowed.text)

  const client = new Client({ name: 'onboard-e2e', version: '0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, '--config', cfg],
    cwd: repo,
    env: envOf(home),
    stderr: 'pipe',
  })
  await client.connect(transport)
  try {
    const run = async code => {
      const r = await client.callTool({ name: 'run_code', arguments: { code } })
      assert.ok(!r.isError, r.content[0].text)
      return r.content[0].text
    }
    const out = await run(
      "const { run } = await call('mcp__workspace__start_task', { task: 'build' })\n" +
        'for (let i = 0; i < 200; i++) {\n' +
        "  const s = await call('mcp__workspace__read_task', { run })\n" +
        "  if (s.status === 'exited') return s\n" +
        '  await sleep(100)\n' +
        '}',
    )
    assert.match(out, /build done/u)
    assert.match(out, /"exitCode": ?0/u)
    assert.equal(fs.readFileSync(path.join(repo, 'build.txt'), 'utf8'), 'ran')
    assert.ok(!fs.existsSync(path.join(repo, 'test.txt')), 'a task that was not taken ran')
    if (process.env.TOOLSCRIPT_E2E_PRINT) console.log([dry.text, applied.text, allowed.text, out].join('\n--------\n'))
  } finally {
    await client.close()
  }
}

const twoAppliesCase = async () => {
  const home = newHome()
  const repo = taskRepo(home)
  const cfg = writeConfigFile(tempDir('cfg'))
  const plan = planOf(cli(home, ['onboard', 'tasks', '--config', cfg], repo).text)
  const runs = await Promise.all(
    ['build', 'test'].map(
      take =>
        new Promise(resolve => {
          const child = spawn(
            process.execPath,
            [MAIN, 'onboard', 'tasks', '--apply', '--config', cfg, '--take', take, '--plan', plan],
            { cwd: repo, env: envOf(home), windowsHide: true },
          )
          children.add(child)
          let text = ''
          child.stderr.on('data', d => (text += d))
          child.on('exit', code => resolve({ take, code, text }))
        }),
    ),
  )
  for (const r of runs) assert.ok(r.code === 0 || r.code === 2, r.text)
  const took = runs.filter(r => r.code === 0).map(r => r.take)
  assert.ok(took.length > 0, runs.map(r => r.text).join('\n'))
  const { workspace } = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  assert.deepEqual(Object.keys(workspace.roots[0].tasks).sort(), took.sort())
}

const cases = [
  ['1: a fresh home goes to the demo and writes only the checkpoint', freshCase],
  ['2: config, policy and client file stay byte-equal', byteEqualCase],
  ['3: 20 onboard processes at once share one attempt', concurrentCase],
  ['4: a process killed while it writes leaves no checkpoint or a good one', killedCase],
  ['5: only a server that started after the attempt stamps, and only a stamped run is ready', stampCase],
  ['5b: a different config or registration cannot prove an attempt, even after ready', boundCase],
  ['6a: a --server that differs from the attempt is refused, and a reset gives a new attempt', serverCase],
  ['6b: concurrent onboard runs over a bad checkpoint share one attempt', badCheckpointCase],
  ['6c: servers only in a local or project scope get init --list, not a plain init', scopedCase],
  ['6: a path with a space is quoted, a path that a shell changes gets no command', pathCase],
  ['7: a broken client file and a project entry stop onboarding with one line', brokenCase],
  ['8: onboard tasks prints the tasks of a monorepo and writes nothing', tasksCase],
  ['9: dry run, apply, allow, and a session runs a taken task in the background', wholeWayCase],
  ['10: two apply processes at once lose no task', twoAppliesCase],
]
let failed = 0
for (const [name, run] of cases) {
  const t = Date.now()
  try {
    await run()
    console.log('pass  ' + name + ' (' + ((Date.now() - t) / 1000).toFixed(1) + ' s)')
  } catch (err) {
    failed++
    console.log(
      'FAIL  ' +
        name +
        ' (' +
        ((Date.now() - t) / 1000).toFixed(1) +
        ' s): ' +
        (err instanceof Error ? err.message : String(err)),
    )
  } finally {
    cleanup()
  }
}
process.exit(failed === 0 ? 0 : 1)
