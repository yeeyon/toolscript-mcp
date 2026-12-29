// A long build and test run behind a client that cuts a tool call at 60 s (issue #384). The built server runs on a temp
// HOME and a temp project. A legacy connection with no capability (so no MCP Tasks and no prompt) starts one background
// task with start_task, then waits with sleep and read_task until it ends, one run_code at a time.
//
//   node bench/long-tasks.mjs           the task takes about 150 s: the numbers of RESULTS-long-tasks.md
//   node bench/long-tasks.mjs --fast    the task takes about 12 s and each wait 4 s: the same checks, for CI
//
// Run "npm run build" first. Exit 1 when a check fails: a call over 60 s, another exit code than 3, a failing line that
// is lost or comes twice, an output that did not arrive whole, or a process of the task that is still there. No model, no
// spend. The same file is the task: "node bench/long-tasks.mjs fixture <ms> <folder>" prints the log below and exits 3.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const MAIN = path.join(path.dirname(path.dirname(SELF)), 'dist', 'host', 'main.js')
/** A client with a fixed tool limit, such as 60 s. */
const CLIENT_LIMIT_MS = 60_000
const EXIT_CODE = 3

/** The log of the task: a typecheck, a build and a test run of a made-up project, with six failing lines. */
const fixtureLog = () => {
  const out = []
  const err = []
  const failures = { out: [], err: [] }
  const fail = (stream, line) => {
    failures[stream].push(line)
    ;(stream === 'out' ? out : err).push(line)
  }
  const packages = ['api', 'cart', 'checkout', 'catalog', 'identity', 'payments', 'search', 'web']
  const modules = ['handler', 'repository', 'validator', 'mapper', 'client', 'retry', 'error-boundary', 'config']
  const at = i => 'packages/' + packages[i % 8] + '/src/' + modules[(i >> 3) % 8] + '-' + (i % 13)
  out.push('> fake-shop@2.4.0 ci', '> typecheck, build and test of 8 packages', '')
  for (let i = 0; i < 160; i++) {
    out.push('[typecheck] ' + at(i) + '.ts  checked in ' + (12 + (i % 41)) + ' ms')
    if (i === 57)
      fail(
        'out',
        "packages/cart/src/mapper-5.ts(41,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      )
    if (i === 131)
      fail('out', "packages/payments/src/client-1.ts(8,19): error TS2304: Cannot find name 'PaymentIntent'.")
  }
  for (let i = 0; i < 180; i++) {
    out.push(
      '[build] ' +
        at(i) +
        '.ts -> dist/' +
        packages[i % 8] +
        '/' +
        i +
        '.js  ' +
        (3 + (i % 29)) +
        '.' +
        (i % 10) +
        ' kB',
    )
    if (i % 45 === 7) err.push('warning: dist/' + packages[i % 8] + '/' + i + '.js is larger than the advised 24 kB')
  }
  for (let i = 1; i <= 420; i++) {
    const name = at(i).slice(9).replace('/src/', ' ') + ' returns a typed error when the upstream call fails'
    if (i === 88 || i === 273) {
      fail('out', 'not ok ' + i + ' - ' + name)
      out.push(
        '  ---',
        '  AssertionError: expected status 502, got 200',
        '      at test/' + i + '.test.ts:31:12',
        '  ...',
      )
    } else out.push('ok ' + i + ' - ' + name + ' (' + (i % 17) + ' ms)')
  }
  out.push('# tests 420', '# pass 418', '# fail 2')
  fail('err', 'FAIL test/integration/refund.test.ts > refunds a captured payment only one time')
  fail('err', 'npm error code ' + EXIT_CODE)
  const text = lines => lines.join('\n') + '\n'
  return { out, err, failing: [...failures.out, ...failures.err], stdout: text(out), stderr: text(err) }
}

/** The task itself. It only sleeps and writes. Its grandchild stands for a build daemon that stays after the build. */
const fixture = (spanMs, folder) => {
  const daemon = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  })
  daemon.unref()
  fs.writeFileSync(path.join(folder, 'pids.json'), JSON.stringify([process.pid, daemon.pid]))
  const log = fixtureLog()
  const chunks = 120
  // The times of the task itself, so the report can tell the start of the helper from the time of the task.
  const note = name => fs.writeFileSync(path.join(folder, name), String(Date.now()))
  note('began')
  const part = (lines, i) => {
    const slice = lines.slice(Math.floor((i * lines.length) / chunks), Math.floor(((i + 1) * lines.length) / chunks))
    return slice.map(line => line + '\n').join('')
  }
  const start = Date.now()
  const step = i => {
    process.stdout.write(part(log.out, i))
    process.stderr.write(part(log.err, i))
    if (i + 1 < chunks) {
      // A late write can miss the next tick. A negative delay adds a Node warning to the task's stderr.
      const delay = start + ((i + 1) * spanMs) / (chunks - 1) - Date.now()
      setTimeout(step, Math.max(1, delay), i + 1)
    } else {
      process.exitCode = EXIT_CODE
      note('ended')
    }
  }
  step(0)
}

