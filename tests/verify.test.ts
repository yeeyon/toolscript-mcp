// The verify command of issue #356: the trace writer, the judge, the failing control and the command line. No built host.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CASES,
  cutoffVerdict,
  invalidTiming,
  judge,
  leaks,
  lineOf,
  readTrace,
  runningAtCutoff,
  trace,
  TRACE_ENV,
  VOCABULARY,
} from './verify-trace.mjs'
import { cli, runVerify } from '../scripts/verify.mjs'
import { CONTROL } from './fixtures/verify-control-cases.mjs'

const CONTROL_FILE = path.join(import.meta.dirname, 'fixtures', 'verify-control.mjs')
const META = { commit: 'a'.repeat(40), dirty: false, bundle: 'b'.repeat(64), runner: 'c'.repeat(64) }
const quiet = { write: () => true }
const USER = os.userInfo().username
const scenario = (extra: object = {}) => ({ kind: 'scenario', id: 'answer-once', ok: true, elapsedMs: 5, ...extra })

describe('the writer', () => {
  test('accepts a line of facts', () => {
    const line = scenario({
      steps: [{ method: 'tools/call', state: 'task', atMs: 3 }],
      task: 'completed',
      command: 'failed',
      exitCode: 23,
      isError: false,
      commits: 1,
    })
    assert.equal(lineOf(line), JSON.stringify(line))
    assert.ok(lineOf(scenario({ exitCode: null })))
  })

  test('throws on a key, string, number or shape outside the closed sets', () => {
    for (const bad of [
      scenario({ extra: 1 }),
      scenario({ task: 'finished' }),
      scenario({ id: 'sample-1' }),
      scenario({ elapsedMs: 1.5 }),
      scenario({ elapsedMs: -1 }),
      scenario({ starts: Number.MAX_SAFE_INTEGER + 1 }),
      scenario({ steps: [{ method: 'tools/call', state: 'task', atMs: 1, extra: 1 }] }),
      scenario({ steps: Array.from({ length: 9 }, () => ({ method: 'tools/call', state: 'task', atMs: 1 })) }),
      scenario({ command: { word: 'failed' } }),
      scenario({ exitCode: 256 }),
      { kind: 'other' },
      [],
    ])
      assert.throws(() => lineOf(bad as never), TypeError, JSON.stringify(bad))
  })

  test('throws on a line over 2,000 characters', () => {
    const reasons = Object.fromEntries(CASES.map(c => [c.id, 'failed']))
    const verdict = { kind: 'verdict', ok: false, required: 1, passed: 0, badTrace: 0, reasons }
    assert.ok(lineOf(verdict))
    const long = 'x'.repeat(2100)
    assert.throws(() => lineOf(scenario({ id: long }), [long]), /too long/)
    const run = {
      kind: 'run',
      schema: 1,
      suite: 'tasks',
      mode: 'fast',
      commit: 'a'.repeat(40),
      dirty: false,
      bundle: 'b'.repeat(64),
      runner: 'c'.repeat(64),
      node: '22.13.0',
      platform: 'linux',
      arch: 'x64',
    }
    assert.ok(lineOf(run))
    for (const bad of [
      { ...run, commit: 'A'.repeat(40) },
      { ...run, node: 'v22' },
      { ...run, platform: '/home/me' },
    ])
      assert.throws(() => lineOf(bad), TypeError)
  })

  test('never writes a line built from planted values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-writer-'))
    const file = path.join(dir, 'trace.jsonl')
    const before = process.env[TRACE_ENV]
    process.env[TRACE_ENV] = file
    try {
      const planted = [
        'sample-1',
        'abcd1234-abcd-abcd-abcd-abcdabcdabcd.log',
        '123e4567-e89b-12d3-a456-426614174000',
        'PASS (preliminary)',
        'mcp__bench__start_command',
        'TOKEN=abc',
        path.join(dir, 'x.log'),
      ]
      for (const value of planted) {
        for (const key of ['task', 'command', 'id', 'reason', 'platform'])
          assert.throws(() => trace('answer-once', { elapsedMs: 1, [key]: value }), TypeError, `${key}: ${value}`)
        assert.throws(() => trace('answer-once', { elapsedMs: 1, steps: [{ method: value, state: 'task', atMs: 1 }] }))
      }
      assert.equal(fs.existsSync(file), false)
      trace('answer-once', { elapsedMs: 1 })
      invalidTiming('handle-94', { elapsedMs: 2 })
      const read = readTrace(fs.readFileSync(file, 'utf8'))
      assert.equal(read.bad, 0)
      assert.deepEqual(
        read.lines.map(l => [l.id, l.ok]),
        [
          ['answer-once', true],
          ['handle-94', false],
        ],
      )
    } finally {
      if (before === undefined) delete process.env[TRACE_ENV]
      else process.env[TRACE_ENV] = before
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the helper does nothing when the variable is unset', () => {
    const before = process.env[TRACE_ENV]
    delete process.env[TRACE_ENV]
    try {
      assert.equal(trace('answer-once', { elapsedMs: 1 }), undefined)
    } finally {
      if (before !== undefined) process.env[TRACE_ENV] = before
    }
  })

  test('the reader counts a bad line and finds the temp path or user name in a value', () => {
    const text = [JSON.stringify(scenario()), 'not json', JSON.stringify({ ...scenario(), extra: 1 })].join('\n')
    const read = readTrace(text)
    assert.equal(read.lines.length, 1)
    assert.equal(read.bad, 2)
    const line = { kind: 'scenario', id: 'answer-once', command: 'failed' }
    assert.equal(leaks([line], { paths: ['/tmp/x'], name: 'runner' }), false)
    assert.equal(leaks([{ ...line, id: '/tmp/x/home' }], { paths: ['/tmp/x'] }), true)
    assert.equal(leaks([{ ...line, id: 'jo' }], { name: 'jo' }), true)
    // A user named like a fixed word or like hex never turns a run red.
    for (const name of ['ed', 'fail', 'failed', 'dad', 'bee', 'run', 'tasks', 'ok', ''])
      assert.equal(leaks([{ ...line, commit: 'dadbee'.repeat(6) + 'dead' }], { name }), false, name)
  })

  test('a step that goes back in time or lies after elapsedMs is refused', () => {
    const step = (atMs: number) => ({ method: 'tools/call', state: 'task', atMs })
    assert.ok(lineOf(scenario({ elapsedMs: 10, steps: [step(0), step(4), step(10)] })))
    assert.throws(() => lineOf(scenario({ elapsedMs: 10, steps: [step(5), step(4)] })), /back in time/)
    assert.throws(() => lineOf(scenario({ elapsedMs: 10, steps: [step(11)] })), /after elapsedMs/)
  })
})

