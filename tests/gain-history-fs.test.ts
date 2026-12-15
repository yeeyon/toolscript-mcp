// The gain history on disk: a temp HOME only, never the real one. The log rotates at a small size that a test gives to
// `appendRunLog` as an option.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { MAX_FOLD_BYTES, emptyStore, gainRows, parseGain, shiftDay } from '../src/core/gain.ts'
import { lockText } from '../src/core/lock.ts'
import { writeConfig } from '../src/host/configfile.ts'
import { gainFile, gainLockFile, gainLockName, oldRunLogFile, runLogFile } from '../src/core/paths.ts'
import { readGainRows, runGain, type GainIo } from '../src/host/gain.ts'
import { STORE_WRITE_RETRIES, localDay, resetStore, writeStore } from '../src/host/gainstore.ts'
import { dropLock, takeLock, type LockFs } from '../src/host/oauthlock.ts'
import { appendRunLog, entriesOf, readLog } from '../src/host/runlog.ts'

const MAX = 1200

const withHome = async (body: (home: string) => Promise<void>): Promise<void> => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-fs-'))
  try {
    await body(home)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** A measured run line: a distinct id and byte counts, so a count of twice or none shows in the exact sums. */
const measured = (n: number, at = Date.now()): string =>
  `${JSON.stringify({
    time: new Date(at).toISOString(),
    id: `run-${n}`,
    ms: 1,
    ending: 'done',
    chars: 1,
    calls: [{ tool: 'mcp__github__list_issues', decision: 'allow', ms: 1, ok: true }],
    gain: { downstreamBytes: 1000 + n, returnedBytes: 10 + (n % 7) },
  })}\n`

const expected = (ns: number[]) => ({
  measured: ns.length,
  downstreamBytes: ns.reduce((s, n) => s + 1000 + n, 0),
  returnedBytes: ns.reduce((s, n) => s + 10 + (n % 7), 0),
})

const gain = async (home: string, args: string[] = ['--json'], io: Partial<GainIo> = {}) => {
  const printed: string[] = []
  const code = await runGain(args, { home, env: {}, print: t => printed.push(t), ...io })
  return { code, text: printed.join('\n') }
}

const totals = async (home: string) => {
  const r = await gain(home)
  assert.equal(r.code, 0, r.text)
  const j = JSON.parse(r.text)
  return { measured: j.measured, downstreamBytes: j.downstreamBytes, returnedBytes: j.returnedBytes }
}

const append = async (home: string, n: number, errors: string[] = [], options = {}) =>
  appendRunLog(home, measured(n), e => errors.push(e), { maxBytes: MAX, ...options })

const folded = (home: string) => {
  const parsed = parseGain(fs.readFileSync(gainFile(home), 'utf8'))
  assert.equal(parsed.kind, 'ok')
  return parsed.kind === 'ok' ? parsed.store : undefined
}

test('the score equals the sum of every measured line across 3 rotations and more', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const all: number[] = []
    for (let n = 0; n < 60; n++) {
      await append(home, n, errors)
      all.push(n)
      if (n % 7 === 0) assert.deepEqual(await totals(home), expected(all), `after ${n}`)
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
    // Both log files together cannot hold every line: the history holds the ones that left.
    const inLogs = [oldRunLogFile(home), runLogFile(home)]
      .map(f => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length)
      .reduce((a, b) => a + b, 0)
    assert.ok(inLogs < 60)
    const store = folded(home)!
    assert.ok(store.rows.length > 0)
    assert.match(store.folded ?? '', /^run-\d+$/)
    const text = fs.readFileSync(gainFile(home), 'utf8')
    for (const word of ['mcp__', 'list_issues', home, 'calls', 'chars'])
      assert.ok(!text.includes(word), `the file holds ${word}`)
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), [
      'folded',
      'foldedBytes',
      'foldedFirst',
      'resetAt',
      'rows',
      'version',
    ])
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(gainFile(home)).mode & 0o777, 0o600)
      assert.equal(fs.statSync(path.dirname(gainFile(home))).mode & 0o777, 0o700)
    }
  })
})

