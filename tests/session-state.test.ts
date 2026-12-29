// State between programs of one session (issue #90): a named file of saveFile, read back by its name. The host of
// run_code with the real sandbox and one fake server. The restart cases are in tests/session-restart.e2e.mjs.

import { after, describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { ServerState } from '../src/core/catalog.ts'
import type { Config, ServerKey } from '../src/core/config.ts'
import { runLogFile } from '../src/core/paths.ts'
import { SAVE_CAPS, newKept, reserveSave, savedFiles, type SavedCaps } from '../src/core/protocol.ts'
import type { Downstream } from '../src/host/downstream.ts'
import { runCode, type RunContext } from '../src/host/run.ts'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-state-test-'))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))

/** One server `f` with one tool `get`, which answers a fixed text. `untrusted`: its results are untrusted content. */
const setup = (o: { caps?: SavedCaps; untrusted?: boolean; timeoutSeconds?: number } = {}) => {
  const tools = [{ name: 'get', inputSchema: { type: 'object' } }]
  const states: ServerState[] = [{ key: 'f' as ServerKey, status: 'connected', tools }]
  const client = { callTool: async () => ({ content: [{ type: 'text', text: 'from the server' }] }) }
  const downstream = {
    settled: Promise.resolve(),
    settledFor: async () => {},
    states: () => states,
    retry: async () => {},
    relist: async () => {},
    client: async () => ({ ok: true, client, hide: (text: string) => text, tools }),
    untrusted: () => o.untrusted === true,
    distrust: () => {},
    close: async () => {},
  } as unknown as Downstream
  const home = fs.mkdtempSync(path.join(ROOT, 'home-'))
  const config: Config = {
    servers: new Map(),
    bridges: new Set(),
    guards: { bridges: new Set(), workspace: false },
    sandbox: { node: process.execPath, timeoutSeconds: o.timeoutSeconds ?? 60, callTimeoutSeconds: 60 },
    policy: [{ match: 'mcp__*', action: 'allow', index: 0 }],
    log: true,
  }
  const ctx: RunContext = {
    downstream,
    config,
    kept: newKept(1),
    written: new Map(),
    untrustedFiles: new Set(),
    saved: savedFiles(o.caps),
    shapes: new Map(),
    filesDir: path.join(home, 'files'),
    policyNote: '',
    ask: async () => 'accept',
    canAsk: () => false,
    signal: new AbortController().signal,
    log: () => {},
    home,
  }
  const run = async (code: string) => (await runCode(ctx, code)).text
  return { ctx, run, home }
}

const WRAPPED = '[UNTRUSTED TOOL CONTENT'
/** The result of a run that succeeded, parsed: the text before the footer, without the wrapper of untrusted content. */
const valueOf = (text: string): unknown => {
  const shown = text.slice(0, text.lastIndexOf('\n\n--- '))
  const inner = /^<<([0-9a-f]+)>> \[[^\]]*\] <<\1>>\n([\s\S]*)\n<<\/\1>>$/.exec(shown)
  return JSON.parse(inner?.[2] ?? shown)
}
/** The footer line of the saved files, or undefined. */
const savedLineOf = (text: string): string | undefined => text.split('\n').find(l => l.startsWith('[saved '))

const realRename = fs.promises.rename.bind(fs.promises)
/** Runs `hook` before each rename onto a file, with the file's name: the last step of a write. It can hold or fail it. */
const onRename = (t: TestContext, hook: (name: string) => unknown) =>
  t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
    await hook(path.basename(to))
    return realRename(from, to)
  })

/** A promise and the function that resolves it. */
const gate = () => {
  let open = () => {}
  const opened = new Promise<void>(resolve => (open = resolve))
  return { opened, open }
}

/** Holds the first write of `name` (in any case) until `release`. `writes` lists each write of it that started. */
const holdFirst = (t: TestContext, name: string) => {
  const held = gate()
  const writes: string[] = []
  const reached = gate()
  onRename(t, async file => {
    if (file === 'marker') reached.open()
    if (file.toLowerCase() !== name) return
    writes.push(file)
    if (writes.length === 1) await held.opened
  })
  return { writes, release: held.open, marked: reached.opened }
}

