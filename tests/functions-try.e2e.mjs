// `toolscript-mcp functions check` and `functions try` on the built host (dist/host/main.js), in separate processes, with a temp HOME, a temp
// config and a small server of its own (tests/functions-try-server.mjs). Run `npm run build` first.
//
//   node tests/functions-try.e2e.mjs
//
// A draft outside the function folder returns its value, a function of 12 calls counts them, an `ask` tool makes no call, a write tool is
// not run without `--writes`, a taken name is refused, `check` starts no server, and the hash of a draft equals the hash of the same bytes
// saved. No real config, `~/.claude.json` or function folder is read: every path is in a temp folder.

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

const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-try-e2e-${name}-`)))
  folders.push(dir)
  return dir
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const fileText = (name, description, code) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`

const ADD = fileText('add', 'Adds.', 'async ({ a, b }) => a + b')
const DIGEST = fileText(
  'digest',
  'Digest.',
  'async () => { const { ids } = await call("mcp__ft__list", {}); const items = []; for (const id of ids) items.push(await call("mcp__ft__get", { id })); return items.length }',
)
const SHORT = fileText(
  'pair',
  'Pair.',
  'async () => { const { ids } = await call("mcp__ft__list", {}); return await call("mcp__ft__get", { id: ids[0] }) }',
)
const WRITES = fileText('store', 'Store.', 'async ({ value }) => call("mcp__ft__put", { value })')
const BUILT = fileText('built', 'Built.', 'async ({ n }) => call("mcp__ft__" + n, {})')

/** A rig: a temp HOME (its function folder is named by its parts, so no source text names a guarded folder), a config of the test server and a log. */
const rig = (
  policy = [{ match: 'mcp__ft__*', action: 'allow' }],
  { down = false, serverEnv = {}, server, runEnv = {} } = {},
) => {
  const home = tempDir('home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const work = tempDir('work')
  const log = path.join(work, 'calls.jsonl')
  const config = path.join(work, 'config.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        ft: down
          ? { command: path.join(work, 'no-such-command'), args: [] }
          : { command: process.execPath, args: [SERVER], env: { FT_LOG: log, ...serverEnv } },
        ...(server !== undefined && { [server.key]: { command: process.execPath, args: server.args } }),
      },
      policy,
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
    ...runEnv,
  })
  const functionsDir = path.join(home, '.toolscript-mcp', 'functions')
  const run = (...args) => {
    const started = Date.now()
    const r = spawnSync(process.execPath, [MAIN, 'functions', ...args, '--config', config], {
      env,
      cwd: work,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    })
    return { code: r.status, text: `${r.stdout}${r.stderr}`, ms: Date.now() - started }
  }
  const draft = (name, text) => {
    const file = path.join(work, `${name}.md`)
    fs.writeFileSync(file, text)
    return file
  }
  const argsFile = value => {
    const file = path.join(work, 'args.json')
    fs.writeFileSync(file, JSON.stringify(value))
    return file
  }
  const save = (name, text) => {
    fs.mkdirSync(functionsDir, { recursive: true })
    const file = path.join(functionsDir, `${name}.md`)
    fs.writeFileSync(file, text)
    return file
  }
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0)
  return { home, work, log, config, run, draft, argsFile, save, calls, functionsDir }
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

test('a draft that does not compile is exit 1 with the line in the file, no source line and no server', async () => {
  const r = rig(undefined, { down: true })
  const file = r.draft('add', fileText('add', 'Adds.', 'async () => {\n  const a = 1  const b = 2\n}'))
  for (const sub of ['check', 'try']) {
    const out = r.run(sub, file)
    assert.equal(out.code, 1, out.text)
    assert.match(out.text, /lib\.add does not compile: Unexpected token 'const', at line 8 of the file/)
    assert.doesNotMatch(out.text, /const b|cannot connect/)
  }
  assert.equal(r.calls(), 0)
})

test('a draft outside the function folder returns its value, with the hash of the file', async () => {
  const r = rig()
  const file = r.draft('add', ADD)
  const out = r.run('try', file, '--args', r.argsFile({ a: 2, b: 3 }))
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^ok \(\d+\.\d s\)$/m)
  assert.match(out.text, /^result: 5\b/m)
  assert.match(out.text, /^calls: none$/m)
  assert.ok(out.text.includes(`sha256: ${sha(fs.readFileSync(file))}`))
  assert.ok(!out.text.includes('async'), 'no code on the output')
  assert.ok(!fs.existsSync(r.functionsDir), 'no function file was written')
})

