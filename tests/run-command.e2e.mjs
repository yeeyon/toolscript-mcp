// `toolscript-mcp run` on the built host (dist/host/main.js), in separate processes, with a temp HOME, a temp config and the small
// server of tests/functions-try-server.mjs. Run `npm run build` first.
//
//   node tests/run-command.e2e.mjs
//
// No real config, `~/.claude.json` or function folder is read: every path is in a temp folder.

import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const SERVER = path.join(ROOT, 'tests', 'functions-try-server.mjs')

const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-run-e2e-${name}-`)))
  folders.push(dir)
  return dir
}

/** A temp HOME, a config of the test server and a work folder. */
const rig = ({ policy = [{ match: 'mcp__ft__*', action: 'allow' }], serverEnv = {}, more = {}, key = 'ft' } = {}) => {
  const home = tempDir('home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const work = tempDir('work')
  const log = path.join(work, 'calls.jsonl')
  const config = path.join(work, 'config.json')
  const write = rules =>
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: { [key]: { command: process.execPath, args: [SERVER], env: { FT_LOG: log, ...serverEnv } } },
        policy: rules,
        ...more,
      }),
    )
  write(policy)
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_') || name.startsWith('CLAUDE')) delete env[name]
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TMPDIR: work,
    TEMP: work,
    TMP: work,
    TOOLSCRIPT_SHARE: '0',
  })
  const options = { env, cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args, '--config', config], options)
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const file = (name, text) => {
    const at = path.join(work, name)
    fs.writeFileSync(at, text)
    return at
  }
  const save = (name, code) => {
    const dir = path.join(home, '.toolscript-mcp', 'functions')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, `${name}.md`),
      `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`,
    )
  }
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0)
  const connected = () => fs.existsSync(`${log}.first`)
  const runLog = () => {
    const at = path.join(home, '.toolscript-mcp', 'runs.jsonl')
    return fs.existsSync(at) ? fs.readFileSync(at, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  }
  return { home, work, log, config, env, options, cli, file, save, calls, connected, runLog, write }
}

/** Every file under `dir`, with its size and time, to show what a run changed. */
const snapshot = dir =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => {
      const at = path.join(e.parentPath, e.name)
      const st = fs.statSync(at)
      return `${path.relative(dir, at).replaceAll('\\', '/')} ${st.size} ${st.mtimeMs}`
    })
    .sort()

const cases = []
const test = (name, fn) => cases.push([name, fn])

test('a program file and a saved function print one JSON value on stdout and the rest on stderr', () => {
  const r = rig()
  r.save('ids', 'async ({ n }) => (await call("mcp__ft__list", {})).ids.slice(0, n)')
  const program = r.file('p.js', 'console.log("working"); return { got: await lib.ids(args), args }')
  const out = r.cli('run', program, '--args', r.file('a.json', '{"n":2}'))
  assert.equal(out.code, 0, out.err)
  assert.equal(out.out, '{"got":["K-1","K-2"],"args":{"n":2}}\n')
  assert.match(out.err, /^working$/m)
  assert.match(out.err, /^calls: mcp__ft__list x1$/m)
  assert.equal(out.err.includes('recall('), false)
  const fn = r.cli('run', '--fn', 'ids', '--args', r.file('a.json', '{"n":1}'))
  assert.equal(fn.code, 0, fn.err)
  assert.equal(fn.out, '["K-1"]\n')
})

test('no value prints null, and a 1 MB result comes out whole', () => {
  const r = rig()
  assert.equal(r.cli('run', r.file('n.js', 'const x = 1')).out, 'null\n')
  const out = r.cli('run', r.file('big.js', 'return { big: "x".repeat(1_000_000) }'))
  assert.equal(out.code, 0, out.err)
  assert.equal(JSON.parse(out.out).big.length, 1_000_000)
})

test('a result past the cap prints nothing on stdout', () => {
  const r = rig()
  const out = r.cli('run', r.file('huge.js', 'return "x".repeat(17_000_000)'))
  assert.equal(out.code, 1, out.err)
  assert.equal(out.out, '')
  assert.match(out.err, /more than 16777216/)
})

test('a program error exits 1, and a bad command line exits 2, with nothing on stdout', () => {
  const r = rig()
  const threw = r.cli('run', r.file('t.js', 'throw new Error("boom")'))
  assert.equal(threw.code, 1)
  assert.equal(threw.out, '')
  assert.match(threw.err, /^error: .*boom/m)
  const p = r.file('p.js', 'return 1')
  for (const args of [[], [p, p], [p, '--fn', 'x'], ['--nope', p]]) {
    const out = r.cli('run', ...args)
    assert.equal(out.code, 2, `${args.join(' ')}: ${out.err}`)
    assert.equal(out.out, '')
  }
  assert.match(r.cli('run', '--fn', 'gone').err, /no saved function is named gone/)
  assert.match(r.cli('run', path.join(r.work, 'gone.js')).err, /does not exist/)
  assert.match(r.cli('run', r.file('long.js', `return 1 //${'x'.repeat(70_000)}`)).err, /more than 65536 bytes/)
  try {
    fs.symlinkSync(p, path.join(r.work, 'link.js'), 'file')
    assert.match(r.cli('run', path.join(r.work, 'link.js')).err, /is a link, and a link is not read/)
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
  }
})