test('a rename that fails once after the fold counts no run twice and loses none', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const ok: number[] = []
    let failed = 0
    const rename = async (from: string, to: string) => {
      // Fail the first rename that follows a fold, once.
      if (failed === 0 && fs.existsSync(gainFile(home))) {
        failed++
        throw Object.assign(new Error('injected'), { code: 'EIO' })
      }
      await fs.promises.rename(from, to)
    }
    for (let n = 0; n < 50; n++) {
      const before = errors.length
      await append(home, n, errors, { rename })
      if (errors.length === before) ok.push(n)
    }
    assert.equal(failed, 1)
    assert.equal(errors.length, 1)
    assert.match(errors[0]!, /cannot write the run log: injected/)
    assert.deepEqual(await totals(home), expected(ok))
  })
})

test('a lock held by another holder rotates nothing, loses nothing and the next run folds', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const all: number[] = []
    // Fill the log to the edge, so that the next line rotates it.
    for (let n = 0; ; n++) {
      const size = fs.statSync(runLogFile(home), { throwIfNoEntry: false })?.size ?? 0
      if (n > 3 && size + Buffer.byteLength(measured(100)) > MAX) break
      await append(home, n, errors)
      all.push(n)
    }
    const held = await takeLock(gainLockName(home), Date.now() + 1000, 60_000)
    assert.ok(typeof held === 'object')
    const sizeBefore = fs.statSync(runLogFile(home)).size
    const started = Date.now()
    await append(home, 100, errors)
    all.push(100)
    assert.ok(Date.now() - started >= 1500, 'it waits for the lock')
    assert.ok(Date.now() - started < 6000, 'it waits only to the deadline')
    assert.ok(fs.statSync(runLogFile(home)).size > sizeBefore, 'the line is appended')
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
    if (typeof held === 'object') await dropLock(held)
    for (let n = 101; n < 120; n++) {
      await append(home, n, errors)
      all.push(n)
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
  })
})

test('an unreadable gain.json and a broken one never fail a run', async () => {
  await withHome(async home => {
    const errors: string[] = []
    fs.mkdirSync(gainFile(home), { recursive: true })
    const all: number[] = []
    for (let n = 0; n < 30; n++) {
      await append(home, n, errors)
      all.push(n)
    }
    assert.ok(
      errors.some(e => /gain history cannot be read/.test(e)),
      errors.join('\n'),
    )
    assert.ok(
      errors.every(e => !/cannot write the run log/.test(e)),
      errors.join('\n'),
    )
    // The runs that left the logs without a fold are not counted: the logs hold the rest.
    const r = await gain(home, [])
    assert.equal(r.code, 0)
    assert.match(r.text, /The saved history \(learned\/gain\.json\) cannot be read/)
    fs.rmSync(gainFile(home), { recursive: true })

    fs.writeFileSync(gainFile(home), '{ this is not json')
    const broken = await gain(home, [])
    assert.match(broken.text, /is not a gain history, so it was not counted/)
    const errors2: string[] = []
    for (let n = 100; n < 130; n++) await append(home, n, errors2)
    assert.deepEqual(errors2, [])
    assert.equal(folded(home)!.rows.length > 0, true)
    assert.doesNotMatch((await gain(home, [])).text, /not a gain history/)
  })
})

test('a gain.json of a newer version is never replaced', async () => {
  await withHome(async home => {
    fs.mkdirSync(path.dirname(gainFile(home)), { recursive: true })
    const future = JSON.stringify({ version: 2, rows: ['keep me'] })
    fs.writeFileSync(gainFile(home), future)
    const errors: string[] = []
    for (let n = 0; n < 30; n++) await append(home, n, errors)
    assert.ok(errors.some(e => /newer version/.test(e)))
    assert.equal(fs.readFileSync(gainFile(home), 'utf8'), future)
    assert.match((await gain(home, [])).text, /from a newer version of toolscript-mcp, so it was not counted/)
    const reset = await gain(home, ['--reset', '--yes'])
    assert.equal(reset.code, 1)
    assert.equal(fs.readFileSync(gainFile(home), 'utf8'), future)
  })
})

