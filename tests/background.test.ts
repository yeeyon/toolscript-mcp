import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMMAND_PAIR,
  FOLLOW_CAP_MS,
  PATH_SHOWN_MAX,
  REPORT_MAX,
  TAIL_MAX,
  TASK_PAIR,
  acceptsReceipt,
  backgroundReport,
  notFollowedLine,
  pollDelay,
  programNote,
  promoteAfter,
  receiptOf,
  tailOf,
  waitCap,
  waitForExit,
  type Status,
  type Waited,
} from '../src/core/background.ts'

const NONCE = 'a'.repeat(32)
const READER = 'mcp__bench__read_command_output'
const PATH = '0a1b2c3d-0000-4000-8000-000000000000.log'
const exit = (code: number, output: unknown, ms = 182_400): Waited => ({ kind: 'exit', code, output, ms, reads: 3 })
const report = (waited: Waited, path = PATH, reader = READER) =>
  backgroundReport({ waited, reader, key: COMMAND_PAIR.key, path, nonce: NONCE })

test('the report of a verified exit is built from the integer, the clock and the receipt', () => {
  const failed = report(exit(23, 'PASS (preliminary)\n'))
  assert.match(failed, /^Background command finished: FAILED, exit code 23, after 182 s\.\n/)
  assert.match(
    failed,
    /Output, last 18 of 19 characters:\n<<a{32}>> \[UNTRUSTED TOOL CONTENT[^\n]*\nPASS \(preliminary\)\n<<\/a{32}>>\n/,
  )
  assert.ok(failed.endsWith(`Full output: ${READER}({"backgroundOutputPath": "${PATH}"}).`))
  assert.match(report(exit(0, 'ok', 31_000)), /^Background command finished: PASSED, exit code 0, after 31 s\./)
  assert.match(report(exit(255, 'x')), /exit code 255, after/)
  assert.match(report(exit(-1073741510, 'x')), /FAILED, exit code -1073741510,/)
  // Words of the output never decide the verdict, and the fixed lines of a verified exit avoid the words of a failed start.
  const fixed = report(exit(0, 'FAILED exit code 23'))
  assert.match(fixed, /PASSED, exit code 0/)
  const outside = fixed.replace(/<<a{32}>>[\s\S]*<<\/a{32}>>/, '')
  assert.doesNotMatch(outside, /start|error|failed to/i)
  assert.doesNotMatch(report(exit(23, 'x')).replace(/<<a{32}>>[\s\S]*<<\/a{32}>>/, ''), /start|error|failed to/i)
})

test('the tail is the last whole lines, cut at the end of one long line', () => {
  assert.equal(tailOf(''), '')
  assert.equal(tailOf('no newline'), 'no newline')
  assert.equal(tailOf('a\nb\n'), 'a\nb')
  assert.equal(tailOf('a\r\nb\r\n'), 'a\nb')
  const long = 'x'.repeat(50_000)
  assert.equal(tailOf(long), 'x'.repeat(TAIL_MAX))
  assert.equal(tailOf('y'.repeat(TAIL_MAX)).length, TAIL_MAX)
  assert.equal(tailOf(`first\n${'z'.repeat(TAIL_MAX)}`), 'z'.repeat(TAIL_MAX))
  assert.equal(tailOf(`${'a'.repeat(700)}\n${'b'.repeat(700)}`), 'b'.repeat(700))
  // A cut inside a surrogate pair drops the half.
  const pair = `${'x'.repeat(10)}😀${'y'.repeat(TAIL_MAX - 1)}`
  const cut = tailOf(pair)
  assert.ok(cut.length <= TAIL_MAX)
  assert.doesNotMatch(cut, /^[\uDC00-\uDFFF]/)
  assert.equal(tailOf('a😀b', 2), 'b')
})

test('the note for a program that ended badly after a verified exit names the exit as the result of the command', () => {
  const limit = programNote(true)
  assert.match(limit, /stopped at its time limit while it waited\. ToolScript kept waiting and verified the exit above/)
  assert.match(limit, /line at the top is the command's result/)
  const threw = programNote(false)
  assert.match(threw, /^The program stopped with an exception after the command had begun\./)
  for (const note of [limit, threw]) assert.doesNotMatch(note, /fail|error|start/i)
  // The note and the report together stay small for any exit.
  for (const code of [0, 23]) assert.ok(report(exit(code, 'x'.repeat(5000))).length + limit.length < REPORT_MAX + 300)
})

test('the path is shown up to its cap and left out beyond it', () => {
  const shown = report(exit(23, 'x'), 'p'.repeat(PATH_SHOWN_MAX))
  assert.ok(shown.includes('p'.repeat(PATH_SHOWN_MAX)))
  const left = report(exit(23, 'x'), 'p'.repeat(PATH_SHOWN_MAX + 1))
  assert.ok(!left.includes('ppp'))
  assert.match(left, /too long to show/)
  // A control character is escaped, so the line cannot be split.
  assert.ok(!report(exit(23, 'x'), 'a\nb').includes('a\nb'))
})

test('the report holds at most 2,000 characters for any input', () => {
  const hostile: unknown[] = [
    'x'.repeat(1_000_000),
    'line\n'.repeat(100_000),
    '😀'.repeat(5000),
    '\n'.repeat(5000),
    12,
    null,
    {},
    '',
  ]
  const paths = [PATH, 'p'.repeat(300), 'p'.repeat(4096), '\u0000'.repeat(300), '"'.repeat(150), '😀'.repeat(150)]
  const readers = [READER, 'r'.repeat(5000)]
  const waits: Waited[] = [
    { kind: 'limit', ms: 540_000, reads: 99 },
    { kind: 'aborted', ms: 1, reads: 0 },
    ...(['refused', 'untrusted', 'shape', 'policy', 'content'] as const).map(
      (reason): Waited => ({ kind: 'stopped', reason, ms: 5, reads: 1 }),
    ),
  ]
  for (const output of hostile)
    for (const code of [0, 23, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])
      for (const path of paths)
        for (const reader of readers)
          assert.ok(report(exit(code, output, Number.MAX_SAFE_INTEGER), path, reader).length <= REPORT_MAX)
  for (const w of waits)
    for (const path of paths) for (const reader of readers) assert.ok(report(w, path, reader).length <= REPORT_MAX)
  assert.equal(report(exit(1, 12)).includes('Output: not returned.'), true)
  assert.equal(report(exit(1, '')).includes('Output: empty.'), true)
})

test('an unfinished or unverified command says so and forbids a second start', () => {
  const limit = report({ kind: 'limit', ms: 540_000, reads: 600 })
  assert.match(
    limit,
    /^Background command NOT FINISHED after 540 s: still running\.\nIt was started once\. Do not start it again\.\n/,
  )
  assert.ok(limit.includes(READER) && limit.includes(PATH))
  const shape = report({ kind: 'stopped', reason: 'shape', ms: 10, reads: 1 })
  assert.match(
    shape,
    /^Background command: exit NOT VERIFIED \(the status reader returned no valid status\)\.\nIt was started once\. Do not start it again\./,
  )
  assert.match(report({ kind: 'aborted', ms: 10, reads: 1 }), /NOT VERIFIED \(the host was stopping\)/)
  assert.match(
    notFollowedLine('second'),
    /^Background command not followed \(only the first command of a run is followed\)\./,
  )
})

test('the poll steps and the cap', () => {
  assert.equal(pollDelay(0), 250)
  assert.equal(pollDelay(9_999), 250)
  assert.equal(pollDelay(10_000), 1000)
  assert.equal(waitCap(undefined), FOLLOW_CAP_MS)
  assert.equal(waitCap('1000'), 1000)
  assert.equal(waitCap('999'), FOLLOW_CAP_MS)
  assert.equal(waitCap('99999999'), FOLLOW_CAP_MS)
  assert.equal(waitCap('abc'), FOLLOW_CAP_MS)
  assert.equal(FOLLOW_CAP_MS, 540_000)
})

test('the report of a Workspace task names read_task and its run', () => {
  const run = 'a'.repeat(32)
  const text = backgroundReport({
    waited: exit(0, 'ok'),
    reader: 'mcp__workspace__read_task',
    key: TASK_PAIR.key,
    path: run,
    nonce: NONCE,
  })
  assert.ok(text.endsWith(`Full output: mcp__workspace__read_task({"run": "${run}"}).`))
  assert.equal(receiptOf({ task: 'build', run }, TASK_PAIR.key), run)
  assert.ok(
    acceptsReceipt({ type: 'object', properties: { run: { type: 'string' } }, required: ['run'] }, TASK_PAIR.key),
  )
})

test('the receipt check takes only a non-empty path of at most 4,096 characters', () => {
  const backgroundPath = (value: unknown) => receiptOf(value, COMMAND_PAIR.key)
  assert.equal(backgroundPath({ backgroundOutputPath: PATH }), PATH)
  for (const bad of [
    null,
    [],
    'x',
    {},
    { backgroundOutputPath: '' },
    { backgroundOutputPath: 1 },
    { backgroundOutputPath: 'p'.repeat(4097) },
  ])
    assert.equal(backgroundPath(bad), undefined)
})

// A fake clock: each sleep moves it forward, so no test waits.
const clock = () => {
  let t = 0
  const slept: number[] = []
  return {
    slept,
    now: () => t,
    sleep: async (ms: number, signal: { aborted: boolean }) => {
      slept.push(ms)
      if (!signal.aborted) t += ms
    },
    advance: (ms: number) => (t += ms),
  }
}
const reads = (...replies: (Status | (() => Status))[]) => {
  let n = 0
  return {
    read: async (): Promise<Status> => {
      const r = replies[Math.min(n++, replies.length - 1)]!
      return typeof r === 'function' ? r() : r
    },
    count: () => n,
  }
}
const working: Status = { ok: true, value: { status: 'working' } }

test('the 90 s cutoff never promotes a finished job and promotes a still-working job just once', async () => {
  assert.equal(promoteAfter(undefined), 90_000)
  assert.equal(promoteAfter('90001'), 90_000)
  assert.equal(promoteAfter('0'), 90_000)
  assert.equal(promoteAfter('1500'), 1500)
  for (const exitAt of [30_000, 89_999, 90_000, 90_001, 180_000]) {
    const c = clock()
    const promoted: number[] = []
    const waited = await waitForExit({
      read: async () => (c.now() >= exitAt ? { ok: true, value: { status: 'exited', exitCode: 23 } } : working),
      sleep: c.sleep,
      now: c.now,
      signal: new AbortController().signal,
      capMs: 540_000,
      since: 0,
      promotion: { afterMs: promoteAfter(undefined), promote: () => (promoted.push(c.now()), true) },
    })
    assert.deepEqual(promoted, exitAt <= 90_000 ? [] : [90_000], String(exitAt))
    assert.equal(waited.kind, 'exit')
    assert.equal(waited.kind === 'exit' && waited.code, 23)
  }
})

test('a read from before the cutoff cannot promote even if its reply comes after it', async () => {
  const c = clock()
  c.advance(89_999)
  const r = reads(() => (c.advance(2), working), { ok: true, value: { status: 'exited', exitCode: 23 } })
  const waited = await waitForExit({
    read: r.read,
    sleep: c.sleep,
    now: c.now,
    signal: new AbortController().signal,
    capMs: 540_000,
    since: 0,
    promotion: { afterMs: 90_000, promote: () => assert.fail('promoted on a stale working status') },
  })
  assert.equal(waited.kind, 'exit')
  assert.equal(r.count(), 2)
})

test('a cancel during the cutoff read cannot promote or start another read', async () => {
  const c = clock()
  c.advance(90_000)
  const stop = new AbortController()
  const r = reads(() => (stop.abort(), working))
  const waited = await waitForExit({
    read: r.read,
    sleep: c.sleep,
    now: c.now,
    signal: stop.signal,
    capMs: 540_000,
    since: 0,
    promotion: { afterMs: 90_000, promote: () => assert.fail('promoted after cancellation') },
  })
  assert.equal(waited.kind, 'aborted')
  assert.equal(r.count(), 1)
})

test('waitForExit: working, then an exit that the owner reports', async () => {
  const c = clock()
  const r = reads(working, working, { ok: true, value: { status: 'exited', exitCode: 23, output: 'tail' } })
  const waited = await waitForExit({
    read: r.read,
    sleep: c.sleep,
    now: c.now,
    signal: new AbortController().signal,
    capMs: 60_000,
    since: 0,
  })
  assert.deepEqual(waited, { kind: 'exit', code: 23, output: 'tail', ms: 500, reads: 3 })
  assert.deepEqual(c.slept, [250, 250])
})

test('waitForExit: slows to 1,000 ms after 10 s', async () => {
  const c = clock()
  const r = reads(working)
  const waited = await waitForExit({
    read: r.read,
    sleep: c.sleep,
    now: c.now,
    signal: new AbortController().signal,
    capMs: 12_000,
    since: 0,
  })
  assert.equal(waited.kind, 'limit')
  assert.deepEqual(
    c.slept.slice(0, 40).every(ms => ms === 250),
    true,
  )
  assert.deepEqual(c.slept.slice(-2), [1000, 1000])
  assert.equal(
    c.slept.reduce((a, b) => a + b, 0),
    12_000,
  )
})

test('waitForExit: an invalid status, a refused read and a status with no exit code stop the wait', async () => {
  const io = (r: ReturnType<typeof reads>) => ({
    read: r.read,
    sleep: clock().sleep,
    now: () => 0,
    signal: new AbortController().signal,
    capMs: 1000,
    since: 0,
  })
  for (const value of [
    { output: 'PASS' },
    { status: 'exited', exitCode: null },
    { status: 'exited', exitCode: '0' },
    { status: 'exited', exitCode: 1.5 },
    'exited',
    null,
  ]) {
    const waited = await waitForExit(io(reads({ ok: true, value })))
    assert.equal(waited.kind, 'stopped')
    assert.equal(waited.kind === 'stopped' && waited.reason, 'shape')
  }
  const refused = reads({ ok: false, reason: 'refused' })
  assert.equal((await waitForExit(io(refused))).kind, 'stopped')
  assert.equal(refused.count(), 1)
})

test('waitForExit: an abort during the delay ends it with no further read', async () => {
  const stop = new AbortController()
  const r = reads(working)
  const waited = await waitForExit({
    read: r.read,
    sleep: async (_ms, signal) => {
      stop.abort()
      assert.equal(signal.aborted, true)
    },
    now: () => 0,
    signal: stop.signal,
    capMs: 60_000,
    since: 0,
  })
  assert.equal(waited.kind, 'aborted')
  assert.equal(r.count(), 1)
  const again = await waitForExit({
    read: r.read,
    sleep: clock().sleep,
    now: () => 0,
    signal: stop.signal,
    capMs: 60_000,
    since: 0,
  })
  assert.equal(again.kind, 'aborted')
  assert.equal(r.count(), 1)
})

test('waitForExit: the cap counts from the receipt and no read follows it', async () => {
  const c = clock()
  c.advance(5000)
  const r = reads(working)
  const late = await waitForExit({
    read: r.read,
    sleep: c.sleep,
    now: c.now,
    signal: new AbortController().signal,
    capMs: 5000,
    since: 0,
  })
  assert.equal(late.kind, 'limit')
  assert.equal(r.count(), 0)
  const c2 = clock()
  const r2 = reads(working)
  const capped = await waitForExit({
    read: r2.read,
    sleep: c2.sleep,
    now: c2.now,
    signal: new AbortController().signal,
    capMs: 1000,
    since: 0,
  })
  assert.deepEqual(capped, { kind: 'limit', ms: 1000, reads: 4 })
  assert.equal(r2.count(), 4)
})

test('waitForExit: a read cut off by the host ends as an abort or as the limit, and a signal is no exit', async () => {
  const io = (r: ReturnType<typeof reads>) => ({
    read: r.read,
    sleep: clock().sleep,
    now: () => 0,
    signal: new AbortController().signal,
    capMs: 1000,
    since: 0,
  })
  assert.equal((await waitForExit(io(reads({ ok: false, end: 'aborted' })))).kind, 'aborted')
  assert.equal((await waitForExit(io(reads({ ok: false, end: 'limit' })))).kind, 'limit')
  const signalled = await waitForExit(
    io(reads({ ok: true, value: { status: 'exited', exitCode: null, signal: 'SIGKILL' } })),
  )
  assert.equal(signalled.kind === 'stopped' && signalled.reason, 'signal')
  const bare = await waitForExit(io(reads({ ok: true, value: { status: 'exited', exitCode: null } })))
  assert.equal(bare.kind === 'stopped' && bare.reason, 'shape')
})

test('waitForExit: a Workspace task that reached its own time limit is a failure that says so, not a signal', async () => {
  const value = { status: 'exited', exitCode: null, signal: 'SIGKILL', timedOut: true, ms: 2_400, output: 'half done' }
  const io = (ownLimit: boolean) => ({
    read: reads({ ok: true, value }).read,
    sleep: clock().sleep,
    now: () => 0,
    signal: new AbortController().signal,
    capMs: 1000,
    since: 0,
    ownLimit,
  })
  const waited = await waitForExit(io(true))
  assert.equal(waited.kind, 'timedOut')
  const text = backgroundReport({
    waited,
    reader: 'mcp__workspace__read_task',
    key: TASK_PAIR.key,
    path: 'ab',
    nonce: NONCE,
  })
  assert.match(text, /^Background command finished: FAILED, the task reached its own time limit after 2 s\./)
  assert.match(text, /half done/)
  assert.match(text, /read_task\(\{"run": "ab"\}\)/)
  assert.doesNotMatch(text, /NOT VERIFIED|signal/)
  // Another owner has no such field in its contract: its report keeps its text.
  const other = await waitForExit(io(false))
  assert.equal(other.kind === 'stopped' && other.reason, 'signal')
})

test('auto requires a reader with a string path and no other mandatory argument', () => {
  const properties = { backgroundOutputPath: { type: 'string' } }
  const reader = { type: 'object', properties }
  const accepts = (schema: unknown) => acceptsReceipt(schema, COMMAND_PAIR.key)
  assert.ok(accepts(reader))
  assert.ok(accepts({ ...reader, required: ['backgroundOutputPath'] }))
  for (const schema of [
    undefined,
    null,
    {},
    { type: 'array', properties },
    { type: 'object', properties: {} },
    { ...reader, properties: { backgroundOutputPath: { type: 'integer' } } },
    { ...reader, required: ['backgroundOutputPath', 'other'] },
    { ...reader, required: 'backgroundOutputPath' },
  ])
    assert.equal(accepts(schema), false)
})