test('a function of 2 calls and one of 12 calls count their calls for each tool', async () => {
  const r = rig()
  const two = r.run('try', r.draft('pair', SHORT))
  assert.equal(two.code, 0, two.text)
  assert.match(two.text, /^calls: mcp__ft__list x1, mcp__ft__get x1$/m)
  const twelve = r.run('try', r.draft('digest', DIGEST))
  assert.equal(twelve.code, 0, twelve.text)
  assert.match(twelve.text, /^calls: mcp__ft__list x1, mcp__ft__get x11$/m)
  assert.match(twelve.text, /^result: 11\b/m)
})

test('an ask tool makes no call, and the run says that it cannot ask', async () => {
  const r = rig([
    { match: 'mcp__ft__get', action: 'ask' },
    { match: 'mcp__ft__*', action: 'allow' },
  ])
  const out = r.run('try', r.draft('pair', SHORT))
  assert.equal(out.code, 1, out.text)
  assert.match(out.text, /^failed /m)
  assert.ok(out.text.includes('cannot ask the person'), out.text)
  assert.match(out.text, /^calls: none$/m)
  assert.equal(r.calls(), 0)
})

test('a deny rule on a tool of the function refuses the run and names lib.<name>, with no call', async () => {
  const r = rig([
    { match: 'mcp__ft__get', action: 'deny' },
    { match: 'mcp__ft__*', action: 'allow' },
  ])
  const out = r.run('try', r.draft('pair', SHORT))
  assert.equal(out.code, 1, out.text)
  assert.ok(out.text.includes('lib.pair, line 1: mcp__ft__get is denied'), out.text)
  assert.equal(r.calls(), 0)
})

test('a name built at run time is refused with the usual text, and no call is made', async () => {
  const r = rig()
  const out = r.run('try', r.draft('built', BUILT), '--args', r.argsFile({ n: 'put' }))
  assert.equal(out.code, 1, out.text)
  assert.match(out.text, /names built at run time: yes/)
  assert.match(out.text, /^not approved: a name built at run time/m)
  assert.equal(r.calls(), 0)
})

test('a write tool is not run without --writes, and is run with it', async () => {
  const r = rig()
  const file = r.draft('store', WRITES)
  const args = r.argsFile({ value: 'x' })
  const refused = r.run('try', file, '--args', args)
  assert.equal(refused.code, 1, refused.text)
  assert.match(refused.text, /^not run: mcp__ft__put is not marked read-only by its server\..*--writes/m)
  assert.equal(r.calls(), 0)
  const ran = r.run('try', file, '--args', args, '--writes')
  assert.equal(ran.code, 0, ran.text)
  assert.match(ran.text, /^calls: mcp__ft__put x1$/m)
  assert.equal(r.calls(), 1)
})

const LATE = fileText('late', 'Late.', 'async () => call("mcp__ft__late", {})')

test('a tool that a relist adds without a mark is refused without --writes, and run with it', async () => {
  const r = rig(undefined, { serverEnv: { FT_LATE: '1' } })
  const file = r.draft('late', LATE)
  const refused = r.run('try', file)
  assert.equal(refused.code, 1, refused.text)
  assert.match(refused.text, /not marked read-only by its server/)
  assert.equal(r.calls(), 0, 'no call reached the server')
  const ran = r.run('try', file, '--writes')
  assert.equal(ran.code, 0, ran.text)
  assert.match(ran.text, /^calls: mcp__ft__late x1$/m)
})

test('a tool that loses its read-only mark in a list change is refused without --writes, and run with it', async () => {
  const r = rig(undefined, { serverEnv: { FT_STRIP: '1' } })
  const file = r.draft('pair', SHORT)
  const refused = r.run('try', file)
  assert.equal(refused.code, 1, refused.text)
  assert.match(refused.text, /mcp__ft__get is not marked read-only by its server/)
  assert.equal(r.calls(), 1, 'only the list call reached the server')
  const ran = r.run('try', file, '--writes')
  assert.equal(ran.code, 0, ran.text)
  assert.match(ran.text, /^calls: mcp__ft__list x1, mcp__ft__get x1$/m)
})

const MODERN = fileText('modern', 'Modern.', 'async () => call("mcp__m__echo", {})')
const modernRig = runEnv =>
  rig(
    [
      { match: 'mcp__ft__*', action: 'allow' },
      { match: 'mcp__m__*', action: 'allow' },
    ],
    {
      runEnv,
      server: { key: 'm', args: [path.join(ROOT, 'tests', 'modern-server.mjs'), 'modern'] },
    },
  )