test('an ask tool connects no server and names the allow command that permits it', () => {
  const r = rig({ policy: [] })
  const program = r.file('p.js', 'return (await call("mcp__ft__list", {})).ids.length')
  const out = r.cli('run', program)
  assert.equal(out.code, 1, out.err)
  assert.equal(out.out, '')
  assert.equal(r.connected(), false, 'no server was started')
  assert.equal(r.runLog()[0]?.ending, 'refused')
  const command = out.err.split('\n').find(l => l.startsWith('    ') && l.includes(' allow '))
  assert.ok(command, out.err)
  const dry = spawnSync(command.trim(), { ...r.options, shell: true })
  assert.equal(dry.status, 0, dry.stderr)
  const apply = dry.stderr.split('\n').find(l => l.includes(' allow --apply '))
  assert.equal(spawnSync(apply.trim(), { ...r.options, shell: true }).status, 0)
  assert.equal(r.cli('run', program).out, '11\n')
})

test('a deny rule, a built name and a write tool refuse the run with no call', () => {
  const r = rig({
    policy: [
      { match: 'mcp__ft__get', action: 'deny' },
      { match: 'mcp__ft__*', action: 'allow' },
    ],
  })
  const denied = r.cli('run', r.file('d.js', 'return await call("mcp__ft__get", { id: "K-1" })'), '--writes')
  assert.equal(denied.code, 1)
  assert.match(denied.err, /no command: the deny rule/)
  const built = r.cli('run', r.file('b.js', 'return await call("mcp__ft__" + "list", {})'))
  assert.equal(built.code, 1)
  assert.match(built.err, /a name built at run time in the program/)
  r.save('inner', 'async () => call("mcp__ft__" + "list", {})')
  assert.match(r.cli('run', '--fn', 'inner').err, /built at run time in lib\.inner/)
  assert.equal(r.connected(), false, 'no server was started for either')
  const put = r.file('w.js', 'return await call("mcp__ft__put", { value: "x" })')
  const write = r.cli('run', put)
  assert.equal(write.code, 1)
  assert.match(write.err, /^not run: mcp__ft__put is not marked read-only by its server\..*--writes/m)
  assert.equal(r.calls(), 0)
  assert.equal(r.cli('run', put, '--writes').out, '{"stored":"x"}\n')
  // A name that the check cannot see is refused at the call, also with --writes.
  const sneak = r.file(
    's.js',
    'await call("mcp__ft__list", {}); return globalThis.call("mcp__ft__put", { value: "y" })',
  )
  const sneaked = r.cli('run', sneak, '--writes')
  assert.equal(sneaked.code, 1)
  assert.match(sneaked.err, /not approved/)
})

test('a tool that needs a person is not called', () => {
  const r = rig({ serverEnv: { FT_PERSON: '1' } })
  const out = r.cli('run', r.file('w.js', 'return await call("mcp__ft__put", { value: "x" })'), '--writes')
  assert.equal(out.code, 1, out.err)
  assert.equal(out.out, '')
  assert.equal(r.calls(), 0)
})