test('the history keeps the days of TOOLSCRIPT_GAIN_DAYS and a fold cuts the day in local time', async () => {
  await withHome(async home => {
    const noon = (ago: number) => {
      const t = new Date()
      return new Date(t.getFullYear(), t.getMonth(), t.getDate() - ago, 12).getTime()
    }
    const errors: string[] = []
    const env = { TOOLSCRIPT_GAIN_DAYS: '3' }
    // The first file holds runs of 6, 3, 2 and 1 day ago, and goes to runs.1.jsonl. The second rotation folds it.
    for (const [i, ago] of [6, 3, 2, 1].entries())
      await appendRunLog(home, measured(i, noon(ago)), e => errors.push(e), { maxBytes: 100_000, env })
    fs.renameSync(runLogFile(home), oldRunLogFile(home))
    await appendRunLog(home, measured(10, noon(0)), e => errors.push(e), { maxBytes: 100, env })
    await appendRunLog(home, measured(11, noon(0)), e => errors.push(e), { maxBytes: 100, env })
    assert.deepEqual(errors, [])
    const store = folded(home)!
    const today = localDay(new Date())
    // 3 days keep today and 2 before, and one more day for a reader in a zone ahead: the row 6 days ago is gone.
    assert.deepEqual(
      store.rows.map(r => r.day),
      [shiftDay(today, -3), shiftDay(today, -2), shiftDay(today, -1)],
    )
    assert.ok(store.rows.every(r => r.runs === 1 && r.servers?.join() === 'github'))
  })
})

test('reset: the marker, the run log kept, and the new runs counted', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const base = Date.now() - 3600_000
    const before: number[] = []
    for (let n = 0; n < 25; n++) {
      await appendRunLog(home, measured(n, base + n * 1000), e => errors.push(e), { maxBytes: MAX })
      before.push(n)
    }
    assert.deepEqual(await totals(home), expected(before))
    const logs = [oldRunLogFile(home), runLogFile(home)].map(f => fs.readFileSync(f))

    // No terminal and no --yes: nothing changes and the exit is 2.
    const none = await gain(home, ['--reset'])
    assert.equal(none.code, 2)
    assert.match(none.text, /--yes/)
    assert.deepEqual(await totals(home), expected(before))
    // A terminal that answers no, or something else than y or yes.
    for (const answer of ['n', '', 'maybe']) {
      const no = await gain(home, ['--reset'], { ask: async () => answer })
      assert.equal(no.code, 0)
      assert.equal(no.text, 'Nothing was changed.')
    }
    assert.deepEqual(await totals(home), expected(before))
    // A view flag or --yes alone is a usage error.
    assert.equal((await gain(home, ['--reset', '--json'])).code, 2)
    assert.equal((await gain(home, ['--yes'])).code, 2)

    const yes = await gain(home, ['--reset'], { ask: async () => ' YES ' })
    assert.equal(yes.code, 0)
    assert.equal(yes.text, 'Reset: the gain count starts now. The run log was not changed.')
    assert.deepEqual(await totals(home), expected([]))
    assert.deepEqual(
      [oldRunLogFile(home), runLogFile(home)].map(f => fs.readFileSync(f)),
      logs,
    )
    const marker = folded(home)!
    assert.equal(marker.rows.length, 0)
    assert.ok(marker.resetAt !== null)

    // New runs after the reset count, across a rotation, and the old ones never come back.
    const after: number[] = []
    const t0 = Date.now() + 1000
    for (let n = 100; n < 140; n++) {
      await appendRunLog(home, measured(n, t0 + n), e => errors.push(e), { maxBytes: MAX })
      after.push(n)
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(after))
    assert.match((await gain(home, [])).text, /Counted since the reset at 20\d\d-/)

    const again = await gain(home, ['--reset', '--yes'], { now: () => new Date(t0 + 60_000) })
    assert.equal(again.code, 0)
    assert.deepEqual(await totals(home), expected([]))
  })
})