describe('the judge', () => {
  const [first] = CASES
  const required = CASES.filter(c => c.mode === 'fast')
  const pass = (c: { title: string }) => ({ type: 'test:pass', name: c.title, nesting: 0, skip: false, todo: false })
  const good = (c: { id: string; sampling?: boolean; error?: boolean }) =>
    scenario({ id: c.id, ...(c.sampling && { samplingRequests: 0 }), ...(c.error && { isError: true }) })
  const all = () => ({ events: required.map(pass), lines: required.map(good) })

  test('every case with its event and its line is ok', () => {
    const { events, lines } = all()
    const result = judge(required, events, lines)
    assert.equal(result.ok, true)
    assert.deepEqual(result.reasons, {})
  })

  const word = (change: (x: ReturnType<typeof all>) => void) => {
    const x = all()
    change(x)
    return judge(required, x.events, x.lines).words[first.id]
  }

  test('each reason word', () => {
    assert.equal(
      word(x => (x.events[0].skip = true)),
      'skipped',
    )
    assert.equal(
      word(x => (x.events[0].todo = true)),
      'skipped',
    )
    assert.equal(
      word(x => x.events.shift()),
      'unmatched',
    )
    assert.equal(
      word(x => (x.events[0].name = 'renamed')),
      'unmatched',
    )
    assert.equal(
      word(x => (x.events[0].type = 'test:fail')),
      'failed',
    )
    assert.equal(
      word(x => x.lines.shift()),
      'no-trace',
    )
    assert.equal(
      word(x => x.lines.push(x.lines[0])),
      'duplicate',
    )
    assert.equal(
      word(x => x.events.push(x.events[0])),
      'duplicate',
    )
    assert.equal(
      word(x => (x.lines[0].ok = false)),
      'failed',
    )
    assert.equal(
      word(x => (x.lines[0].task = 'failed')),
      'failed',
    )
    assert.equal(
      word(x => (x.lines[0].isError = true)),
      'failed',
    )
    assert.equal(
      word(x => (x.lines[0].samplingRequests = 1)),
      'sampling',
    )
    assert.equal(
      word(x => {
        x.events[0].type = 'test:fail'
        Object.assign(x.lines[0], { ok: false, reason: 'invalid-timing' })
      }),
      'invalid-timing',
    )
  })

  test('a line of an id outside the set is a bad trace, and the sampling count is required where the table says', () => {
    const x = all()
    x.lines.push(scenario({ id: 'handle-94' }))
    const stray = judge(required, x.events, x.lines)
    assert.equal(stray.badTrace, 1)
    assert.equal(stray.ok, false)
    const y = all()
    const sampled = y.lines.find(l => l.id === 'terminal-stable')
    delete sampled.samplingRequests
    assert.equal(judge(required, y.events, y.lines).words['terminal-stable'], 'bad-trace')
  })

  test('two ids of one test share its event', () => {
    const real = CASES.filter(c => c.mode === 'real-time')
    const events = [pass(real[0])]
    const lines = real.map(c => scenario({ id: c.id }))
    assert.equal(judge(real, events, lines).ok, true)
  })
})

