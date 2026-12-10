// The regex scanner of Workspace `search` (issue #332): the end of its worker, in each way, with test workers.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { REGEX_FAILED } from '../src/core/workspace.ts'
import { createRegexScanner, type RegexJob } from '../src/host/regexscan.ts'

const failing = fileURLToPath(new URL('./fixtures/regex-worker-fail.mjs', import.meta.url))
const never = new AbortController().signal

const job = (text: string): RegexJob => ({ patterns: ['a'], ignoreCase: false, text, kind: 'matches', cap: 10 })
const lines: string[] = []
const scanner = (options: { workerFile?: string; idleMs?: number } = {}) =>
  createRegexScanner({ ...options, log: line => lines.push(line) })
const failed = (err: Error): boolean => err.message.endsWith(REGEX_FAILED)
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise(go => setTimeout(go, 50))
}

// A scan that never settles must fail, not run forever: node:test has no default timeout.
describe('regex scanner: a worker that ends', { timeout: 60_000 }, () => {
  for (const how of ['throw', 'exit']) {
    test(`a worker that does a ${how} mid-scan fails the call with the fixed text and ends the worker`, async t => {
      const s = scanner({ workerFile: failing })
      t.after(() => s.close())
      await assert.rejects(s.session(() => 5000, never).scan(job(how)), failed)
      assert.equal(s.alive(), false)
    })
  }

  test('after a failure the session fails every later scan at once', async t => {
    const s = scanner({ workerFile: failing })
    t.after(() => s.close())
    const session = s.session(() => 5000, never)
    await assert.rejects(session.scan(job('throw')), failed)
    await assert.rejects(session.scan(job('fine')), failed)
  })

  test('a scan of the real worker works, and the worker ends after idleMs', async t => {
    const s = scanner({ idleMs: 100 })
    t.after(() => s.close())
    const r = await s.session(() => 5000, never).scan(job('banana\n'))
    assert.deepEqual(r.hits, [0, 1, 2, 0, 1, 4, 0, 1, 6])
    assert.equal(s.alive(), true)
    await until(() => !s.alive())
    assert.equal(s.alive(), false)
    const again = await s.session(() => 5000, never).scan(job('a\n'))
    assert.equal(again.counts[0], 1)
  })

  test('close ends the worker while a scan runs, and that scan is cancelled', async t => {
    const s = scanner({ workerFile: failing })
    t.after(() => s.close())
    const scan = s.session(() => 5000, never).scan(job('hang'))
    const result = assert.rejects(scan, (err: Error) => /cancel/.test(err.message))
    await until(() => s.alive())
    assert.equal(s.alive(), true)
    s.close()
    await result
    assert.equal(s.alive(), false)
  })

  test('a cancel of the call ends the running scan and the worker at once', async t => {
    const s = scanner({ workerFile: failing })
    t.after(() => s.close())
    const abort = new AbortController()
    const scan = s.session(() => 5000, abort.signal).scan(job('hang'))
    const result = assert.rejects(scan, (err: Error) => /cancel/.test(err.message))
    await until(() => s.alive())
    const began = performance.now()
    abort.abort()
    await result
    assert.equal(s.alive(), false)
    assert.ok(performance.now() - began < 500)
  })

  test('two sessions scan one at a time, and each deadline counts from its own start', async t => {
    const s = scanner({ workerFile: failing })
    t.after(() => s.close())
    const first = s.session(() => 400, never).scan(job('hang'))
    const second = s.session(() => 5000, never).scan(job('hang'))
    const both = Promise.allSettled([first, second])
    const began = performance.now()
    const [a, b] = await both
    assert.equal(a.status, 'rejected')
    assert.equal(b.status, 'rejected')
    // The second one started after the first ended, so it ran its own 1 s (fileMs), not what the first left.
    assert.ok(performance.now() - began >= 400 + 900)
  })
})