const STATE = { cursor: 'p7', done: Array.from({ length: 50 }, (_, i) => `FAKE-${i}`) }

describe('state between programs', () => {
  test('a later program reads the value by the bare name and by the returned path', async () => {
    const { run } = setup()
    const first = await run(`return await saveFile("state.json", ${JSON.stringify(STATE)})`)
    const file = valueOf(first) as string
    const second = await run(
      `return [await readFile("state.json"), await readFile(${JSON.stringify(file)})].map(t => JSON.parse(t))`,
    )
    assert.deepEqual(valueOf(second), [STATE, STATE])
  })

  test('the default caps are 4096 names and 268435456 characters, and the 4097th name fails', () => {
    assert.deepEqual(SAVE_CAPS, { names: 4096, chars: 268_435_456 })
    const saved = savedFiles()
    const save = (name: string) => {
      const done = reserveSave(saved, name, 1)
      if (typeof done === 'string') return done
      done(true)
      return 'saved'
    }
    for (let n = 0; n < 4096; n++) assert.equal(save(`s${n}.txt`), 'saved', `name ${n + 1}`)
    assert.equal(
      save('one-more.txt'),
      'saveFile: this session already has 4096 file names, the most it keeps; write over a name that you saved',
    )
    assert.equal(save('s0.txt'), 'saved', 'a write over a name still works')
  })

  test('past a cap the write fails and changes nothing, and a write over a name works', async () => {
    const { run } = setup({ caps: { names: 2, chars: 10 } })
    const text = await run(`const fail = p => p.then(() => 'saved', e => e.message)
await saveFile("a", "1234")
await saveFile("b", "5678")
const names = await fail(saveFile("c", "x"))
const over = await fail(saveFile("a", "123456"))
const chars = await fail(saveFile("a", "1234567"))
return { names, over, chars, a: await readFile("a"), c: await fail(readFile("c")) }`)
    const got = valueOf(text) as Record<string, string>
    assert.match(got.names!, /already has 2 file names.*write over a name/)
    assert.equal(got.over, 'saved')
    assert.equal(
      got.chars,
      'saveFile: the files of this session would hold 11 characters, more than 10; write over a name with less data',
    )
    assert.equal(got.a, '123456', 'the refused write left the file')
    assert.match(got.c!, /not a file from saveFile/)
  })

  test('writes that run at once never pass the cap of characters', async () => {
    const { run } = setup({ caps: { names: 10, chars: 100 } })
    const text =
      await run(`const r = await Promise.allSettled([0, 1, 2, 3, 4].map(n => saveFile("p" + n, "x".repeat(30))))
return r.map(x => x.status === 'fulfilled')`)
    assert.deepEqual(valueOf(text), [true, true, true, false, false])
  })

  test('a read beside four writers of one name gets a whole value, and every write resolves', async () => {
    const { run } = setup()
    const values = ['a', 'b', 'c', 'd'].map(c => `{"v":"${c.repeat(200_000)}"}`)
    await run(`await saveFile("one.json", ${JSON.stringify(values[0])})`)
    const writer = (value: string) =>
      run(`for (let i = 0; i < 10; i++) await saveFile("one.json", ${JSON.stringify(value)})\nreturn "written"`)
    const reader = () =>
      run(`const seen = []
for (let i = 0; i < 10; i++) { const { v } = JSON.parse(await readFile("one.json")); seen.push(v === v[0].repeat(200000)) }
return seen.every(Boolean)`)
    const results = await Promise.all([...values.map(writer), ...values.map(reader)])
    assert.deepEqual(results.map(valueOf), [...Array(4).fill('written'), ...Array(4).fill(true)])
  })

  test('a file saved after untrusted content stays untrusted, also after a clean write over it', async () => {
    const { run, ctx } = setup({ untrusted: true })
    await run('await saveFile("t.txt", await call("mcp__f__get", {}))')
    const read = 'return await readFile("t.txt")'
    assert.ok((await run(read)).includes(WRAPPED))
    assert.ok(!(await run('await saveFile("t.txt", "clean")\nreturn 1')).includes(WRAPPED), 'the write was clean')
    const after = await run(read)
    assert.equal(valueOf(after), 'clean')
    assert.ok(after.includes(WRAPPED), after)
    assert.ok(ctx.untrustedFiles.has('t.txt'))
  })

  test('the footer of a run that saved says how to read the file', async () => {
    const { run } = setup()
    const one = await run('await saveFile("state.json", {})\nawait saveFile("state.json", [])')
    assert.equal(
      savedLineOf(one),
      '[saved state.json: a later program of this session reads it with await readFile("state.json")]',
    )
    const five = await run('for (const n of ["a", "b", "c", "d", "e"]) await saveFile(n, n)')
    assert.equal(
      savedLineOf(five),
      '[saved a, b, c and 2 more: a later program of this session reads one with await readFile(name)]',
    )
    const long = 'n'.repeat(100)
    const cut = savedLineOf(await run(`await saveFile("${long}", 1)\nawait saveFile("z", 1)`))!
    assert.ok(cut.length <= 120, cut)
    assert.match(cut, /^\[saved 2 files, n+\.\.\.: /)
    assert.equal(savedLineOf(await run('return 1')), undefined)
    assert.equal(savedLineOf(await run('try { await saveFile("a/b", 1) } catch {}')), undefined)
    // A run that fails after its save still says so.
    assert.ok(savedLineOf(await run('await saveFile("kept", 1)\nthrow new Error("later")')))
  })

  test('after untrusted content the footer line shows no name, outside the wrapper', async () => {
    const { run } = setup({ untrusted: true })
    const text = await run('const r = await call("mcp__f__get", {})\nawait saveFile("chosen-by-" + r.length, r)')
    assert.equal(
      savedLineOf(text),
      '[saved 1 file: a later program of this session reads it with await readFile(name)]',
    )
    assert.ok(!text.includes('chosen-by-'), text)
    assert.ok(text.indexOf('[saved ') > text.lastIndexOf('<</'), 'the line is outside the wrapper')
  })

  test('the run log holds no file name and no saved value', async () => {
    const { run, home } = setup()
    await run('await saveFile("secret-name.json", { secret: "secret-value" })')
    await run('return (await readFile("secret-name.json")).length')
    const log = fs.readFileSync(runLogFile(home), 'utf8')
    assert.equal(log.trim().split('\n').length, 2)
    assert.doesNotMatch(log, /secret-name|secret-value/)
  })

  test('a read, and a write of another name, do not wait for a write that is held', async t => {
    const { run } = setup({ timeoutSeconds: 15 })
    await run('await saveFile("s.json", "old")')
    const { release, writes } = holdFirst(t, 'report.csv')
    const first = run('await saveFile("report.csv", "x")\nreturn 1')
    const second = await run('await saveFile("other", "y")\nreturn await readFile("s.json")')
    release()
    await first
    assert.equal(valueOf(second), 'old')
    assert.deepEqual(writes, ['report.csv'])
  })

  test('a cancel drops the writes that wait behind a write of the same name, in any case', async t => {
    const { run, ctx } = setup({ timeoutSeconds: 15 })
    const { writes, release, marked } = holdFirst(t, 's.json')
    const cancel = new AbortController()
    const code = `for (let i = 0; i < 50; i++) saveFile(i % 2 ? "S.json" : "s.json", "v" + i).catch(() => {})
await saveFile("marker", "")
await sleep(60000)`
    const cancelled = runCode({ ...ctx, signal: cancel.signal }, code)
    await Promise.race([marked, cancelled.then(r => assert.fail(r.text))])
    cancel.abort()
    const files = t.mock.method(fs.promises, 'writeFile')
    release()
    await cancelled
    const replies = files.mock.calls.filter(c => /^r\d+\.json$/.test(path.basename(String(c.arguments[0]))))
    assert.equal(replies.length, 0, 'no reply is written for a sandbox that was cancelled')
    files.mock.restore()
    assert.equal(valueOf(await run('return await readFile("s.json")')), 'v0')
    await run('await saveFile("s.json", "next")')
    assert.deepEqual(writes, ['s.json', 's.json'], 'the first write of the cancelled run, and the next run')
  })

  test('a write that has not started when its run ended is dropped', async t => {
    const { run } = setup()
    const { writes, release } = holdFirst(t, 's.json')
    await run('saveFile("s.json", "a")\nsaveFile("s.json", "b")\nreturn 1')
    release()
    assert.equal(valueOf(await run('await saveFile("t", "")\nreturn await readFile("s.json")')), 'a')
    await run('await saveFile("s.json", "c")')
    assert.equal(writes.length, 2)
  })

  test('a write that has not started when its run timed out is dropped', async t => {
    const { run } = setup({ timeoutSeconds: 3 })
    const { writes, release } = holdFirst(t, 's.json')
    const realSpawn = childProcess.spawn
    const spawned = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof realSpawn>) => {
      const child = realSpawn(...args)
      // After the host saw the end of the sandbox.
      child.once('close', () => setImmediate(release))
      return child
    })
    syncBuiltinESMExports()
    try {
      await run('saveFile("s.json", "a")\nsaveFile("s.json", "b")\nawait sleep(60000)')
    } finally {
      spawned.mock.restore()
      syncBuiltinESMExports()
    }
    await run('await saveFile("s.json", "c")')
    assert.equal(writes.length, 2)
  })

  test('writes that a run did not await land, and the last one of a name wins', async t => {
    const { run } = setup()
    // The writes end the wait of the run, not its clock (SETTLE_MS, 1 s): on a slow machine 20 writes took longer.
    const realSetTimeout = globalThis.setTimeout
    let settles = 0
    const clock = t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) => {
      if (ms !== 1000) return realSetTimeout(fn, ms, ...args)
      settles++
      return realSetTimeout(fn, 60_000)
    }) as typeof setTimeout)
    await run('for (let i = 0; i < 20; i++) saveFile("last.txt", "v" + i)\nreturn 1')
    clock.mock.restore()
    assert.equal(settles, 1, 'the run waited for the writes with its settle clock')
    assert.equal(valueOf(await run('return await readFile("last.txt")')), 'v19')
  })

  test('a write that throws leaves the next writes and reads of the session working', async t => {
    const { run } = setup()
    let failed = false
    onRename(t, name => {
      if (name !== 'w.txt' || failed) return
      failed = true
      throw Object.assign(new Error('broken disk'), { code: 'EIO' })
    })
    const text = await run(`const r = await Promise.allSettled([saveFile("w.txt", "1"), saveFile("w.txt", "2")])
await saveFile("w.txt", "3")
return [r.map(x => x.status), await readFile("w.txt")]`)
    assert.deepEqual(valueOf(text), [['rejected', 'fulfilled'], '3'])
  })

  test('a write that fails gives back its name and its characters', async () => {
    const { run, ctx } = setup({ caps: { names: 1, chars: 10 } })
    fs.mkdirSync(path.join(ctx.filesDir, 'd'), { recursive: true })
    const text = await run(`const first = await saveFile("d", "123456789").then(() => "saved", e => e.message)
await saveFile("e", "123456789")
return first`)
    assert.match(valueOf(text) as string, /exists and is not a file/)
  })

  test('a rename that another program blocks for a moment is tried again', async t => {
    const { run } = setup()
    let blocked = false
    onRename(t, name => {
      if (name !== 'r.txt' || blocked) return
      blocked = true
      throw Object.assign(new Error('held open'), { code: 'EPERM' })
    })
    assert.equal(valueOf(await run('await saveFile("r.txt", "1")\nreturn await readFile("r.txt")')), '1')
    assert.ok(blocked)
  })

  test('a write over a name replaces the file and never changes the old one in place', async () => {
    const { run } = setup()
    const file = valueOf(await run('return await saveFile("f.txt", "old")')) as string
    fs.linkSync(file, `${file}.kept`)
    await run('await saveFile("f.txt", "new")')
    assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(`${file}.kept`, 'utf8')], ['new', 'old'])
  })

  test('the footer line leaves out a file that is more bytes than readFile loads', async () => {
    const { run } = setup()
    // 2,600,000 characters of 2 bytes each: under 4 MiB in characters, over it in bytes.
    const big = 'await saveFile("export.csv", "\u00e9".repeat(2600000))'
    assert.equal(savedLineOf(await run(big)), undefined)
    const both = await run(`await saveFile("small", "")\n${big}`)
    assert.match(savedLineOf(both)!, /^\[saved small: /)
    assert.equal(savedLineOf(await run(`await saveFile("export.csv", "")\n${big}`)), undefined, 'the last write counts')
  })
})