describe('the cutoff decision of the real-time cases', () => {
  const sent = 1_000_000
  const start = { event: 'start', at: sent + 3000 }
  const exit = (at: number) => ({ event: 'exit', at })
  const read = (at: number) => ({ event: 'read', at })
  const verdict = (expected: string, resultType: string, records: object[]) =>
    cutoffVerdict({ expected, resultType, records, sent })

  test('an answer of the expected type is ok', () => {
    assert.equal(verdict('complete', 'complete', []), 'ok')
    assert.equal(verdict('task', 'task', []), 'ok')
  })

  test('an 88 s job promoted while it still ran at the window is invalid-timing', () => {
    assert.equal(verdict('complete', 'task', [start, read(sent + 90_000)]), 'invalid-timing')
  })

  test('an 88 s job promoted with no read in the window is a real failure', () => {
    assert.equal(verdict('complete', 'task', [start, read(sent + 89_999)]), 'failed')
  })

  test('a 94 s job answered inline after a read in the window is a real failure', () => {
    assert.equal(verdict('task', 'complete', [start, read(sent + 91_000)]), 'failed')
  })

  test('a 94 s job answered inline with no read in the window is invalid-timing', () => {
    assert.equal(verdict('task', 'complete', [start, read(sent + 89_000), exit(sent + 90_500)]), 'invalid-timing')
  })

  test('an exit record before the read in the window means the job was not running', () => {
    assert.equal(runningAtCutoff([start, exit(sent + 89_000), read(sent + 90_500)], sent), false)
    assert.equal(runningAtCutoff([start, read(sent + 90_500), exit(sent + 91_000)], sent), true)
    assert.equal(verdict('complete', 'task', [start, exit(sent + 89_000), read(sent + 90_500)]), 'failed')
  })
})