test('a reset with no history yet writes the marker only', async () => {
  await withHome(async home => {
    const r = await gain(home, ['--reset', '--yes'])
    assert.equal(r.code, 0)
    assert.equal(fs.existsSync(runLogFile(home)), false)
    const store = folded(home)!
    assert.deepEqual([store.folded, store.rows.length], [null, 0])
  })
})

test('a write of the history that stays blocked is tried once and 4 times again, then given up', async () => {
  await withHome(async home => {
    let attempts = 0
    const put = async () => {
      attempts++
      throw Object.assign(new Error('blocked'), { code: 'EBUSY' })
    }
    await assert.rejects(writeStore(home, emptyStore(), put), /blocked/)
    assert.equal(attempts, 1 + STORE_WRITE_RETRIES)
  })
})

test('a line that a late writer adds to runs.1.jsonl after the fold read it is folded before the rename takes it away', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const all: number[] = []
    let late = false
    // The interleaving: host B opened the log before the last rotation and writes after host A read runs.1.jsonl.
    const write: typeof writeStore = async (h, store) => {
      await writeStore(h, store)
      if (!late) {
        late = true
        fs.appendFileSync(oldRunLogFile(h), measured(777))
        all.push(777)
      }
    }
    for (let n = 0; n < 40; n++) {
      await append(home, n, errors, { write })
      all.push(n)
    }
    assert.ok(late, 'a fold happened')
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
  })
})

test('a line that a host writes after another host overwrote the file it opened is written again', async t => {
  if (process.platform === 'win32') return t.skip('a file that is open cannot be replaced on Windows')
  await withHome(async home => {
    const errors: string[] = []
    let rotated = false
    // The interleaving: host B opened runs.jsonl; host A rotated twice, and the file of B is now overwritten.
    const afterOpen = async () => {
      if (rotated) return
      rotated = true
      fs.renameSync(runLogFile(home), oldRunLogFile(home))
      fs.writeFileSync(runLogFile(home), '')
      fs.renameSync(runLogFile(home), oldRunLogFile(home))
    }
    await append(home, 0, errors, { afterOpen })
    assert.ok(rotated)
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected([0]))
  })
})

/** An old log with the runs 0 to 2 and a current log with 3 and 4, so that the next line rotates (maxBytes 300). */
const twoLogs = (home: string): void => {
  fs.mkdirSync(path.dirname(runLogFile(home)), { recursive: true })
  fs.writeFileSync(oldRunLogFile(home), [0, 1, 2].map(n => measured(n)).join(''))
  fs.writeFileSync(runLogFile(home), [3, 4].map(n => measured(n)).join(''))
}

test('a fold whose rename failed, and a line that came into the old log after it, fold only the new part', async () => {
  await withHome(async home => {
    twoLogs(home)
    const errors: string[] = []
    let failed = 0
    const failOnce = async (from: string, to: string) => {
      if (failed++ === 0) throw Object.assign(new Error('injected'), { code: 'EIO' })
      await fs.promises.rename(from, to)
    }
    await append(home, 5, errors, { maxBytes: 300, rename: failOnce })
    assert.equal(errors.length, 1)
    assert.deepEqual(await totals(home), expected([0, 1, 2, 3, 4]))
    const checkpoint = folded(home)!
    assert.equal(checkpoint.foldedFirst, 'run-0')
    assert.equal(checkpoint.foldedBytes, fs.statSync(oldRunLogFile(home)).size)
    // The late line: a host that had the file open before the last rotation wrote it.
    fs.appendFileSync(oldRunLogFile(home), measured(6))
    await append(home, 7, errors, { maxBytes: 300 })
    assert.equal(errors.length, 1)
    assert.deepEqual(await totals(home), expected([0, 1, 2, 3, 4, 6, 7]))
    assert.equal(folded(home)!.foldedFirst, 'run-0')
  })
})

