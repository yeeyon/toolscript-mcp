// The skill /toolscript:functions on the built host (dist/host/main.js), in separate processes, with a temp HOME, a temp config and the small server of
// tests/functions-try-server.mjs. No model. Run `npm run build` first.
//
//   node tests/plugin-functions.e2e.mjs
//
// The expected function files of fixture A (release-digest) and of the read run of fixture C (risk-triage) pass `functions check` and `functions try`, print
// `description: skill off`, keep one SHA-256 from the draft to the saved file, and are skipped by `skills export`. The commands of the skill exist.
// No real config, `~/.claude.json`, function folder or skills folder is read: every path is in a temp folder.

import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const SERVER = path.join(ROOT, 'tests', 'functions-try-server.mjs')
const LOCAL = path.join(ROOT, 'tests', 'fixtures', 'local-skills')

const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-plugin-fn-${name}-`)))
  folders.push(dir)
  return dir
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')

/** A rig: a temp HOME (its function folder is named by its parts), a config of the test server, and a way to run the host. */
const rig = () => {
  const home = tempDir('home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const work = tempDir('work')
  const log = path.join(work, 'calls.jsonl')
  const config = path.join(work, 'config.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: { ft: { command: process.execPath, args: [SERVER], env: { FT_LOG: log } } },
      policy: [{ match: 'mcp__ft__*', action: 'allow' }],
    }),
  )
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
  const run = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], {
      env,
      cwd: work,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    })
    return { code: r.status, text: `${r.stdout}${r.stderr}` }
  }
  const functionsDir = path.join(home, '.toolscript-mcp', 'functions')
  const argsFile = value => {
    const file = path.join(work, 'args.json')
    fs.writeFileSync(file, JSON.stringify(value))
    return file
  }
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(l => JSON.parse(l).tool)
      : []
  return { home, work, config, run, functionsDir, argsFile, calls }
}

const A = path.join(LOCAL, 'release-digest.expected', 'releaseDigest.md')
const C = path.join(LOCAL, 'risk-triage.expected', 'riskRead.md')

const cases = []
const test = (name, fn) => cases.push([name, fn])

test('fixture A: check prints skill off, and try returns the 4 items with 1 list call and 4 get calls', async () => {
  const r = rig()
  const checked = r.run('functions', 'check', A, '--config', r.config)
  assert.equal(checked.code, 0, checked.text)
  assert.match(checked.text, /^function: releaseDigest$/m)
  assert.match(checked.text, /^call: lib\.releaseDigest\(\{ count: … \}\)$/m)
  assert.match(checked.text, /^description: skill off$/m)
  assert.match(checked.text, /^tools: mcp__ft__list allow, mcp__ft__get allow$/m)
  const tried = r.run('functions', 'try', A, '--args', r.argsFile({ count: 4 }), '--config', r.config)
  assert.equal(tried.code, 0, tried.text)
  assert.match(tried.text, /^ok \(\d+\.\d s\)$/m)
  assert.match(tried.text, /^calls: mcp__ft__list x1, mcp__ft__get x4$/m)
  assert.ok(tried.text.includes('item K-4'), tried.text)
  assert.deepEqual(r.calls(), ['list', 'get', 'get', 'get', 'get'])
})

test('fixture C, the read run: try returns the item at the position with 2 calls', async () => {
  const r = rig()
  const checked = r.run('functions', 'check', C, '--config', r.config)
  assert.equal(checked.code, 0, checked.text)
  assert.match(checked.text, /^description: skill off$/m)
  const tried = r.run('functions', 'try', C, '--args', r.argsFile({ position: 2 }), '--config', r.config)
  assert.equal(tried.code, 0, tried.text)
  assert.match(tried.text, /^calls: mcp__ft__list x1, mcp__ft__get x1$/m)
  assert.ok(tried.text.includes('item K-2'), tried.text)
})

test('the hash of the trial is the hash of the saved file (rule 26), and the saved file is the same function', async () => {
  const r = rig()
  const draft = path.join(r.work, 'toolscript-function-releaseDigest.md')
  fs.copyFileSync(A, draft)
  const tried = r.run('functions', 'try', draft, '--args', r.argsFile({ count: 2 }), '--config', r.config)
  assert.equal(tried.code, 0, tried.text)
  const want = sha(fs.readFileSync(draft))
  assert.ok(tried.text.includes(`sha256: ${want}`), tried.text)
  fs.mkdirSync(r.functionsDir, { recursive: true })
  const saved = path.join(r.functionsDir, 'releaseDigest.md')
  fs.copyFileSync(draft, saved)
  const again = r.run('functions', 'check', saved, '--config', r.config)
  assert.equal(again.code, 0, again.text)
  assert.ok(again.text.includes(`sha256: ${want}`), again.text)
  // The draft of a taken name is refused, as step 7 of the skill relies on.
  const taken = r.run('functions', 'check', draft, '--config', r.config)
  assert.equal(taken.code, 1, taken.text)
})

test('a saved function with skill: off is not exported, and doctor names it as skill off when it has the functions line', async () => {
  const r = rig()
  fs.mkdirSync(r.functionsDir, { recursive: true })
  fs.copyFileSync(A, path.join(r.functionsDir, 'releaseDigest.md'))
  const target = tempDir('target')
  const dry = r.run('skills', 'export', '--to', target)
  assert.equal(dry.code, 0, dry.text)
  assert.ok(dry.text.includes('not exported: releaseDigest (skill off)'), dry.text)
  assert.ok(!/\bcreate\b/.test(dry.text), dry.text)
  assert.deepEqual(fs.readdirSync(target), [])
  // The functions line of doctor comes with slice 1 of issue #278: when the host has it, it says skill off.
  const doctor = r.run('doctor', '--config', r.config)
  if (/\bfunctions\b[^\n]*releaseDigest/.test(doctor.text))
    assert.ok(doctor.text.includes('releaseDigest (skill off)'), doctor.text)
})

test('the commands of the skill exist: --version, tools, and the flags of functions try', async () => {
  const r = rig()
  const version = r.run('--version')
  assert.equal(version.code, 0, version.text)
  assert.match(version.text, /\d+\.\d+\.\d+/)
  const tools = r.run('tools', 'ft', '--config', r.config)
  assert.equal(tools.code, 0, tools.text)
  assert.ok(tools.text.includes('list') && tools.text.includes('get'), tools.text)
  // --writes is a flag of try: a read function runs the same with it.
  const writes = r.run('functions', 'try', A, '--args', r.argsFile({ count: 1 }), '--writes', '--config', r.config)
  assert.equal(writes.code, 0, writes.text)
})

let failed = 0
for (const [name, fn] of cases) {
  const started = Date.now()
  try {
    await fn()
    console.log(`pass  ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}\n${String(err?.stack ?? err).slice(0, 1500)}`)
  }
}
for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
process.exit(failed === 0 ? 0 : 1)