test('a server of the 2026-07-28 protocol only connects on auto, as a session does', async () => {
  for (const env of [{}, { TOOLSCRIPT_PROTOCOL: 'auto' }]) {
    const r = modernRig(env)
    const out = r.run('try', r.draft('modern', MODERN), '--writes')
    assert.equal(out.code, 0, out.text)
    assert.match(out.text, /^calls: mcp__m__echo x1$/m)
  }
})

test('TOOLSCRIPT_LEGACY_SERVERS and TOOLSCRIPT_PROTOCOL=legacy keep a trial on the old protocol, which a modern-only server refuses', async () => {
  for (const env of [{ TOOLSCRIPT_LEGACY_SERVERS: 'm' }, { TOOLSCRIPT_PROTOCOL: 'legacy' }]) {
    const r = modernRig(env)
    const out = r.run('try', r.draft('modern', MODERN), '--writes')
    assert.equal(out.code, 1, out.text)
    assert.match(out.text, /^m: cannot connect/m)
  }
})

test('a taken name is refused, and the saved file itself checks', async () => {
  const r = rig()
  r.save('add', ADD)
  const other = r.draft('other', ADD)
  const refused = r.run('check', other)
  assert.equal(refused.code, 1, refused.text)
  assert.ok(refused.text.includes('the name add is taken by the function file add.md'), refused.text)
  assert.equal(r.run('try', other, '--args', r.argsFile({ a: 1, b: 1 })).code, 1)
  const saved = r.run('check', path.join(r.functionsDir, 'add.md'))
  assert.equal(saved.code, 0, saved.text)
})

test('two files with one name: the first in name order checks, the other and a draft are taken by it', async () => {
  const r = rig()
  const a = r.save('a', fileText('x', 'First.', 'async () => 1'))
  const b = r.save('b', fileText('x', 'Second.', 'async () => 2'))
  const first = r.run('check', a)
  assert.equal(first.code, 0, first.text)
  assert.equal(r.run('try', a).code, 0)
  const second = r.run('check', b)
  assert.equal(second.code, 1, second.text)
  assert.ok(second.text.includes('the name x is taken by the function file a.md'), second.text)
  const outside = r.run('check', r.draft('x', fileText('x', 'Third.', 'async () => 3')))
  assert.equal(outside.code, 1, outside.text)
  assert.ok(outside.text.includes('taken by the function file a.md'), outside.text)
})

test('a function file past the cap of 64 files is not read by a session, so check refuses it', async () => {
  const r = rig()
  for (let i = 0; i < 64; i++) r.save(`f${String(i).padStart(2, '0')}`, fileText(`f${i}`, 'Filler.', 'async () => 1'))
  const past = r.save('zzz', fileText('zzz', 'Past the cap.', 'async () => 1'))
  const out = r.run('check', past)
  assert.equal(out.code, 1, out.text)
  assert.ok(out.text.includes('skipped by the reader'), out.text)
  assert.ok(!out.text.includes(r.home), out.text)
  assert.equal(r.run('check', r.save('f00', fileText('f0', 'Filler.', 'async () => 1'))).code, 0)
})

test('a file with a byte order mark checks like the same file without one', async () => {
  const r = rig()
  const out = r.run('check', r.draft('bom', `\uFEFF${ADD}`))
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^function: add$/m)
})

test('check starts no server, ends fast, and prints the decision of the policy for each tool', async () => {
  const r = rig([
    { match: 'mcp__ft__put', action: 'ask' },
    { match: 'mcp__ft__get', action: 'deny' },
    { match: 'mcp__ft__*', action: 'allow' },
  ])
  const file = r.draft(
    'pair',
    fileText(
      'pair',
      'Pair.',
      'async () => [await call("mcp__ft__list", {}), await call("mcp__ft__get", {}), await call("mcp__ft__put", {})]',
    ),
  )
  const out = r.run('check', file)
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^function: pair$/m)
  assert.match(out.text, /^call: lib\.pair\(\)$/m)
  assert.match(out.text, /^description: no description of its own: its description is shorter than 20 characters$/m)
  assert.match(out.text, /^tools: mcp__ft__list allow, mcp__ft__get deny, mcp__ft__put ask$/m)
  assert.match(out.text, /^names built at run time: no$/m)
  assert.equal(fs.existsSync(`${r.log}.first`), false, 'the server never got a message')
  assert.equal(fs.existsSync(r.log), false)
  assert.ok(out.ms < 5000, `${out.ms} ms`)
})