test('a fold whose lock was taken over and whose history was reset during a blocked write writes nothing', async () => {
  await withHome(async home => {
    twoLogs(home)
    const errors: string[] = []
    const oldBefore = fs.readFileSync(oldRunLogFile(home), 'utf8')
    const reset = JSON.stringify({ version: 1, folded: null, resetAt: new Date().toISOString(), rows: [] })
    let tries = 0
    const write: typeof writeStore = (h, store, put = writeConfig) =>
      writeStore(h, store, async (...args) => {
        tries++
        // The first try is blocked. While it waits, another host takes the lock over and resets the history.
        if (tries === 1) throw Object.assign(new Error('blocked'), { code: 'EBUSY' })
        fs.writeFileSync(gainLockFile(h), lockText({ pid: process.pid, id: 'another-host', at: Date.now() }))
        fs.writeFileSync(gainFile(h), reset)
        return put(...args)
      })
    await append(home, 5, errors, { maxBytes: 300, write })
    assert.equal(tries, 2)
    assert.equal(fs.readFileSync(gainFile(home), 'utf8'), reset)
    assert.equal(fs.readFileSync(oldRunLogFile(home), 'utf8'), oldBefore, 'the log was not rotated')
    assert.ok(
      errors.some(e => /lock was taken over/.test(e)),
      errors.join('\n'),
    )
    assert.ok(errors.every(e => !/cannot fold/.test(e)))
  })
})

test('a line that a rotation folded and then replaced before the writer looked is not written again', async t => {
  if (process.platform === 'win32') return t.skip('a file that is open cannot be replaced on Windows')
  await withHome(async home => {
    fs.mkdirSync(path.dirname(runLogFile(home)), { recursive: true })
    fs.writeFileSync(runLogFile(home), measured(0))
    const errors: string[] = []
    // Host B rotated: the file that host A has open is runs.1.jsonl now.
    const afterOpen = async () => fs.renameSync(runLogFile(home), oldRunLogFile(home))
    // After A wrote, a later rotation folds that file (with the line of A), then replaces it with a new one.
    const afterWrite = async () => {
      const bytes = fs.readFileSync(oldRunLogFile(home))
      const { rows } = gainRows(entriesOf(bytes.toString('utf8')), { dayOf: localDay, now: new Date() })
      await writeStore(home, {
        version: 1,
        folded: 'run-1',
        foldedFirst: 'run-0',
        foldedBytes: bytes.length,
        resetAt: null,
        rows,
      })
      fs.writeFileSync(runLogFile(home), measured(2))
      fs.renameSync(runLogFile(home), oldRunLogFile(home))
    }
    await append(home, 1, errors, { afterOpen, afterWrite })
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected([0, 1, 2]))
  })
})

test('a process that rotated during the fold leaves its small new log in place', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const all: number[] = []
    let swapped = false
    // The fold has written; then the log is rotated by a process that no longer needs the lock.
    const write: typeof writeStore = async (h, store) => {
      await writeStore(h, store)
      if (!swapped) {
        swapped = true
        fs.renameSync(runLogFile(h), oldRunLogFile(h))
        fs.writeFileSync(runLogFile(h), measured(999))
        all.push(999)
      }
    }
    for (let n = 0; n < 40; n++) {
      await append(home, n, errors, { write })
      all.push(n)
    }
    assert.ok(swapped)
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
  })
})

test('a reset that cannot make its lock fails and changes nothing', async () => {
  await withHome(async home => {
    const readOnly = {
      ...fs.promises,
      open: async () => {
        throw Object.assign(new Error('read-only'), { code: 'EROFS' })
      },
    } as unknown as LockFs
    const done = await resetStore(home, () => new Date(), readOnly)
    assert.equal(done.ok, false)
    assert.ok(!done.ok && done.text.includes(gainLockFile(home)), JSON.stringify(done))
    assert.equal(fs.existsSync(gainFile(home)), false)
  })
})

