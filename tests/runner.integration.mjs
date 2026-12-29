// Integration test for the real sandbox, under Node, on Linux, macOS and
// Windows. Starts runtime/runner.mjs with the host launcher (src/host/launch.ts)
// and answers its calls by writing reply files.
//
//   node tests/runner.integration.mjs

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const WINDOWS = process.platform === 'win32'

// MARK is a copy of the one in the runner and src/core/protocol.ts. The first case fails when a copy differs.
const MARK = '\u0001cm '

// The host gets this variable, and the sandbox process must not see it.
const SECRET = `fake-${randomUUID()}`
process.env.TOOLSCRIPT_TEST_SECRET = SECRET

// The host reads stdout with takeMessages and starts the runner with launch.
// Node 22.13 runs this file with no type stripping, so ask for it once and
// load the real modules.
let takeMessages, launch, sandboxCommand, makeExchangeDir, removeExchangeDir, LAYERS, KILL_GRACE_MS, RUNNER
try {
  ;({ takeMessages } = await import('../src/core/protocol.ts'))
  ;({ launch, sandboxCommand, makeExchangeDir, removeExchangeDir, LAYERS, KILL_GRACE_MS, RUNNER } = await import(
    '../src/host/launch.ts'
  ))
} catch (err) {
  if (process.env.TOOLSCRIPT_STRIP === '1' || err?.code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw err
  const again = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, TOOLSCRIPT_STRIP: '1' },
  })
  process.exit(again.status ?? 1)
}

const echo = m =>
  m.t === 'resources'
    ? { ok: true, value: [{ uri: 'file:///a.md', server: m.server ?? 'any' }] }
    : m.t === 'resource'
      ? { ok: true, value: [{ uri: m.uri, text: `text of ${m.server} ${m.uri}` }] }
      : m.t === 'save'
        ? { ok: true, value: { saved: m.name, data: m.data } }
        : m.t === 'read'
          ? { ok: true, value: m.encoding === undefined ? `text of ${m.path}` : `${m.encoding} of ${m.path}` }
          : m.t === 'recall'
            ? m.ref === 4
              ? { ok: true, value: { recalled: m.ref } }
              : { ok: false, error: `no result #${m.ref}` }
            : m.tool.endsWith('fail')
              ? { ok: false, error: 'boom' }
              : { ok: true, value: { tool: m.tool, args: m.args } }

// `runner` replaces the runner, to test what the launch allows the process.
// `node` and `env` are the launch options of the same name.
// An `answer` that returns undefined writes no reply: a call that never finishes.
const run = async (
  code,
  { timeoutMs = 5000, answer = echo, runner = RUNNER, env, node = process.execPath, lib } = {},
) => {
  const xdir = await makeExchangeDir()
  const started = performance.now()
  const { child, ended } = launch({
    node,
    runner,
    xdir,
    timeoutMs,
    code,
    lib,
    env,
  })
  let buffer = ''
  let stdout = ''
  let stderr = ''
  let calls = 0
  let outcome
  let closed = false
  child.stderr.on('data', d => (stderr += d))
  child.stdout.on('data', d => {
    stdout += d
    buffer += d
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (!line.startsWith(MARK)) continue
      const m = JSON.parse(line.slice(MARK.length))
      if (m.t === 'done' || m.t === 'error') outcome = m
      else {
        calls++
        const reply = answer(m)
        if (reply !== undefined)
          setTimeout(() => closed || fs.writeFileSync(path.join(xdir, `r${m.id}.json`), JSON.stringify(reply)), 10)
      }
    }
  })
  const ending = await ended
  closed = true
  const ms = performance.now() - started
  await removeExchangeDir(xdir)
  return { ending, ms, calls, outcome, stderr, stdout }
}