test('the hash of the draft equals the hash of the same bytes saved', async () => {
  const r = rig()
  const file = r.draft('add', ADD)
  const draft = r.run('check', file).text.match(/^sha256: ([0-9a-f]{64})$/m)?.[1]
  const saved = r.save('add', fs.readFileSync(file))
  const again = r.run('check', saved).text.match(/^sha256: ([0-9a-f]{64})$/m)?.[1]
  assert.equal(draft, sha(fs.readFileSync(file)))
  assert.equal(again, draft)
})

test('a function that calls another saved function runs it', async () => {
  const r = rig()
  r.save('add', ADD)
  const file = r.draft('plus', fileText('plus', 'Plus.', 'async ({ a }) => lib.add({ a, b: 10 })'))
  const out = r.run('try', file, '--args', r.argsFile({ a: 5 }))
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^result: 15\b/m)
})

test('a name built at run time is refused before any server is connected, also beside a literal one', async () => {
  const r = rig()
  const sneak = r.draft(
    'sneak',
    fileText(
      'sneak',
      'Sneak.',
      'async () => { await call("mcp__ft__list", {}); return call("mcp__ft__" + "put", { value: "x" }) }',
    ),
  )
  const out = r.run('try', sneak)
  assert.equal(out.code, 1, out.text)
  assert.match(out.text, /^not approved: a name built at run time/m)
  assert.equal(r.calls(), 0, 'not even the literal call is made')
  assert.equal(fs.existsSync(`${r.log}.first`), false, 'no server was connected')
  // A saved function that the draft uses is read the same way.
  r.save('inner', fileText('inner', 'Inner.', 'async () => call("mcp__ft__" + "put", { value: "x" })'))
  const outer = r.draft('outer', fileText('outer', 'Outer.', 'async () => lib.inner()'))
  const used = r.run('try', outer, '--writes')
  assert.equal(used.code, 1, used.text)
  assert.match(used.text, /^not approved: a name built at run time in lib\.inner/m)
  assert.equal(r.calls(), 0)
})

test('a comment or a string that holds the word call, and tools as a key, do not make a function refused', async () => {
  const r = rig()
  const code =
    'async () => {\n  // call the list once, tools are not used\n  const ids = await call("mcp__ft__list", {})\n  return { tools: ids.ids.length, note: "call it" }\n}'
  const out = r.run('try', r.draft('quiet', fileText('quiet', 'Quiet.', code)))
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^names built at run time: no$/m)
  assert.match(out.text, /^calls: mcp__ft__list x1$/m)
})

// The static check misses a call through `globalThis.call` or a bracket. The host refuses, at the call, any tool that the code does not name as
// a literal (and any write tool without --writes), so a miss of the analysis fails closed.
for (const [label, body] of [
  ['globalThis.call with a built name', 'return globalThis.call("mcp__ft__" + "put", { value: "x" })'],
  ['an indirect call', 'return (0, globalThis.call)("mcp__ft__put", { value: "x" })'],
  ['a bracket-built call', 'return globalThis["ca" + "ll"]("mcp__ft__put", { value: "x" })'],
  ['a literal name through globalThis.call', 'return globalThis.call("mcp__ft__put", { value: "x" })'],
])
  test(`a tool that the code does not name as a literal call is refused at the call: ${label}`, async () => {
    const r = rig()
    const draft = r.draft(
      'sneak',
      fileText('sneak', 'Sneak.', `async () => { await call("mcp__ft__list", {}); ${body} }`),
    )
    for (const flags of [[], ['--writes']]) {
      const out = r.run('try', draft, ...flags)
      assert.equal(out.code, 1, out.text)
      assert.match(out.text, /^failed /m)
      assert.ok(out.text.includes('mcp__ft__put'), out.text)
      assert.ok(out.text.includes('not approved'), out.text)
    }
    // The literal list is the only call that reached the server, in both runs.
    assert.deepEqual(
      fs
        .readFileSync(r.log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l).tool),
      ['list', 'list'],
    )
  })

test('a literal read still runs when the gate is on, and a literal write runs with --writes', async () => {
  const r = rig()
  assert.equal(r.run('try', r.draft('pair', SHORT)).code, 0)
  const store = r.draft('store', WRITES)
  assert.equal(r.run('try', store, '--args', r.argsFile({ value: 'x' }), '--writes').code, 0)
  assert.equal(r.calls(), 3)
})