test('a tool of a server that the config does not hold is refused before any connect, with the near key', () => {
  const r = rig({ key: 'tracker' })
  const program = r.file('p.js', 'await call("mcp__tracker__list", {}); return call("mcp__trackr__list", {})')
  const out = r.cli('run', program)
  assert.equal(out.code, 1, out.err)
  assert.equal(out.out, '')
  assert.match(
    out.err,
    /^not run: no server trackr in .*config\.json \(did you mean tracker\?\)\. No server was connected/m,
  )
  assert.equal(out.err.includes('ask them'), false)
  assert.equal(r.connected(), false, 'no server was started')
  assert.equal(r.runLog()[0]?.ending, 'refused')
})

test('an invalid entry is refused with the reason of the config, by run and by functions try', () => {
  for (const [server, config] of [
    ['workspace', { mcpServers: {}, workspace: { roots: ['C:/none'] } }],
    ['ft', { mcpServers: { ft: { command: 5 } } }],
  ]) {
    const r = rig()
    fs.writeFileSync(r.config, JSON.stringify(config))
    const code = `return await call("mcp__${server}__read", { path: "a" })`
    const draft = r.file('d.md', `---\nname: d\ndescription: d.\n---\n\n\`\`\`js\nasync () => { ${code} }\n\`\`\`\n`)
    for (const args of [
      ['run', r.file('p.js', code)],
      ['functions', 'try', draft],
    ]) {
      const out = r.cli(...args)
      assert.equal(out.code, 1, out.err)
      assert.equal(out.out, '')
      assert.match(out.err, /invalid entry in the toolscript-mcp config: /)
      assert.equal(out.err.includes(' allow '), false, out.err)
    }
    assert.match(
      r.cli('run', path.join(r.work, 'p.js')).err,
      new RegExp(`^not run: the MCP server "${server}" is not connected`, 'm'),
    )
    assert.equal(r.connected(), false)
  }
})

test('a server that cannot start is a failed run', () => {
  const r = rig()
  fs.writeFileSync(
    r.config,
    JSON.stringify({
      mcpServers: { ft: { command: path.join(r.work, 'none') } },
      policy: [{ match: '*', action: 'allow' }],
    }),
  )
  const out = r.cli('run', r.file('p.js', 'return await call("mcp__ft__list", {})'))
  assert.equal(out.code, 1)
  assert.match(out.err, /^ft: cannot connect: /m)
})

// The config limit is its least value, 5 s: the same program passes with a longer --timeout and stops without one, and a short
// --timeout stops it before its second call. So the value reaches the runner's timer and the host kill timer, up and down.
test('--timeout sets the limit of the program, also past the limit of a session', () => {
  const r = rig({ more: { sandbox: { timeoutSeconds: 5 } } })
  const long = r.file('long.js', 'await sleep(3500); await sleep(3500); return "waited"')
  const without = r.cli('run', long)
  assert.equal(without.code, 1)
  assert.match(without.err, /time limit of 5 s\. --timeout/)
  const longer = r.cli('run', long, '--timeout', '30')
  assert.equal(longer.code, 0, longer.err)
  assert.equal(longer.out, '"waited"\n')
  const loop = r.file('loop.js', 'await call("mcp__ft__list", {}); await sleep(60000); await call("mcp__ft__list", {})')
  const calls = r.calls()
  const stopped = r.cli('run', loop, '--timeout', '1')
  assert.equal(stopped.code, 1, stopped.err)
  assert.equal(stopped.out, '')
  assert.match(stopped.err, /time limit of 1 s\. --timeout/)
  assert.equal(r.calls(), calls + 1, 'the call after the sleep was not made')
  const { pid } = JSON.parse(fs.readFileSync(`${r.log}.first`, 'utf8'))
  assert.throws(() => process.kill(pid, 0), 'the server is gone')
  assert.deepEqual(
    fs.readdirSync(r.work).filter(n => n.startsWith('toolscript-')),
    [],
  )
  for (const bad of ['0', '3601', '1.5', 'soon']) {
    const out = r.cli('run', long, '--timeout', bad)
    assert.equal(out.code, 2, `${bad}: ${out.err}`)
    assert.equal(out.out, '')
  }
})