/** The program of one wait: it returns when the task ended, or after the window. Only the failing lines come back. */
const waitProgram = (run, windowMs, pauseMs) =>
  [
    'const until = Date.now() + ' + windowMs,
    'let s',
    'do {',
    '  await sleep(' + pauseMs + ')',
    '  s = await call("mcp__workspace__read_task", { run: "' + run + '" })',
    '} while (s.status === "working" && Date.now() < until)',
    'if (s.status === "working") return { status: s.status, seconds: Math.round(s.ms / 1000) }',
    'const failures = s.output.split("\\n").filter(l => /^(not ok |FAIL |npm error )|: error TS\\d+:/.test(l))',
    'return { status: s.status, exitCode: s.exitCode, ms: s.ms, timedOut: s.timedOut, truncated: s.stdoutTruncated || s.stderrTruncated, failures }',
  ].join('\n')

/** The returned value of a result: Workspace output is untrusted, so it comes in a wrapper, with a footer after it. */
const valueOf = text => {
  const wrapped = /^<<([0-9a-f]{32})>> \[UNTRUSTED [^\n]*\n([\s\S]*?)\n(\n## |<<\/\1>>)/.exec(text)
  return JSON.parse(wrapped === null ? text : wrapped[2])
}

/** The MCP client: JSON-RPC lines over stdio, the initialize opening, and no capability. */
const connect = (config, env, cwd) => {
  const child = spawn(process.execPath, [MAIN, '--config', config], { env, cwd, windowsHide: true })
  const waiting = new Map()
  let buffer = ''
  let stderr = ''
  let nextId = 1
  child.stderr.on('data', d => (stderr += d))
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', d => {
    const lines = (buffer + d).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      const message = JSON.parse(line)
      // A request of the server is not expected: the client declared nothing that it can be asked for.
      if (message.method !== undefined && message.id !== undefined)
        throw new Error('the server asked ' + message.method)
      waiting.get(message.id)?.(message)
    }
  })
  const closed = new Promise(resolve => child.on('close', resolve))
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => reject(new Error(method + ' passed the client limit of 60 s')), CLIENT_LIMIT_MS)
      waiting.set(id, message => {
        clearTimeout(timer)
        waiting.delete(id)
        if (message.error !== undefined) reject(new Error(method + ': ' + message.error.message))
        else resolve(message.result)
      })
      closed.then(() => (clearTimeout(timer), reject(new Error('the server ended during ' + method))))
      send({ id, method, params })
    })
  const close = async () => {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 10_000)
    await closed
    clearTimeout(timer)
  }
  return { request, notify: method => send({ method }), close, stderr: () => stderr }
}