// Writes a script that replaces the runner to a temp dir, and gives f its path.
const withScript = async (source, f) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-script-'))
  try {
    fs.writeFileSync(path.join(dir, 'script.mjs'), source)
    return await f(path.join(dir, 'script.mjs'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Runs in place of the runner, with the same launch: it tries what a program
// that got out of the vm context could do, and returns each error code.
const PROBE = String.raw`
import fs from 'node:fs'
import net from 'node:net'
import cp from 'node:child_process'
import { Worker } from 'node:worker_threads'
const xdir = process.argv[2]
const { port, other } = JSON.parse(JSON.parse(fs.readFileSync(0, 'utf8')).code)
const attempt = async f => { try { await f(); return 'allowed' } catch (e) { return e.code ?? e.message } }
const result = {
  write: await attempt(() => fs.writeFileSync(xdir + '/probe.txt', 'x')),
  read: await attempt(() => fs.readFileSync(other)),
  spawn: await attempt(() => cp.execFileSync(process.execPath, ['-e', '1'])),
  worker: await attempt(() => new Worker('1', { eval: true }).terminate()),
  connect: await attempt(() => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve() })
    socket.on('error', reject)
  })),
  env: { ...process.env },
}
process.stdout.write('\u0001cm ' + JSON.stringify({ t: 'done', value: JSON.stringify(result), logs: [] }) + '\n')
`

const runProbe = async () => {
  const server = net.createServer(socket => socket.end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const input = JSON.stringify({ port: server.address().port, other: path.join(ROOT, 'package.json') })
    const r = await withScript(PROBE, runner => run(input, { runner }))
    assert.equal(r.outcome?.t, 'done', `the probe did not finish: ${JSON.stringify(r.ending)} ${r.stderr}`)
    return JSON.parse(r.outcome.value)
  } finally {
    server.close()
  }
}

// One launch answers every probe case.
let probed
const probe = () => (probed ??= runProbe())

// One busy loop answers the cases about how it ends.
let spun
const busyLoop = () => (spun ??= run('while (true) {}', { timeoutMs: 1000 }))

// LAYERS (src/host/launch.ts) says which network block this OS has. On Linux
// it needs a kernel that lets unshare make a user and network namespace. CI
// sets EXPECT_NETWORK_BLOCK, so a runner without the block fails.
const HAS_UNSHARE = (() => {
  try {
    execFileSync('unshare', ['-rn', 'true'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const NETWORK_BLOCK =
  LAYERS.network === 'sandbox-exec'
    ? { name: 'sandbox-exec', code: 'EPERM' }
    : LAYERS.network !== 'none' && HAS_UNSHARE
      ? { name: 'unshare -rn', code: 'ENETUNREACH' }
      : undefined
const NO_BLOCK_REASON =
  LAYERS.network === 'none' ? 'Windows has no network block' : 'unshare -rn does not work on this kernel'

/** A file of the repo, as text. */
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8')
const value = r => (r.outcome?.t === 'done' ? JSON.parse(r.outcome.value) : undefined)
const failure = r => (r.outcome?.t === 'error' ? r.outcome.message : undefined)

// A return of n characters must come back as one whole done line. takeMessages
// keeps a line only when it ends in a newline, the same rule as the host.
const wholeThroughPipe = async n => {
  const r = await run(`return ${JSON.stringify('x'.repeat(n))}`, { timeoutMs: 15_000 })
  const { messages, rest } = takeMessages(r.stdout)
  const done = messages.filter(m => m.t === 'done')
  assert.equal(
    done.length,
    1,
    `${JSON.stringify(r.ending)} stdout ${r.stdout.length} rest ${rest.length} newline ${r.stdout.endsWith('\n')}`,
  )
  assert.equal(JSON.parse(done[0].value).length, n)
}

// Cases that test the Linux and macOS launch script. Windows starts Node with no script.
const skipped = []
const posixOnly = (name, fn) => {
  if (!WINDOWS) return { [name]: fn }
  skipped.push(`${name}: Windows starts Node with no launch script`)
  return {}
}

const cases = {
  'the copies of MARK match': () => {
    assert.equal(MARK, '\u0001cm ')
    for (const file of ['runtime/runner.mjs', 'src/core/protocol.ts'])
      assert.match(read(file), /const MARK = '\\u0001cm '/, `MARK differs in ${file}`)
  },

  // The host reads only the kinds in RUNNER_FIELDS (src/core/protocol.ts) and drops any other.
  'the runner sends the kinds the host reads': () => {
    const table = read('src/core/protocol.ts').match(/const RUNNER_FIELDS = \{\n([\s\S]*?)\n\}/)
    assert.ok(table, 'RUNNER_FIELDS not found in src/core/protocol.ts')
    const known = table[1].split('\n').map(l => l.match(/^\s+(\w+):/)?.[1])
    const sent = [...read('runtime/runner.mjs').matchAll(/\bt: '(\w+)'/g)].map(m => m[1])
    assert.deepEqual([...new Set(sent)].sort(), [...known].sort())
  },

  'returns a value': async () => assert.equal(value(await run('return 1 + 1')), 2),

  'make it fail: a 200000-char return arrives whole through a pipe': async () => wholeThroughPipe(200_000),

  'make it fail: a 1000000-char return arrives whole through a pipe': async () => wholeThroughPipe(1_000_000),

  'parallel calls and console': async () => {
    const r = await run(`
      const [a, b] = await Promise.all([call("mcp__s__t", { n: 1 }), tools["a-b"].c({ n: 2 })])
      console.log("got", a.args.n + b.args.n)
      return [a.tool, b.tool]`)
    assert.deepEqual(value(r), ['mcp__s__t', 'mcp__a-b__c'])
    assert.deepEqual(r.outcome.logs, ['got 3'])
    assert.equal(r.calls, 2)
  },

  'a rejection that the program awaits later reaches its catch, and the run goes on': async () => {
    const r = await run(`
      const job = async () => { await sleep(10); throw new Error("early failure") }
      const p = job()
      await sleep(100)
      try { await p } catch (e) { return "caught: " + e.message }`)
    assert.equal(value(r), 'caught: early failure')
    assert.deepEqual(r.outcome.logs, [])
  },

  'a rejection that is still unhandled when the program ends is the error of the run': async () => {
    const r = await run(`
      console.log("a")
      for (let i = 1; i <= 5; i++) Promise.reject(new Error("lost " + i))
      return 1`)
    assert.equal(r.outcome.t, 'error')
    assert.match(r.outcome.message, /^Error: lost 1\n {4}at code\.js:3:\d+\nand 4 more\nThe program did not wait /)
    assert.deepEqual(r.outcome.logs, ['a', 'the program returned: 1'])
    const own = await run('Promise.reject(new Error("lost"))\nawait sleep(1)\nthrow new Error("own")')
    assert.match(own.outcome.message, /^Error: own\n/)
    assert.deepEqual(own.outcome.logs, ['unhandled rejection: Error: lost'])
  },

  'the value of a program that fails for a rejection is a console line, cut short': async () => {
    const r = await run(`console.log("a")\nPromise.reject(new Error("lost"))\nreturn { done: 2, pad: "x".repeat(300) }`)
    assert.equal(r.outcome.t, 'error')
    const [first, value] = r.outcome.logs
    assert.equal(first, 'a')
    assert.match(value, /^the program returned: \{"done":2,"pad":"x+$/)
    assert.equal(value.length, 'the program returned: '.length + 200)
  },

  'a program that can go no further after a rejection ends at once with it': async () => {
    const r = await run(`return await new Promise(async done => done(await call("mcp__s__fail")))`, {
      timeoutMs: 30000,
    })
    // The reason, not the time limit: the run ended before it.
    assert.match(r.outcome.message, /^Error: boom\nThe program did not wait /)
  },

  'a plain call that fails and that nothing awaits is the error of the run too': async () => {
    // Two calls, one after the other: when the second answers, both failures are in. After one, the last can still come.
    const r = await run(
      `["a", "b"].forEach(key => call("mcp__s__fail", { key }))\nawait call("mcp__s__t")\nawait call("mcp__s__t")\nreturn "moved 2"`,
    )
    assert.match(r.outcome.message, /^Error: boom\nand 1 more\nThe program did not wait /)
    assert.deepEqual(r.outcome.logs, ['the program returned: "moved 2"'])
    const own = await run(`call("mcp__s__fail").catch(() => {})\nawait call("mcp__s__t")\nreturn "ignored on purpose"`)
    assert.equal(value(own), 'ignored on purpose')
  },

  'a call that failed before the last answer is reported, also when its file came after the look for it': async () => {
    // Every file is there, and each look finds what `hidden` leaves: the answers come in one by one, the failure of call 1 last.
    const late = hidden => `const readFile = fs.readFileSync
const hidden = ${JSON.stringify(hidden)}
const count = Math.max(2, ...hidden.flat())
let look = -1
fs.readFileSync = (file, ...rest) => {
  const id = /r(\\d+)\\.json$/.exec(String(file))?.[1]
  if (id === undefined) return readFile(file, ...rest)
  // Start the schedule only at the first id of a pass, with every reply complete. A file can appear mid-pass.
  if (id === '1') {
    if (look < 0) {
      for (let i = 1; i <= count; i++) {
        const reply = String(file).replace(/r\\d+\\.json$/, 'r' + i + '.json')
        JSON.parse(readFile(reply, 'utf8'))
      }
    }
    look++
  }
  return look < 0 || hidden[look]?.includes(Number(id)) ? readFile('') : readFile(file, ...rest)
}
`
    const source = fs.readFileSync(RUNNER, 'utf8')
    const end = source.lastIndexOf('\nimport ')
    const at = source.indexOf('\n', end + 1) + 1
    const cases = [
      [[[1]], 'await call("mcp__s__t")'],
      [[[1, 3], [1]], 'await Promise.all([call("mcp__s__t"), call("mcp__s__t")])'],
    ]
    for (const [hidden, rest] of cases) {
      const r = await withScript(source.slice(0, at) + late(hidden) + source.slice(at), runner =>
        run(`call("mcp__s__fail")\n${rest}\nreturn "moved"`, { runner }),
      )
      assert.match(String(r.outcome.message), /^Error: boom\nThe program did not wait /, JSON.stringify(hidden))
    }
  },

  'a missing bracket names the end of the code, not a line that the program does not have': async () => {
    const r = await run('const a = [1].map(v => {\n  return v')
    assert.match(r.outcome.message, /^SyntaxError: .* \(at the end of the code\)$/)
    const inside = await run('const a = 1\nconst b = = 2\nreturn a')
    assert.match(inside.outcome.message, /^code\.js:2\n/)
  },

  'a handler that comes after the last answer, in the same turn, is in time': async () => {
    const r = await run(`
      const p = Promise.reject(new Error("later"))
      await call("mcp__s__t")
      return await p.catch(e => e.message)`)
    assert.equal(value(r), 'later')
  },

  'a reason or a thrown value that cannot be read does not end the runner': async () => {
    const r = await run(`
      Promise.reject({ toJSON() { throw 1 }, toString() { throw 2 } })
      Promise.reject(new Proxy({}, { getPrototypeOf() { throw 3 }, get() { throw 4 } }))
      return 1`)
    assert.match(r.outcome.message, /^\(the value cannot be read\)\nand 1 more\n/)
    const thrown = await run(
      'const e = new Error(); Object.defineProperty(e, "message", { get() { throw 1 } }); throw e',
    )
    assert.equal(thrown.outcome?.message, 'Error: the thrown value cannot be read')
    const lost = await run(
      'const e = new Error(); Object.defineProperty(e, "message", { get() { throw 1 } }); Promise.reject(e)',
    )
    assert.match(lost.outcome?.message, /^Error: the thrown value cannot be read\n/)
  },

  'console prints an Error, undefined, a Map and a Set as something to read': async () => {
    const r = await run(`
      try { await call("mcp__s__fail") } catch (e) { console.log("lookup failed:", e); console.error({ cause: e }) }
      console.log("value:", undefined, new Map([["a", 1]]), new Set([2]))
      const odd = Object.create(null)
      odd.odd = odd
      console.log(odd, { get x() { throw 1 } })
      return 1`)
    assert.equal(value(r), 1)
    assert.deepEqual(r.outcome.logs, [
      'lookup failed: Error: boom',
      '{"cause":"Error: boom"}',
      'value: undefined [["a",1]] [2]',
      '(the value cannot be read) [object Object]',
    ])
  },

  'an error gives the line of the program, and a thrown object its content': async () => {
    const r = await run('const a = 1\nconst b = 2\nnull.x')
    assert.match(r.outcome.message, /^TypeError: .*\n {4}at code\.js:3:6$/)
    const later = await run('await sleep(1)\n\nthrow new Error("boom")')
    assert.match(later.outcome.message, /^Error: boom\n {4}at code\.js:3:7$/)
    const inLib = await run('await lib.f()', { lib: { f: 'async () => {\n  null.x\n}' } })
    assert.match(inLib.outcome.message, /\(lib\/f\.js:2:8\)\n {4}at code\.js:1:11$/)
    const thrown = await run('throw { code: 404, message: "no such issue" }')
    assert.equal(thrown.outcome.message, '{"code":404,"message":"no such issue"}')
  },

  'a syntax error gives the line of the program and no frame of the runner': async () => {
    const r = await run('const a = 1\nconst b = = 2\nreturn a')
    assert.equal(r.outcome.message, "code.js:2\nconst b = = 2\n          ^\n\nSyntaxError: Unexpected token '='")
  },

  'a saved function that does not compile names the line of its code': async () => {
    const lib = { two: 'async () => {\n  const a = 1  const b = 2\n}', open: 'async () => {\n  return 1' }
    const two = await run('await lib.two()', { lib })
    assert.match(
      two.outcome.message,
      /^SyntaxError: lib\.two does not compile: Unexpected token 'const' \(line 2 of the code: const a = 1  const b = 2\)\n/,
    )
    const open = await run('await lib.open()', { lib })
    assert.match(open.outcome.message, /^SyntaxError: lib\.open does not compile: .*\(at the end of the code\)\n/)
    assert.equal(open.outcome.message.split('does not compile').length, 2)
  },

  'recall reads a kept result through the same bridge': async () => {
    const r = await run(`
      const kept = await recall(4)
      const gone = await recall(5).catch(e => e.message)
      const bad = await Promise.resolve().then(() => recall("4")).catch(e => e.name)
      return [kept, gone, bad]`)
    assert.deepEqual(value(r), [{ recalled: 4 }, 'no result #5', 'TypeError'])
  },

  'sleep waits, so a program can poll': async () => {
    const r = await run(`
      const t = Date.now()
      let polls = 0
      while ((await call("mcp__s__t", { n: polls })).args.n < 2) { polls++; await sleep(100) }
      return [polls, Date.now() - t >= 200]`)
    assert.deepEqual(value(r), [2, true])
    assert.equal(r.calls, 3)
  },

  'sleep refuses a wrong argument': async () => {
    const r = await run(`
      const bad = []
      for (const ms of ["100", -1, NaN, undefined]) bad.push(await Promise.resolve().then(() => sleep(ms)).catch(e => e.name))
      return bad`)
    assert.deepEqual(value(r), Array(4).fill('TypeError'))
  },

  'sleep cannot outlast the wall-clock limit': async () =>
    assert.match(failure(await run('await sleep(Infinity)', { timeoutMs: 500 })), /timeout/),

  'saveFile and readFile go through the host': async () => {
    const r = await run(`
      const saved = await saveFile("rows.csv", [{ a: 1 }])
      const text = await readFile("ids.txt")
      const bad = []
      for (const f of [() => saveFile(1, "x"), () => saveFile("a.json", undefined), () => readFile({})]) bad.push(await Promise.resolve().then(f).catch(e => e.name))
      return [saved, text, bad]`)
    assert.deepEqual(value(r), [
      { saved: 'rows.csv', data: [{ a: 1 }] },
      'text of ids.txt',
      ['TypeError', 'TypeError', 'TypeError'],
    ])
  },

  'readFile with "base64" sends the encoding, and any other second argument throws before a message is sent':
    async () => {
      const r = await run(`
      const bad = []
      for (const e of ["hex", 1, null]) bad.push(await Promise.resolve().then(() => readFile("a", e)).catch(x => x.name))
      return [await readFile("a", "base64"), await readFile("a", undefined), bad]`)
      assert.deepEqual(value(r), ['base64 of a', 'text of a', ['TypeError', 'TypeError', 'TypeError']])
      // The three bad calls sent nothing: only the two good reads reached the host.
      assert.equal(takeMessages(r.stdout).messages.filter(m => m.t === 'read').length, 2)
    },

  'resources and readResource go through the host': async () => {
    const r = await run(`
      const [list, all, contents] = await Promise.all([resources("docs"), resources(), readResource("docs", "file:///a.md")])
      const bad = []
      for (const f of [() => resources(1), () => readResource("docs")]) bad.push(await Promise.resolve().then(f).catch(e => e.name))
      return [list[0].server, all[0].server, contents[0].text, bad]`)
    assert.deepEqual(value(r), ['docs', 'any', 'text of docs file:///a.md', ['TypeError', 'TypeError']])
  },

  'lib runs the saved functions it gets, and nothing else': async () => {
    const lib = {
      twice: 'async ({ n }) => { const r = await call("mcp__s__t", { n }); return r.args.n * 2 }',
      viaOther: 'async ({ n }) => (await lib.twice({ n })) + 1',
      broken: 'async () => {',
      'bad name': 'async () => 1',
    }
    const r = await run(
      `
      const missing = await Promise.resolve().then(() => lib.nope()).catch(e => e.message)
      const broken = await lib.broken().catch(e => e.name + ": " + e.message)
      try { lib.twice = 1 } catch {}
      const written = typeof lib.twice === "function" ? "refused" : "written"
      const escape = await Promise.resolve().then(() => lib.twice.constructor("return process")()).catch(e => e.name)
      return [await lib.twice({ n: 2 }), await lib.viaOther({ n: 3 }), missing, broken.startsWith("SyntaxError: lib.broken does not compile"), lib.broken.toString(), lib.twice.toString() === ${JSON.stringify(lib.twice)}, written, escape, typeof globalThis.__lib, Object.keys(lib)]`,
      { lib },
    )
    assert.deepEqual(value(r), [
      4,
      7,
      'lib.nope is not a saved function: search_tools lists them',
      true,
      'async () => {',
      true,
      'refused',
      'EvalError',
      'undefined',
      ['twice', 'viaOther', 'broken'],
    ])
  },

  'a broken saved function keeps its source as data in the context': async () => {
    const source = 'async () => {\n  // quotes \'" and a backslash \\\n'
    const r = await run(
      `const message = await lib.bad().catch(e => e instanceof SyntaxError && e.message)
       return [lib.bad.toString(), message, typeof globalThis.__install, typeof globalThis.__broken]`,
      { lib: { bad: source } },
    )
    const [original, message, install, broken] = value(r)
    assert.equal(original, source)
    assert.match(message, /^lib\.bad does not compile:/)
    assert.deepEqual([install, broken], ['undefined', 'undefined'])
  },

  'an error in a saved function shows its frame': async () => {
    const r = await run('return await lib.boom()', { lib: { boom: 'async () => {\n  null.x\n}' } })
    assert.match(failure(r), /TypeError[\s\S]*lib\/boom\.js:2/)
  },

  'failed call throws': async () =>
    assert.equal(value(await run('try { await call("mcp__s__fail") } catch (e) { return e.message }')), 'boom'),

  'no host globals': async () =>
    assert.deepEqual(
      value(await run('return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof __deliver]')),
      Array(5).fill('undefined'),
    ),

  'no escape through constructors': async () => {
    for (const code of [
      'return globalThis.constructor.constructor("return process")().pid',
      'return this.constructor.constructor("return process")().pid',
      'return call.constructor("return 1")()',
      'return recall.constructor("return 1")()',
      'return sleep.constructor("return 1")()',
      'return saveFile.constructor("return 1")()',
      'return readFile.constructor("return 1")()',
      'return resources.constructor("return 1")()',
      'try { await call("mcp__s__fail") } catch (e) { return e.constructor.constructor("return process")().pid }',
      'return (await call("mcp__s__t")).constructor.constructor("return process")().pid',
    ])
      assert.match(failure(await run(code)) ?? 'escaped', /EvalError/, code)
  },

  'wall-clock timeout': async () =>
    assert.match(failure(await run('await new Promise(() => {})', { timeoutMs: 500 })), /timeout/),

  'a runner input with no deadline keeps the limit of timeoutMs': async () => {
    const xdir = await makeExchangeDir()
    try {
      const input = JSON.stringify({ code: 'await sleep(300)\nreturn 1', timeoutMs: 5000 })
      const r = spawnSync(process.execPath, [RUNNER, xdir], { input, encoding: 'utf8', timeout: 15_000 })
      assert.deepEqual(takeMessages(r.stdout).messages, [{ t: 'done', value: '1', logs: [] }], r.stdout + r.stderr)
    } finally {
      await removeExchangeDir(xdir)
    }
  },

  'a call with no reply ends at the time limit, and try/catch does not hide it': async () => {
    const answer = m => (m.tool === 'mcp__s__hang' ? undefined : echo(m))
    const code = 'await call("mcp__s__a"); try { await call("mcp__s__hang") } catch { return "caught" }'
    // The limit counts from the spawn: a slow machine can take 0.5 to 2 s to start Node.
    const r = await run(code, { timeoutMs: 3000, answer })
    assert.equal(failure(r), 'timeout after 3000 ms')
    assert.equal(r.calls, 2)
  },

  // A busy loop blocks the runner's own timer, so only a layer outside the process stops it.
  'a busy loop ends within the time limit': async () => {
    const r = await busyLoop()
    assert.equal(r.outcome, undefined, 'the busy loop sent a result')
    assert.notEqual(r.ending.kind, 'failed')
    assert.ok(r.ms < 1000 + KILL_GRACE_MS + 2000, `the busy loop ran ${Math.round(r.ms)} ms`)
  },

  ...(LAYERS.cpuLimit
    ? {
        // The command of launch with no host kill timer, so only ulimit -t can end the loop.
        // The guard only stops a broken layer from hanging CI: nothing races it.
        'the CPU limit stops a busy loop (ulimit -t)': async () => {
          const xdir = await makeExchangeDir()
          try {
            const command = sandboxCommand({
              node: process.execPath,
              runner: RUNNER,
              xdir,
              timeoutMs: 1000,
              code: '',
            })
            const child = spawn(command.file, command.args, { env: command.env, stdio: 'pipe', windowsHide: true })
            child.stdin.on('error', () => {})
            const deadline = Date.now() + 1000
            child.stdin.end(JSON.stringify({ code: 'while (true) {}', lib: {}, timeoutMs: 1000, deadline }))
            let hung = false
            const guard = setTimeout(() => (hung = child.kill('SIGKILL')), 30_000)
            const [code, signal] = await new Promise((resolve, reject) => {
              child.on('error', reject)
              child.on('close', (c, s) => resolve([c, s]))
            })
            clearTimeout(guard)
            assert.ok(!hung, 'the CPU limit did not stop the busy loop within 30 s')
            assert.ok(['SIGXCPU', 'SIGKILL'].includes(signal), `ended with code ${code}, signal ${signal}`)
          } finally {
            await removeExchangeDir(xdir)
          }
        },
      }
    : {
        'absent: no CPU limit here, so the host kill timer stops a busy loop': async () =>
          assert.deepEqual((await busyLoop()).ending, { kind: 'timeout', limitMs: 1000 }),
      }),

  'the host kill timer stops a process that ignores its own timer': async () => {
    const r = await withScript('setInterval(() => {}, 1000)', runner => run('', { runner, timeoutMs: 500 }))
    assert.deepEqual(r.ending, { kind: 'timeout', limitMs: 500 })
    assert.ok(
      r.ms >= 500 + KILL_GRACE_MS - 50 && r.ms < 500 + KILL_GRACE_MS + 2000,
      `ended after ${Math.round(r.ms)} ms`,
    )
  },

  // On a busy machine Node can take longer than KILL_GRACE_MS to start the runner.
  'a runner that starts slowly reports its timeout and console lines': async () => {
    const slow = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${KILL_GRACE_MS + 200})\n`
    const answer = m => (m.tool === 'mcp__s__hang' ? undefined : echo(m))
    const code = 'console.log("before the call")\nawait call("mcp__s__hang")'
    const r = await withScript(slow + fs.readFileSync(RUNNER, 'utf8'), runner =>
      run(code, { runner, timeoutMs: 2000, answer }),
    )
    assert.deepEqual(r.outcome, {
      t: 'error',
      message: 'timeout after 2000 ms',
      logs: ['before the call'],
      timedOut: true,
    })
  },

  'syntax error': async () => assert.match(failure(await run('return )(')), /SyntaxError/),

  'the process cannot write, read other files, or start processes': async () => {
    const r = await probe()
    assert.deepEqual(
      { write: r.write, read: r.read, spawn: r.spawn, worker: r.worker },
      {
        write: 'ERR_ACCESS_DENIED',
        read: 'ERR_ACCESS_DENIED',
        spawn: 'ERR_ACCESS_DENIED',
        worker: 'ERR_ACCESS_DENIED',
      },
    )
  },

  'the process cannot see the secrets of the host environment': async () => {
    const { env } = await probe()
    assert.ok(!JSON.stringify(env).includes(SECRET), 'the secret of the host reached the process')
    // macOS adds __CF_USER_TEXT_ENCODING (the uid and a text encoding) to each process at start.
    if (LAYERS.env === 'none')
      assert.deepEqual(
        Object.keys(env).filter(name => name !== '__CF_USER_TEXT_ENCODING'),
        [],
      )
    // Windows: the variables that libuv adds are there, with no value.
    else
      assert.deepEqual(
        Object.entries(env).filter(([, text]) => text !== ''),
        [['SYSTEMROOT', process.env.SYSTEMROOT]],
      )
  },

  ...(NETWORK_BLOCK
    ? {
        [`the process has no network (${NETWORK_BLOCK.name})`]: async () =>
          assert.equal((await probe()).connect, NETWORK_BLOCK.code),
      }
    : {
        [`absent: ${NO_BLOCK_REASON}, so the process can connect`]: async () => {
          assert.ok(!process.env.EXPECT_NETWORK_BLOCK, `EXPECT_NETWORK_BLOCK is set, but ${NO_BLOCK_REASON}`)
          const { connect } = await probe()
          assert.equal(connect, 'allowed', 'a network block works here: update LAYERS, docs/sandbox.md and SECURITY.md')
        },
      }),

  // Where unshare cannot make the namespaces (Ubuntu 24.04 by default), the
  // launch goes on without the network block.
  ...posixOnly('a failing unshare does not stop the program', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-path-'))
    try {
      fs.writeFileSync(path.join(dir, 'unshare'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const r = await run('return 1 + 1', { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })
      assert.equal(value(r), 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }),

  ...posixOnly('the launch keeps punctuation in the Node path literal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-node-'))
    try {
      const node = path.join(dir, "node with '$dollar; (test)")
      fs.symlinkSync(process.execPath, node)
      assert.equal(value(await run('return 42', { node })), 42)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }),

  ...posixOnly('the launch finds node on PATH, also behind a version-manager shim', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-shim-'))
    try {
      // Like an asdf shim: it finds the real node only through the environment.
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\nexec "$REAL_NODE" "$@"\n', { mode: 0o755 })
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, REAL_NODE: process.execPath }
      assert.equal(value(await run('return 1 + 1', { node: 'node', env })), 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }),

  'the launch says when it cannot find node': async () => {
    const r = await run('return 1', { node: path.join(os.tmpdir(), 'toolscript-no-such-node') })
    if (WINDOWS) assert.equal(r.ending.kind === 'failed' && r.ending.error.code, 'ENOENT', JSON.stringify(r.ending))
    else {
      assert.deepEqual(r.ending, { kind: 'exit', code: 127, signal: null })
      assert.match(r.stderr, /toolscript-no-such-node: not found/)
    }
  },
}

for (const line of skipped) console.log(`skip  ${line}`)

let failed = 0
for (const [name, fn] of Object.entries(cases)) {
  try {
    await fn()
    console.log(`pass  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}\n      ${err.message.split('\n').join('\n      ')}`)
  }
}
console.log(failed === 0 ? 'all passed' : `${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
