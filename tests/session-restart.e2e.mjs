// A restart of the built server returns no data of the process before it (issue #90): no recall number, no name and no
// path of saveFile. Raw JSON-RPC, two processes on one temp HOME, a legacy and a 2026-07-28 connection, the first
// process ended by the end of its stdin and by a hard kill. Run `npm run build` first.
//
//   node tests/session-restart.e2e.mjs

import { createClient, streamTransport, within } from './modern-client.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-restart-'))
const children = new Set()
after(() => {
  for (const child of children) child.kill('SIGKILL')
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const STATE = { cursor: 'p7', done: ['FAKE-1', 'FAKE-2'] }

/** A server process on `home` with its connection open: `run(code)` gives the result of run_code, `end(how)` ends it. */
const start = async (home, mode) => {
  const config = path.join(home, 'config.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      policy: [{ match: 'mcp__bench__list_issues', action: 'allow' }],
      mcpServers: {
        bench: {
          command: process.execPath,
          args: [path.join(ROOT, 'bench', 'fake-server.mjs')],
          env: { BENCH_LOG: path.join(home, 'bench.jsonl') },
        },
      },
    }),
  )
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TOOLSCRIPT_')))
  const child = spawn(process.execPath, [MAIN, '--config', config], {
    env: { ...env, HOME: home, USERPROFILE: home, TOOLSCRIPT_PROTOCOL: mode === 'modern' ? 'auto' : 'legacy' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.stdin.on('error', () => {})
  child.stderr.resume()
  const client = createClient(streamTransport(child.stdout, child.stdin), { timeoutMs: 60_000 })
  const opened = mode === 'modern' ? await client.discover() : await client.legacyOpen()
  assert.equal(opened.error, undefined)
  const send = mode === 'modern' ? client.request : client.legacyRequest
  return {
    run: async code => {
      const reply = await send('tools/call', { name: 'run_code', arguments: { code } })
      assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply))
      return reply.result.content[0].text
    },
    end: async how => {
      if (how === 'stdin') child.stdin.end()
      else child.kill('SIGKILL')
      await within(exited, 30_000, `the exit after ${how}`)
      children.delete(child)
    },
  }
}

/** The value of a result with no untrusted content: the text before its footer. */
const valueOf = text => JSON.parse(text.slice(0, text.lastIndexOf('\n\n--- ')))

for (const mode of ['legacy', 'modern'])
  for (const how of ['stdin', 'kill'])
    test(`${mode}: after an end by ${how}, a new process returns nothing of the old one`, async () => {
      const home = fs.mkdtempSync(path.join(dir, 'home-'))
      const first = await start(home, mode)
      const saved = await first.run(
        `await call("mcp__bench__list_issues", { project: "OPS" })\nreturn await saveFile("state.json", ${JSON.stringify(STATE)})`,
      )
      const file = JSON.parse(saved.slice(0, saved.indexOf('\n\n--- ')))
      const ref = Number(/^#(\d+) mcp__bench__list_issues /m.exec(saved)?.[1])
      // The control: in its own process, the number, the name and the path give the data.
      const reads = `[recall(${ref}), readFile("state.json"), readFile(${JSON.stringify(file)})]`
      assert.equal(valueOf(await first.run(`return (await Promise.all(${reads})).every(v => v !== undefined)`)), true)
      const bytes = fs.readFileSync(file)
      await first.end(how)

      const second = await start(home, mode)
      const got = valueOf(
        await second.run(`return await Promise.all(${reads}.map(p => p.then(() => "RETURNED", e => e.message)))`),
      )
      assert.equal(got[0], `no result #${ref} in this session`)
      for (const refusal of got.slice(1)) assert.match(refusal, /is not a file from saveFile in this session/)
      // The old file stays, and the new process writes in a folder of its own.
      assert.deepEqual(fs.readFileSync(file), bytes)
      const next = valueOf(await second.run('return await saveFile("state.json", {})'))
      assert.notEqual(path.dirname(next), path.dirname(file))
      assert.deepEqual(fs.readFileSync(file), bytes)
      await second.end('stdin')
    })