test('a reset whose lock was taken over between the read and the write changes nothing', async () => {
  await withHome(async home => {
    const later = new Date(Date.now() + 60_000)
    assert.equal((await gain(home, ['--reset', '--yes'], { now: () => later })).code, 0)
    const text = fs.readFileSync(gainFile(home), 'utf8')
    const taken = async () => {
      fs.writeFileSync(gainLockFile(home), lockText({ pid: process.pid, id: 'another-host', at: Date.now() }))
    }
    const done = await resetStore(home, () => new Date(later.getTime() + 1000), undefined, taken)
    assert.equal(done.ok, false)
    assert.ok(!done.ok && /lock was taken over/.test(done.text), JSON.stringify(done))
    assert.equal(fs.readFileSync(gainFile(home), 'utf8'), text)
  })
})

test('the time of a reset is taken after the question: a run that ended during it is not counted', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const base = Date.now() - 3600_000
    for (let n = 0; n < 3; n++) await appendRunLog(home, measured(n, base + n), e => errors.push(e), { maxBytes: MAX })
    const ask = async () => {
      await appendRunLog(home, measured(50, Date.now()), e => errors.push(e), { maxBytes: MAX })
      await new Promise(resolve => setTimeout(resolve, 20))
      return 'y'
    }
    const r = await gain(home, ['--reset'], { ask })
    assert.equal(r.code, 0)
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected([]))
    await appendRunLog(home, measured(51, Date.now() + 1000), e => errors.push(e), { maxBytes: MAX })
    assert.deepEqual(await totals(home), expected([51]))
  })
})

test('a reset that is confirmed after another one never moves the reset time back', async () => {
  await withHome(async home => {
    const later = new Date(Date.now() + 60_000)
    const ask = async () => {
      assert.equal((await gain(home, ['--reset', '--yes'], { now: () => later })).code, 0)
      return 'yes'
    }
    assert.equal((await gain(home, ['--reset'], { ask })).code, 0)
    assert.equal(folded(home)!.resetAt, later.toISOString())
  })
})

test('gain --reset with a gain.lock that is not a regular file names it and does not wait', async () => {
  await withHome(async home => {
    fs.mkdirSync(gainLockFile(home), { recursive: true })
    const started = Date.now()
    const r = await gain(home, ['--reset', '--yes'])
    assert.ok(Date.now() - started < 1500)
    assert.equal(r.code, 1)
    assert.ok(r.text.includes(`${gainLockFile(home)} is not a regular file`), r.text)
    assert.equal(fs.existsSync(gainFile(home)), false)
  })
})

test('a lock that another process took over during the fold stops the rotation: nothing is counted twice or lost', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const all: number[] = []
    const lockFile = `${gainLockName(home)}.lock`
    let taken = false
    // A slow write: the history is written, then another host takes the lock over (it looked stale to it).
    const write: typeof writeStore = async (h, store) => {
      await writeStore(h, store)
      if (!taken) {
        taken = true
        fs.writeFileSync(lockFile, lockText({ pid: process.pid, id: 'another-host', at: Date.now() }))
      }
    }
    let renamed = 0
    const rename = async (from: string, to: string) => {
      renamed++
      await fs.promises.rename(from, to)
    }
    let renamesAtTakeover = -1
    for (let n = 0; n < 60; n++) {
      await append(home, n, errors, { write, rename })
      all.push(n)
      if (taken && renamesAtTakeover < 0) {
        // The rotation that lost its lock made no rename. The other host is done: its lock goes.
        renamesAtTakeover = renamed
        fs.rmSync(lockFile)
      }
    }
    assert.ok(
      errors.some(e => /lock was taken over/.test(e)),
      errors.join('\n'),
    )
    assert.equal(errors.filter(e => /cannot write the run log/.test(e)).length, 0)
    assert.ok(taken && renamesAtTakeover >= 0, 'the takeover happened')
    assert.deepEqual(await totals(home), expected(all))
  })
})
test('a gain.lock that is not a regular file rotates the log without a fold and without waiting', async () => {
  await withHome(async home => {
    fs.mkdirSync(`${gainLockName(home)}.lock`, { recursive: true })
    const errors: string[] = []
    let slowest = 0
    for (let n = 0; n < 30; n++) {
      const started = Date.now()
      await append(home, n, errors)
      slowest = Math.max(slowest, Date.now() - started)
    }
    assert.ok(slowest < 1500, `an append took ${slowest} ms`)
    assert.ok(errors.some(e => /lock path is not a regular file/.test(e)))
    assert.equal(errors.filter(e => /cannot write the run log/.test(e)).length, 0)
    assert.ok(fs.existsSync(oldRunLogFile(home)), 'the log rotated')
    assert.equal(fs.existsSync(gainFile(home)), false)
    assert.ok(fs.statSync(runLogFile(home)).size <= MAX)
  })
})