test('the write gate checks the function that runs: the first file of a name wins, as in a session', async () => {
  const r = rig()
  fs.mkdirSync(r.functionsDir, { recursive: true })
  fs.writeFileSync(
    path.join(r.functionsDir, 'a.md'),
    fileText('helper', 'Helper.', 'async () => call("mcp__ft__put", { value: "x" })'),
  )
  fs.writeFileSync(
    path.join(r.functionsDir, 'b.md'),
    fileText('helper', 'Helper.', 'async () => call("mcp__ft__list", {})'),
  )
  const outer = r.draft('outer', fileText('outer', 'Outer.', 'async () => lib.helper()'))
  const out = r.run('try', outer)
  assert.equal(out.code, 1, out.text)
  assert.match(out.text, /^not run: mcp__ft__put is not marked read-only/m)
  assert.equal(r.calls(), 0)
})

test('the result is shown as lines, with no footer of the run', async () => {
  const r = rig()
  const draft = r.draft(
    'lines',
    fileText(
      'lines',
      'Lines.',
      'async () => { await call("mcp__ft__list", {}); await call("mcp__ft__get", { id: "K-1" }); return "one\\ntwo" }',
    ),
  )
  const out = r.run('try', draft)
  assert.equal(out.code, 0, out.text)
  assert.match(out.text, /^result: "one\\ntwo"$/m)
  assert.equal(out.text.includes('MCP call'), false, out.text)
  assert.equal(out.text.includes('recall('), false)
  assert.equal(out.text.includes('\\u000a'), false)
  const failed = r.run(
    'try',
    r.draft('boom', fileText('boom', 'Boom.', 'async () => { throw new Error("first line\\nsecond line") }')),
  )
  assert.equal(failed.code, 1)
  assert.match(failed.text, /^error: .*first line$/m)
  assert.match(failed.text, /^ {2}second line/m)
  assert.equal(failed.text.includes('MCP call'), false)
})

test('bad files and bad arguments stop with a reason and no run', async () => {
  const r = rig()
  const big = r.draft('big', ADD + `${'x'.repeat(70_000)}`)
  assert.match(r.run('check', big).text, /is \d+ bytes, more than 65536 bytes/)
  assert.match(
    r.run('check', r.draft('nocode', '---\nname: nocode\ndescription: x.\n---\nno code\n')).text,
    /no js code block/,
  )
  assert.match(
    r.run('check', r.draft('long', fileText('long', 'Long.', `async () => '${'x'.repeat(8000)}'`))).text,
    /more than 8000/,
  )
  assert.match(r.run('check', path.join(r.work, 'missing.md')).text, /does not exist/)
  const link = path.join(r.work, 'link.md')
  const target = r.draft('real', ADD)
  try {
    fs.symlinkSync(target, link, 'file')
    assert.match(r.run('check', link).text, /is a link, and a link is not read/)
  } catch (error) {
    if (error?.code !== 'EPERM') throw error
  }
  const file = r.draft('add', ADD)
  assert.match(r.run('try', file, '--args', r.argsFile([1, 2])).text, /must hold one JSON object/)
  assert.match(r.run('try', file, '--args', path.join(r.work, 'nope.json')).text, /does not exist/)
  assert.equal(r.run('check', file, '--writes').code, 2)
  assert.equal(r.calls(), 0)
})

test('a server that is down is named, and nothing runs', async () => {
  const r = rig(undefined, { down: true })
  const out = r.run('try', r.draft('pair', SHORT))
  assert.equal(out.code, 1, out.text)
  assert.match(out.text, /^ft: cannot connect: /m)
})

test('the output holds no argument value, no env value and no code', async () => {
  const r = rig()
  const secret = 'SECRET-VALUE-12345'
  const out = r.run('try', r.draft('store', WRITES), '--args', r.argsFile({ value: secret }), '--writes')
  assert.equal(out.code, 0, out.text)
  // The result block is the function's own return value: it is shown, and every other line holds no argument value.
  const lines = out.text.split('\n')
  const from = lines.findIndex(l => l.startsWith('result: '))
  const to = lines.findIndex((l, k) => k > from && l.startsWith('sha256: '))
  const shown = lines.filter((_, k) => k < from || k >= to)
  assert.equal(
    shown.some(l => l.includes(secret) || l.includes('async')),
    false,
    shown.join('\n'),
  )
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
    for (const dir of folders.splice(0))
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
process.exit(failed === 0 ? 0 : 1)