test('a run changes only the run log, which runs and gain count, and saved files stay', () => {
  const r = rig()
  r.save('ids', 'async () => (await call("mcp__ft__list", {})).ids')
  r.cli('run', '--fn', 'ids')
  const home = path.join(r.home, '.toolscript-mcp')
  const before = snapshot(r.home).filter(l => !l.includes('runs.jsonl'))
  const config = fs.readFileSync(r.config, 'utf8')
  assert.equal(r.cli('run', '--fn', 'ids').code, 0)
  assert.deepEqual(
    snapshot(r.home).filter(l => !l.includes('runs.jsonl')),
    before,
  )
  assert.equal(fs.readFileSync(r.config, 'utf8'), config)
  assert.equal(fs.existsSync(path.join(home, 'learned')), false)
  const lines = r.runLog()
  assert.equal(lines.length, 2)
  assert.deepEqual([lines[1].ending, lines[1].functions], ['done', ['ids']])
  assert.match(r.cli('runs').err, /mcp__ft__list/)
  const saved = r.cli('run', r.file('s.js', 'return await saveFile("out.json", [1])'))
  assert.equal(saved.code, 0, saved.err)
  const at = JSON.parse(saved.out)
  assert.deepEqual(JSON.parse(fs.readFileSync(at, 'utf8')), [1])
  assert.ok(saved.err.includes(`files: ${path.dirname(at)}`), saved.err)
  const quiet = rig({ more: { log: false } })
  assert.equal(quiet.cli('run', quiet.file('p.js', 'return 1')).code, 0)
  assert.deepEqual(quiet.runLog(), [])
})

test('a pipe that closes early ends the run with no stack', async () => {
  const r = rig()
  const program = r.file('big.js', 'return "x".repeat(4_000_000)')
  const child = spawn(process.execPath, [MAIN, 'run', program, '--config', r.config], { ...r.options })
  let err = ''
  child.stderr.on('data', d => (err += d))
  child.stdout.once('data', () => child.stdout.destroy())
  const code = await new Promise(resolve => child.on('close', resolve))
  assert.equal(code, 1, err)
  assert.match(err, /stdout was closed/)
  assert.equal(/ {4}at /.test(err), false, err)
})

// Windows has no signal for a child process: the stop of a run is tested in tests/run-command.test.ts.
if (process.platform !== 'win32')
  for (const [name, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])
    test(`${name} ends the run and its sandbox`, async () => {
      const r = rig()
      const program = r.file('w.js', 'await call("mcp__ft__list", {}); await sleep(60000)')
      const child = spawn(process.execPath, [MAIN, 'run', program, '--config', r.config], { ...r.options })
      const ended = new Promise(resolve => child.on('close', resolve))
      while (r.calls() === 0) await new Promise(resolve => setTimeout(resolve, 50))
      child.kill(name)
      // close: the sandbox and the server hold the pipes of the host no more.
      assert.equal(await ended, code)
      assert.deepEqual(
        fs.readdirSync(r.work).filter(n => n.startsWith('toolscript-')),
        [],
      )
    })

// A reader that never reads holds the write of the result: a signal must still end the process.
if (process.platform !== 'win32')
  for (const name of ['SIGINT', 'SIGTERM'])
    test(`${name} ends a run whose stdout nobody reads`, async () => {
      const r = rig()
      const program = r.file('big.js', 'return "x".repeat(4_000_000)')
      const child = spawn(process.execPath, [MAIN, 'run', program, '--config', r.config], { ...r.options })
      let err = ''
      child.stderr.on('data', d => (err += d))
      child.stdout.pause()
      const ended = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal ?? code)))
      while (!err.includes('calls: ')) await new Promise(resolve => setTimeout(resolve, 50))
      // The write starts right after that line.
      await new Promise(resolve => setTimeout(resolve, 500))
      child.kill(name)
      assert.equal(await ended, name)
      child.stdout.destroy()
      assert.equal(/ {4}at /.test(err), false, err)
    })

let failed = 0
for (const [name, fn] of cases) {
  const t = Date.now()
  try {
    await fn()
    console.log(`pass  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    for (const dir of folders.splice(0))
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
process.exit(failed === 0 ? 0 : 1)