const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const main = async fast => {
  const spanMs = fast ? 12_000 : 150_000
  // A wait ends at the first poll past the window, so it takes at most the window and one pause: 50 s here.
  const windowMs = fast ? 4_000 : 40_000
  // Each poll is one line in the footer of the run, so a long pause returns fewer bytes. The end shows up to one pause late.
  const pauseMs = fast ? 1_000 : 10_000
  assert.ok(fs.existsSync(MAIN), 'no dist/host/main.js: run "npm run build" first')

  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-long-')))
  const folder = name => {
    const dir = path.join(base, name)
    fs.mkdirSync(dir)
    return dir
  }
  const [home, project, tmp] = [folder('home'), folder('project'), folder('tmp')]
  const task = {
    command: process.execPath,
    args: [SELF, 'fixture', String(spanMs), base],
    background: true,
    timeoutSeconds: 600,
  }
  const config = path.join(base, 'config.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {},
      workspace: { roots: [{ path: project, tasks: { build: task } }] },
      // This client cannot ask, so the one rule that start_task needs is here. read_task needs none.
      policy: [{ match: 'mcp__workspace__start_task', action: 'allow' }],
    }),
  )
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TOOLSCRIPT|CLAUDE|ANTHROPIC)/i.test(k))),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    TOOLSCRIPT_SHARE: '0',
  }

  const host = connect(config, env, project)
  let pids = []
  try {
    const opened = await host.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'long-tasks', version: '0' },
    })
    host.notify('notifications/initialized')

    const calls = []
    const runCode = async code => {
      const began = performance.now()
      const result = await host.request('tools/call', { name: 'run_code', arguments: { code } })
      const ms = performance.now() - began
      const text = result.content.map(c => c.text ?? '').join('')
      assert.notEqual(result.isError, true, text)
      return { code, ms, text, value: valueOf(text) }
    }
    const measured = async code => {
      const call = await runCode(code)
      calls.push(call)
      console.error(
        'call ' + calls.length + '  ' + (call.ms / 1000).toFixed(1) + ' s  ' + Buffer.byteLength(call.text) + ' bytes',
      )
      assert.ok(call.ms < CLIENT_LIMIT_MS, 'a call took ' + call.ms + ' ms')
      return call.value
    }

    const began = performance.now()
    const beganAt = Date.now()
    const { run } = await measured('return await call("mcp__workspace__start_task", { task: "build" })')
    let state
    do {
      state = await measured(waitProgram(run, windowMs, pauseMs))
      assert.ok(performance.now() - began < spanMs + 120_000, 'the task did not end')
    } while (state.status === 'working')
    const wallMs = performance.now() - began
    const [taskBegan, taskEnded] = ['began', 'ended'].map(name =>
      Number(fs.readFileSync(path.join(base, name), 'utf8')),
    )

    const log = fixtureLog()
    assert.equal(state.exitCode, EXIT_CODE)
    assert.equal(state.timedOut, false)
    assert.equal(state.truncated, false)
    assert.deepEqual(state.failures, log.failing)
    const returned = calls.map(c => c.text).join('')
    for (const line of log.failing)
      assert.equal(returned.split(JSON.stringify(line)).length - 1, 1, 'not exactly once: ' + line)
    assert.equal(calls.filter(c => c.value.exitCode !== undefined).length, 1)

    // The server still runs, so the end of the task itself must have ended its tree.
    pids = JSON.parse(fs.readFileSync(path.join(base, 'pids.json'), 'utf8'))
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(pids.filter(alive), [], 'processes of the task are still there')

    // Not counted: the whole output, to show that the filter above saw every byte that the task wrote.
    // saveFile keeps it out of the result, which has a size limit.
    const whole = await runCode(
      'return await saveFile("output.txt", (await call("mcp__workspace__read_task", { run: "' + run + '" })).output)',
    )
    assert.equal(fs.readFileSync(whole.value, 'utf8'), log.stdout + '[stderr]\n' + log.stderr)

    const bytes = list => list.reduce((sum, text) => sum + Buffer.byteLength(text), 0)
    console.log(
      JSON.stringify(
        {
          mode: fast ? 'fast' : 'full',
          date: new Date().toLocaleDateString('en-CA'),
          os: os.version() + ' ' + os.release() + ' ' + process.arch,
          node: process.version,
          protocolVersion: opened.protocolVersion,
          taskSeconds: spanMs / 1000,
          wallSeconds: Number((wallMs / 1000).toFixed(1)),
          startDelaySeconds: Number(((taskBegan - beganAt) / 1000).toFixed(1)),
          taskRanSeconds: Number(((taskEnded - taskBegan) / 1000).toFixed(1)),
          runMsSeconds: Number((state.ms / 1000).toFixed(1)),
          exitCode: state.exitCode,
          failingLines: state.failures.length,
          rawOutputBytes: bytes([log.stdout, log.stderr]),
          rawOutputLines: log.out.length + log.err.length,
          returnedBytes: bytes(calls.map(c => c.text)),
          programBytes: bytes(calls.map(c => c.code)),
          runCodeCalls: calls.length,
          longestCallSeconds: Number((Math.max(...calls.map(c => c.ms)) / 1000).toFixed(1)),
          processesLeft: 0,
        },
        null,
        2,
      ),
    )
  } catch (err) {
    console.error(host.stderr())
    throw err
  } finally {
    await host.close()
    // Only when a check failed: the processes that this run started.
    for (const pid of pids.filter(alive)) process.kill(pid)
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

if (process.argv[2] === 'fixture') fixture(Number(process.argv[3]), process.argv[4])
else await main(process.argv.includes('--fast'))
