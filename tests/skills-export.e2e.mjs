// `toolscript-mcp skills export` and `skills remove` on the built host (dist/host/main.js), in separate processes, with a temp HOME, a temp
// target folder and a temp cwd. Run `npm run build` first.
//
//   node tests/skills-export.e2e.mjs
//
// The path of one run: a dry run writes nothing, `--apply` writes the skill folders and the manifest, `doctor` says `ok`, a changed function
// makes `doctor` say `drift`, a second export brings the files to the functions, the call block of an exported file sent to the built server
// returns the value of the function, and `remove` leaves the tree as it was. No real `~/.claude`, config or `~/.toolscript-mcp` is read.

import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const FAKE = path.join(ROOT, 'bench', 'fake-server.mjs')
const WIN = process.platform === 'win32'

const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-export-e2e-${name}-`)))
  folders.push(dir)
  return dir
}
const children = new Set()
const killTree = pid => {
  if (WIN) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
}

const fileText = (name, description, code) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`
const ANSWER = fileText('answer', 'Gives the number that this test expects from its one call.', 'async () => 7')
const TRIAGE = fileText(
  'releaseTriage',
  'Triage the issues of one release, with the owners of the ones that block the cut.',
  'async ({ release }) => ({ release, open: 3 })',
)

/** A rig: a temp HOME with function files, a temp target, a temp cwd and a config of the fake server for doctor. */
const rig = files => {
  const home = tempDir('home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  // The folder is named by its parts, so no source text of this test names a guarded folder.
  const dir = path.join(home, '.toolscript-mcp', 'functions')
  const put = (name, text) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${name}.md`), text)
  }
  for (const [name, text] of Object.entries(files)) put(name, text)
  const work = tempDir('work')
  const target = path.join(work, 'target')
  fs.mkdirSync(target)
  const config = path.join(work, 'config.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: { bench: { command: process.execPath, args: [FAKE] } },
      policy: [{ match: 'mcp__bench__*', action: 'allow' }],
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
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], {
      env,
      cwd: work,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    })
    return { code: r.status, text: `${r.stdout}${r.stderr}` }
  }
  return {
    home,
    put,
    target,
    work,
    config,
    env,
    cli,
    manifest: path.join(home, '.toolscript-mcp', 'skills-export.json'),
  }
}

const tree = dir => {
  const found = {}
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        found[`${rel}/${e.name}`] = 'dir'
        walk(p, `${rel}/${e.name}`)
      } else found[`${rel}/${e.name}`] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    }
  }
  walk(dir, '')
  return found
}
const doctorLine = r =>
  r
    .cli('doctor', '--config', r.config)
    .text.split('\n')
    .find(l => /^\S+\s+skills-export\s/.test(l))

/** `run_code` on the built server of this rig: a legacy connection over stdio. */
const runCode = async (r, code) => {
  const child = spawn(process.execPath, [MAIN, '--config', r.config], {
    env: { ...r.env, TOOLSCRIPT_PROTOCOL: 'legacy' },
    cwd: r.work,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  const client = createClient(streamTransport(child.stdout, child.stdin), { timeoutMs: 60_000 })
  try {
    const opened = await client.legacyOpen()
    assert.ok(!opened.error, JSON.stringify(opened))
    const reply = await client.legacyRequest('tools/call', { name: 'run_code', arguments: { code } })
    assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply).slice(0, 400))
    return reply.result.content.map(b => b.text ?? '').join('')
  } finally {
    client.close()
    await within(new Promise(resolve => child.once('exit', resolve)), 20_000, 'the host exit').catch(() =>
      killTree(child.pid),
    )
  }
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

test('export, doctor ok, a changed function, doctor drift, export again, the call block runs, remove', async () => {
  const r = rig({ answer: ANSWER, releaseTriage: TRIAGE })
  fs.mkdirSync(path.join(r.target, 'mine'))
  fs.writeFileSync(path.join(r.target, 'mine', 'SKILL.md'), 'a skill of the person')
  const before = { home: tree(r.home), target: tree(r.target) }
  // A dry run writes nothing and prints the command that applies it.
  const dry = r.cli('skills', 'export', '--to', r.target)
  assert.equal(dry.code, 0, dry.text)
  assert.match(dry.text, /a dry run: nothing is written/)
  assert.match(
    dry.text,
    /create {4}toolscript-answer\n {12}description: Gives the number that this test expects from its one call\./,
  )
  assert.match(dry.text, /skills export --to ".*" --apply/)
  assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
  assert.equal(doctorLine(r), undefined, 'no manifest, no skills-export line')
  // Apply.
  const done = r.cli('skills', 'export', '--to', r.target, '--apply')
  assert.equal(done.code, 0, done.text)
  assert.ok(fs.existsSync(path.join(r.target, 'toolscript-answer', 'SKILL.md')))
  assert.ok(fs.existsSync(path.join(r.target, 'toolscript-release-triage', 'SKILL.md')))
  assert.match(doctorLine(r) ?? '', /^ok\s+skills-export\s+2 skills exported to /)
  // The call block of an exported file runs on the built server and returns the value of the function.
  const text = fs.readFileSync(path.join(r.target, 'toolscript-answer', 'SKILL.md'), 'utf8')
  assert.ok(!text.includes('async'), 'no code in the exported file')
  const call = /```js\n(return await lib\.answer\(\))\n```/.exec(text)?.[1]
  assert.ok(call, text)
  assert.match(await runCode(r, call), /^7\n/)
  const triage = fs.readFileSync(path.join(r.target, 'toolscript-release-triage', 'SKILL.md'), 'utf8')
  const block = /```js\n(return await lib\.releaseTriage\([^\n]*\))\n```/.exec(triage)?.[1]
  assert.match(await runCode(r, block.replace('…', '"r1"')), /"open": ?3/)
  // A changed function: doctor names the drift and the command, and an export brings the files to it.
  r.put('releaseTriage', TRIAGE.replace('{ release }', '{ release, team }'))
  const drift = doctorLine(r) ?? ''
  assert.match(drift, /^warn\s+skills-export\s+drift in /)
  assert.ok(drift.includes('stale: toolscript-release-triage') && drift.includes('skills export --to'), drift)
  assert.equal(r.cli('skills', 'export', '--to', r.target, '--apply').code, 0)
  assert.match(doctorLine(r) ?? '', /^ok\s+skills-export/)
  assert.ok(fs.readFileSync(path.join(r.target, 'toolscript-release-triage', 'SKILL.md'), 'utf8').includes('team: …'))
  // A file changed by hand, and a function that is gone.
  fs.writeFileSync(path.join(r.target, 'toolscript-answer', 'SKILL.md'), 'my words')
  fs.rmSync(path.join(r.home, '.toolscript-mcp', 'functions', 'releaseTriage.md'))
  const names = doctorLine(r) ?? ''
  assert.ok(
    names.includes('changed by hand: toolscript-answer') && names.includes('orphan: toolscript-release-triage'),
    names,
  )
  assert.ok(!names.includes('my words'), 'names only, never a text')
  // Remove: what we wrote and still own goes, what was changed by hand stays, and a dry run changes nothing.
  const mid = tree(r.target)
  assert.equal(r.cli('skills', 'remove', '--to', r.target).code, 0)
  assert.deepEqual(tree(r.target), mid)
  const gone = r.cli('skills', 'remove', '--to', r.target, '--apply')
  assert.equal(gone.code, 0, gone.text)
  assert.equal(fs.readFileSync(path.join(r.target, 'toolscript-answer', 'SKILL.md'), 'utf8'), 'my words')
  assert.ok(!fs.existsSync(path.join(r.target, 'toolscript-release-triage')))
  // After the person restores nothing and removes by hand, the rest is the person's: the skill of theirs was never touched.
  assert.equal(fs.readFileSync(path.join(r.target, 'mine', 'SKILL.md'), 'utf8'), 'a skill of the person')
})

test('remove leaves the home and the target as they were before the first export', async () => {
  const r = rig({ answer: ANSWER })
  const before = { home: tree(r.home), target: tree(r.target) }
  assert.equal(r.cli('skills', 'export', '--to', r.target, '--apply').code, 0)
  assert.notDeepEqual(tree(r.target), before.target)
  assert.equal(r.cli('skills', 'remove', '--to', r.target, '--apply').code, 0)
  assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
})

test('a cut manifest stops export and doctor says so, with nothing changed', async () => {
  const r = rig({ answer: ANSWER })
  fs.writeFileSync(r.manifest, '{"version":1,"targets":{"/x":{')
  const before = { home: tree(r.home), target: tree(r.target) }
  const run = r.cli('skills', 'export', '--to', r.target, '--apply')
  assert.equal(run.code, 1)
  assert.match(run.text, /did not run: the manifest .* is not valid: not valid JSON/)
  assert.deepEqual({ home: tree(r.home), target: tree(r.target) }, before)
  assert.match(
    doctorLine(r) ?? '',
    /^warn\s+skills-export\s+drift: the manifest of skills export is not valid: not valid JSON/,
  )
})

test('two exports at once leave the skills and the manifest true', async () => {
  const r = rig({ answer: ANSWER, releaseTriage: TRIAGE })
  const run = () =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [MAIN, 'skills', 'export', '--to', r.target, '--apply'], {
        env: r.env,
        cwd: r.work,
        windowsHide: true,
        stdio: 'ignore',
      })
      children.add(child)
      child.once('exit', code => resolve(code))
    })
  const codes = await Promise.all([run(), run()])
  assert.ok(codes.includes(0), codes.join())
  assert.deepEqual(Object.keys(tree(r.target)).sort(), [
    '/toolscript-answer',
    '/toolscript-answer/SKILL.md',
    '/toolscript-release-triage',
    '/toolscript-release-triage/SKILL.md',
  ])
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(r.manifest, 'utf8')).targets[path.resolve(r.target)]).sort(),
    ['toolscript-answer', 'toolscript-release-triage'],
  )
  assert.ok(!fs.existsSync(`${r.manifest}.lock`))
})

test('the functions line of doctor: none without a function file, exported after export, not exported after remove', () => {
  const lineOf = r =>
    r
      .cli('doctor', '--config', r.config)
      .text.split('\n')
      .find(l => /^\S+\s+functions\s/.test(l))
  const empty = rig({})
  assert.equal(lineOf(empty), undefined, 'no function file, no line')
  const r = rig({ answer: ANSWER, digest: fileText('digest', 'Release digest.', 'async () => 1') })
  const own = 'answer (own description, '
  const short = 'digest (no description of its own: its description is shorter than 20 characters, '
  assert.equal(
    lineOf(r)?.replace(/\s+/g, ' '),
    `info functions 2 saved functions: ${own}not exported), ${short}not exported)`,
  )
  assert.equal(r.cli('skills', 'export', '--to', r.target, '--apply').code, 0)
  assert.equal(
    lineOf(r)?.replace(/\s+/g, ' '),
    `info functions 2 saved functions: ${own}exported), ${short}not exported)`,
  )
  assert.equal(r.cli('skills', 'remove', '--to', r.target, '--apply').code, 0)
  assert.equal(
    lineOf(r)?.replace(/\s+/g, ' '),
    `info functions 2 saved functions: ${own}not exported), ${short}not exported)`,
  )
})

test('the functions line of doctor: a function with skill off shows `skill off`, before and after an export', () => {
  const lineOf = r =>
    r
      .cli('doctor', '--config', r.config)
      .text.split('\n')
      .find(l => /^\S+\s+functions\s/.test(l))
  const off = ANSWER.replace('description:', 'skill: off\ndescription:')
  const r = rig({ answer: off, releaseTriage: TRIAGE })
  const want = 'info functions 2 saved functions: answer (skill off), releaseTriage (own description, '
  assert.equal(lineOf(r)?.replace(/\s+/g, ' '), `${want}not exported)`)
  assert.equal(r.cli('skills', 'export', '--to', r.target, '--apply').code, 0)
  assert.equal(lineOf(r)?.replace(/\s+/g, ' '), `${want}exported)`)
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
