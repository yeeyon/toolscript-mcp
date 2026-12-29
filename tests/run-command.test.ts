// `toolscript-mcp run`: the pure parts, and a run that is stopped while its program waits (a real sandbox and a small server). The
// command on the built host is in tests/run-command.e2e.mjs.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  allowAdvice,
  endedTask,
  fileProgram,
  notAllowed,
  reportLines,
  stdoutText,
  timeoutFrom,
} from '../src/core/runcommand.ts'
import { CHECK_MS } from '../src/core/filesclean.ts'
import { literalCalls } from '../src/core/protocol.ts'
import { runRun } from '../src/host/runcommand.ts'

const guards = { bridges: new Set<string>(), workspace: false }
const start = { ok: true, run: 'npx -y toolscript-mcp', config: '"c.json"' } as const

describe('the program of a file', () => {
  test('holds the arguments as args, and keeps the line numbers of the file', () => {
    const program = fileProgram('const a = 1\nreturn args', { q: 'call("mcp__x__y")' })
    assert.equal(program.split('\n').length, 3)
    assert.ok(program.split('\n')[1] === 'return args')
    // An argument that looks like a call is no call of the program.
    assert.deepEqual(literalCalls(program), [])
  })

  test('can declare its own args', () => {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
    return AsyncFunction(fileProgram('const args = 2\nreturn args', { a: 1 }))().then((v: unknown) =>
      assert.equal(v, 2),
    )
  })
})

describe('stdout', () => {
  test('gets one value and a line end, with the characters that a terminal acts on as escapes', () => {
    const json = JSON.stringify('a\u009bb\u2028c')
    const out = stdoutText(json)
    assert.ok(out.ok)
    assert.equal(out.text, '"a\\u009bb\\u2028c"\n')
    assert.equal(JSON.parse(out.text), 'a\u009bb\u2028c')
  })

  test('gets nothing past the cap, and nothing that is not JSON', () => {
    assert.ok(stdoutText('"123456"', 8).ok)
    const big = stdoutText('"1234567"', 8)
    assert.ok(!big.ok && big.reason.includes('9 characters of JSON, more than 8'))
    assert.equal(stdoutText('{oops').ok, false)
  })
})

test('a background task that the program started and never read is one the run ended', () => {
  const called = (name: string, ok = true) =>
    ({ tool: 'mcp__workspace__' + name, decision: 'allow', ms: 1, ok }) as const
  assert.equal(endedTask([called('start_task')]), true)
  assert.equal(endedTask([called('start_task'), called('read_task')]), false)
  assert.equal(endedTask([called('start_task', false)]), false)
  assert.equal(endedTask([called('run_task')]), false)
})

test('--timeout takes a whole number of seconds from 1 to 3600', () => {
  assert.deepEqual(['1', '90', '3600'].map(timeoutFrom), [1, 90, 3600])
  for (const bad of ['', '0', '3601', '-1', '1.5', '1e3', ' 5', 'x']) assert.equal(timeoutFrom(bad), undefined, bad)
})

test('the advice names an allow command where one can permit the tool, and says why where none can', () => {
  const policy = [{ match: 'mcp__a__del', action: 'deny' as const, index: 0 }]
  const tools = ['mcp__a__del', 'mcp__a__put']
  assert.deepEqual(notAllowed(policy, guards, tools), tools)
  const lines = allowAdvice(policy, guards, tools, start).join('\n')
  assert.match(lines, /- mcp__a__del: deny\n {4}no command: the deny rule .* allow never loosens a deny rule/)
  assert.match(lines, /- mcp__a__put: ask\n {4}npx -y toolscript-mcp allow --config "c\.json" "mcp__a__put"\n/)
})

test('the report holds the console lines as printable text and the calls of each tool', () => {
  const call = (ok: boolean) => ({ tool: 'mcp__a__get', decision: 'allow' as const, ms: 1, ok })
  assert.deepEqual(reportLines(['one\u001b[2J'], [call(true), call(false)]), [
    'one\\u001b[2J',
    'calls: mcp__a__get x2 (1 failed)',
  ])
  assert.deepEqual(reportLines([], []), ['calls: none'])
})

test('a stopped run exits with the code of the signal, keeps the saved files and leaves no child', async t => {
  // The sign of life of its saveFile folder: a timer that keeps no process alive and ends with the run.
  const armed = t.mock.method(globalThis, 'setInterval')
  const cleared = t.mock.method(globalThis, 'clearInterval')
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-run-stop-')))
  try {
    const log = path.join(home, 'calls.jsonl')
    const server = fileURLToPath(new URL('./functions-try-server.mjs', import.meta.url))
    const config = path.join(home, 'config.json')
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: { ft: { command: process.execPath, args: [server], env: { FT_LOG: log } } },
        policy: [{ match: 'mcp__ft__*', action: 'allow' }],
      }),
    )
    const program = path.join(home, 'wait.js')
    fs.writeFileSync(program, 'await saveFile("kept.txt", "x"); await call("mcp__ft__list", {}); await sleep(60000)')
    const stop = new AbortController()
    const printed: string[] = []
    let written = ''
    const timer = setInterval(() => fs.existsSync(log) && stop.abort(), 50)
    const code = await runRun([program, '--config', config], {
      env: process.env,
      platform: process.platform,
      home,
      version: '0.0.0',
      launch: { kind: 'npx' },
      print: line => printed.push(line),
      write: async text => ((written += text), true),
      signal: stop.signal,
    }).finally(() => clearInterval(timer))
    assert.equal(code, 130, printed.join('\n'))
    assert.equal(written, '')
    const folder = printed.find(l => l.startsWith('files: '))!.slice(7)
    assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'x')
    assert.ok(printed.includes('stopped by SIGINT'), printed.join('\n'))
    const beat = armed.mock.calls.find(c => c.arguments[1] === CHECK_MS)?.result as NodeJS.Timeout
    assert.ok(beat, 'run arms the sign of life')
    assert.equal(beat.hasRef(), false)
    assert.ok(cleared.mock.calls.some(c => c.arguments[0] === beat))
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