test('an old log over the fold size rotates without a fold and says so', async () => {
  await withHome(async home => {
    const errors: string[] = []
    for (let n = 0; n < 6; n++) await append(home, n, errors)
    assert.ok(fs.existsSync(oldRunLogFile(home)))
    fs.truncateSync(oldRunLogFile(home), MAX_FOLD_BYTES + 1)
    // The first rotation after the file grew: it folds nothing, and only that one.
    for (let n = 6; n < 30 && !errors.some(e => /too large to fold/.test(e)); n++) await append(home, n, errors)
    assert.ok(
      errors.some(e => /too large to fold/.test(e)),
      errors.join('\n'),
    )
    assert.equal(fs.existsSync(gainFile(home)), false)
    assert.ok(fs.statSync(oldRunLogFile(home)).size <= MAX, 'the rotation replaced the big file')
  })
})

test('an old log with no usable run id is not folded, and its runs are not counted twice', async () => {
  await withHome(async home => {
    const errors: string[] = []
    const odd = (n: number) => measured(n).replace(`"id":"run-${n}"`, `"id":"odd_id/${n}"`)
    for (let n = 0; n < 40; n++) await appendRunLog(home, odd(n), e => errors.push(e), { maxBytes: MAX })
    assert.ok(errors.length > 0)
    assert.ok(
      errors.every(e => /no run id that the gain history can hold/.test(e)),
      errors.join('\n'),
    )
    assert.equal(fs.existsSync(gainFile(home)), false)
    // Only the runs still in the two logs count, each once.
    const inLogs = [oldRunLogFile(home), runLogFile(home)].flatMap(f =>
      fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => Number(/odd_id\/(\d+)/.exec(l)![1])),
    )
    assert.deepEqual(await totals(home), expected(inLogs))
  })
})

test('a rotation between the two log reads counts each run once', async () => {
  await withHome(async home => {
    fs.mkdirSync(path.dirname(runLogFile(home)), { recursive: true })
    fs.writeFileSync(runLogFile(home), [0, 1, 2].map(n => measured(n)).join(''))
    // The rotation lands after the current log was read and before the old one is: the file shows under both names.
    const read = async (file: string) => {
      const text = await readLog(file)
      if (file === runLogFile(home)) fs.renameSync(runLogFile(home), oldRunLogFile(home))
      return text
    }
    const r = await readGainRows(home, new Date(), 90, read)
    assert.equal(
      r.rows.reduce((s, x) => s + x.runs, 0),
      3,
    )
    assert.equal(
      r.rows.reduce((s, x) => s + x.downstreamBytes, 0),
      expected([0, 1, 2]).downstreamBytes,
    )
  })
})

test('lines that are not runs stay out of the skipped count, at every rotation', async () => {
  await withHome(async home => {
    fs.mkdirSync(path.dirname(runLogFile(home)), { recursive: true })
    fs.writeFileSync(runLogFile(home), 'bad line\n')
    const errors: string[] = []
    const all: number[] = []
    for (let n = 0; n < 40; n++) {
      await append(home, n, errors)
      all.push(n)
      const j = JSON.parse((await gain(home)).text)
      assert.equal(j.skipped, 0, `after ${n}`)
      assert.ok(j.unreadable <= 1)
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(await totals(home), expected(all))
    const text = (await gain(home, [])).text
    assert.doesNotMatch(text, /Skipped [1-9]/)
  })
})