describe('the failing control, through the real path', () => {
  test('a skipped case, a case with no trace and a missing title turn the run red', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-control-'))
    try {
      const result = await runVerify({
        mode: 'fast',
        outDir: out,
        meta: META,
        table: CONTROL,
        testFile: CONTROL_FILE,
        stderr: quiet as never,
      })
      assert.deepEqual(result.words, {
        passes: 'ok',
        skipped: 'skipped',
        untraced: 'no-trace',
        missing: 'unmatched',
      })
      assert.equal(result.code, 1)
      assert.deepEqual(result.lines.slice(0, 4), [
        'passes ok',
        'skipped skipped',
        'untraced no-trace',
        'missing unmatched',
      ])
      assert.match(result.lines.at(-1) as string, /^tasks fast: red 1\/4 /)
      console.log(result.lines.join('\n') + '\nexit 1')
      const written = readTrace(
        fs.readFileSync(path.join(out, 'fast', 'tasks.jsonl'), 'utf8'),
        CONTROL.map(c => c.id),
        ['run', 'scenario', 'verdict'],
      )
      assert.equal(written.bad, 0)
      assert.deepEqual(
        written.lines.map(l => l.kind),
        ['run', 'scenario', 'verdict'],
      )
      assert.equal(written.lines.at(-1).ok, false)
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })

  const clash = VOCABULARY.has(USER)
    ? `the user name ${USER} is a fixed word of the trace, which no check may flag`
    : false
  test(
    'a trace line that holds the user name turns the run red and no scenario line is written',
    { skip: clash },
    async () => {
      const name = USER
      const table = [{ id: name, mode: 'fast', title: 'control case named after the user' }]
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-control-'))
      try {
        const result = await runVerify({
          mode: 'fast',
          outDir: out,
          meta: META,
          table,
          testFile: path.join(import.meta.dirname, 'fixtures', 'verify-control-leak.mjs'),
          stderr: quiet as never,
        })
        assert.equal(result.code, 1)
        assert.ok(result.lines.some(l => l.startsWith('bad-trace: a trace line holds')))
        const text = fs.readFileSync(path.join(out, 'fast', 'tasks.jsonl'), 'utf8')
        assert.deepEqual(
          text
            .trim()
            .split('\n')
            .map(l => JSON.parse(l).kind),
          ['run', 'verdict'],
        )
        assert.equal(JSON.parse(text.trim().split('\n')[1]).badTrace, 1)
      } finally {
        fs.rmSync(out, { recursive: true, force: true })
      }
    },
  )

  test('a stale trace file is removed at the start of a run', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-control-'))
    try {
      fs.mkdirSync(path.join(out, 'fast'))
      fs.writeFileSync(path.join(out, 'fast', 'tasks.jsonl'), 'stale\n')
      await runVerify({
        mode: 'fast',
        outDir: out,
        meta: META,
        table: CONTROL.slice(0, 1),
        testFile: CONTROL_FILE,
        stderr: quiet as never,
      })
      assert.doesNotMatch(fs.readFileSync(path.join(out, 'fast', 'tasks.jsonl'), 'utf8'), /stale/)
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })

  test('a table that holds only the traced passing case is green', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-control-'))
    try {
      const result = await runVerify({
        mode: 'fast',
        outDir: out,
        meta: META,
        table: CONTROL.slice(0, 1),
        testFile: CONTROL_FILE,
        stderr: quiet as never,
      })
      assert.deepEqual(result.words, { passes: 'ok' })
      assert.equal(result.code, 0)
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })
})

describe('the command line', () => {
  const run = async (argv: string[], root?: string) => {
    const out: string[] = []
    const err: string[] = []
    const code = await cli(argv, { out: s => out.push(s), err: s => err.push(s) }, root)
    return { code, out, err }
  }

  test('an unknown suite, flag or extra argument prints one usage line and exits 2', async () => {
    for (const argv of [[], ['other'], ['tasks', '--fast'], ['tasks', 'extra'], ['tasks', '--out']]) {
      const result = await run(argv)
      assert.equal(result.code, 2, argv.join(' '))
      assert.equal(result.err.length, 1)
      assert.match(result.err[0], /^usage: npm run verify -- tasks/)
    }
  })

  test('--out takes a folder, never the next flag', async () => {
    const result = await run(['tasks', '--out', '--real-time'])
    assert.equal(result.code, 2)
    assert.match(result.err[0], /^usage:/)
  })

  test('no git commit exits 1 with the reason', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-root-'))
    try {
      fs.mkdirSync(path.join(root, 'dist', 'host'), { recursive: true })
      fs.writeFileSync(path.join(root, 'dist', 'host', 'main.js'), '')
      // A temp folder inside a git work tree must not make rev-parse find a commit and start a real run.
      process.env.GIT_CEILING_DIRECTORIES = path.dirname(root)
      const result = await run(['tasks'], root)
      assert.equal(result.code, 1)
      assert.match(result.err[0], /no git commit/)
    } finally {
      delete process.env.GIT_CEILING_DIRECTORIES
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('a missing build says to build first and exits 2', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-root-'))
    try {
      const result = await run(['tasks'], root)
      assert.equal(result.code, 2)
      assert.match(result.err[0], /run npm run build first/)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
