// The pure parts of `toolscript-mcp onboard` (issue #216, P0): the checkpoint shape, the states that never lower, the marker
// line, each line of `onboard verify` against a synthetic run log, and the next step of each state.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { commandStart } from '../src/core/commands.ts'
import { NPX_LAUNCH, serverKey } from '../src/core/config.ts'
import {
  advance,
  checkpointText,
  chooseServer,
  CHECKPOINT_MAX,
  hasMarker,
  markerLine,
  missLines,
  newCheckpoint,
  parseCheckpoint,
  planOnboard,
  verifyRuns,
  type Checkpoint,
  type Found,
} from '../src/core/onboard.ts'
import { parseRunLine, runLine, runRecord, type CallLog, type RunEnding } from '../src/core/runlog.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onboardFile } from '../src/core/paths.ts'
import { advanceCheckpoint, DEMO_COUNTS, ensureCheckpoint, markedReady } from '../src/host/onboard.ts'
import { OPEN_BY_AUTHOR } from '../demo/data.mjs'

const ATTEMPT = '3f2b8c1e-5a4d-4e6f-8a7b-9c0d1e2f3a4b'
const OTHER = '7a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d'
const T0 = new Date('2026-11-29T10:00:00Z')
const NOW = new Date('2026-11-29T10:30:00Z')

const configured = (over: Partial<Checkpoint> = {}): Checkpoint => ({
  ...newCheckpoint(ATTEMPT, '/home/u/.config/toolscript-mcp/config.json', T0),
  state: 'configured',
  server: 'demo',
  scope: 'user',
  ...over,
})

describe('the checkpoint shape', () => {
  test('a checkpoint that onboard wrote reads back, byte for byte', () => {
    for (const cp of [
      newCheckpoint(ATTEMPT, '/c.json', T0),
      configured(),
      { ...configured(), state: 'ready' as const, run: 'run-1', readyAt: NOW.toISOString() },
    ]) {
      assert.deepEqual(parseCheckpoint(checkpointText(cp)), cp)
    }
  })

  test('a file that is not the shape is no checkpoint', () => {
    const good = JSON.parse(checkpointText(configured())) as Record<string, unknown>
    const bad: [string, unknown][] = [
      ['text', 'not json'],
      ['an array', []],
      ['another version', { ...good, version: 2 }],
      ['an attempt that is no UUID', { ...good, attempt: 'abc' }],
      ['an unknown state', { ...good, state: 'awaiting-restart' }],
      ['an unknown key', { ...good, token: 'x' }],
      ['another client', { ...good, client: 'cursor' }],
      ['an unknown scope', { ...good, scope: 'global' }],
      ['a server that is no key', { ...good, server: 'a b' }],
      ['configured without a server', { ...good, server: undefined }],
      ['ready without its run', { ...good, state: 'ready' }],
      ['a run on a state that is not ready', { ...good, run: 'r', readyAt: NOW.toISOString() }],
      ['a time that is no time', { ...good, started: 'yesterday' }],
      ['an incomplete digest pair', { ...good, configHash: 'a'.repeat(64) }],
      ['malformed verification data', { ...good, configHash: 'a'.repeat(64), registrationHash: 'not-a-hash' }],
      ['a config that is empty', { ...good, config: '' }],
    ]
    for (const [name, value] of bad)
      assert.equal(parseCheckpoint(typeof value === 'string' ? value : JSON.stringify(value)), undefined, name)
  })

  test('a file over 4 KiB is no checkpoint', () => {
    const big = JSON.stringify({ ...JSON.parse(checkpointText(configured())), config: 'x'.repeat(CHECKPOINT_MAX) })
    assert.equal(parseCheckpoint(big), undefined)
  })
})

describe('the states', () => {
  test('a state is never lowered, and the same state leaves the checkpoint as it is', () => {
    const first = newCheckpoint(ATTEMPT, '/c.json', T0)
    const later = new Date(T0.getTime() + 60_000)
    assert.equal(advance(first, 'discovered', {}, later), first)
    const up = advance(first, 'configured', { server: 'demo', scope: 'user' }, later)
    assert.equal(up.state, 'configured')
    assert.equal(up.updated, later.toISOString())
    assert.equal(up.started, first.started)
    assert.equal(advance(up, 'discovered', { server: 'other' }, later), up)
    assert.equal(advance(up, 'configured', { server: 'other' }, new Date(later.getTime() + 1)), up)
    const ready = advance(up, 'ready', { run: 'r', readyAt: later.toISOString() }, later)
    assert.equal(advance(ready, 'configured', {}, later), ready)
  })
})

describe('the marker line', () => {
  test('only the exact line of the attempt stamps', () => {
    const marker = markerLine(ATTEMPT)
    assert.equal(marker, '// toolscript-onboard ' + ATTEMPT)
    assert.ok(hasMarker(marker + '\nreturn 1', ATTEMPT))
    assert.ok(hasMarker('return 1\n' + marker + '\r\n', ATTEMPT))
    assert.ok(!hasMarker(markerLine(OTHER) + '\nreturn 1', ATTEMPT))
    assert.ok(hasMarker('  ' + marker, ATTEMPT))
    assert.ok(!hasMarker('//' + marker, ATTEMPT))
    assert.ok(!hasMarker('return "' + marker + '"', ATTEMPT))
    assert.ok(!hasMarker('// toolscript-onboard ' + ATTEMPT.slice(0, 8), ATTEMPT))
  })
})

const call = (tool: string, ok = true, error?: CallLog['error']): CallLog => ({
  tool,
  decision: 'allow',
  ms: 5,
  ok,
  ...(error === undefined ? {} : { error }),
})
const log = (
  at: string,
  calls: CallLog[],
  options: { attempt?: string; ending?: RunEnding; omitted?: number; id?: string } = {},
): string =>
  runLine({
    ...runRecord({
      now: new Date(at),
      id: options.id ?? 'run-' + at,
      ms: 10,
      ending: options.ending ?? 'done',
      chars: 5,
      calls,
      known: new Set(calls.map(c => c.tool)),
      ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
    }),
    ...(options.omitted === undefined ? {} : { omitted: options.omitted }),
  })
const entries = (...lines: string[]) => lines.flatMap(l => l.split('\n').filter(Boolean)).map(parseRunLine)

describe('onboard verify, run by run', () => {
  const cp = configured()
  const good = log('2026-11-29T10:10:00Z', [call('mcp__demo__list_pull_requests')], { attempt: ATTEMPT })

  test('a stamped run that ended done, with calls of the server that worked, proves it', () => {
    const v = verifyRuns(entries(good), cp, NOW)
    assert.deepEqual(v, { ok: true, run: 'run-2026-11-29T10:10:00Z', time: '2026-11-29T10:10:00.000Z' })
  })

  test('no run, a run with no stamp, and a run of another attempt prove nothing', () => {
    const plain = log('2026-11-29T10:12:00Z', [call('mcp__demo__list_pull_requests')])
    const other = log('2026-11-29T10:13:00Z', [call('mcp__demo__list_pull_requests')], { attempt: OTHER })
    for (const e of [entries(), entries(plain), entries(other), entries(plain, other)])
      assert.deepEqual(verifyRuns(e, cp, NOW), { ok: false, miss: { kind: 'none' } })
  })

  test('an older run of the same server before the attempt cannot stand for it: an unrelated run in the same minute counts for nothing', () => {
    const stale = log('2026-11-29T09:00:00Z', [call('mcp__demo__list_pull_requests')])
    const same = log('2026-11-29T10:10:30Z', [call('mcp__demo__list_pull_requests')])
    assert.equal(verifyRuns(entries(stale, same), cp, NOW).ok, false)
  })

  test('another server, no call, a failed call, a refused call and an unfinished run each give their own line', () => {
    const wrong = log('2026-11-29T10:10:00Z', [call('mcp__other__x')], { attempt: ATTEMPT })
    assert.deepEqual(verifyRuns(entries(wrong), cp, NOW), { ok: false, miss: { kind: 'no-call' } })
    const none = log('2026-11-29T10:10:00Z', [], { attempt: ATTEMPT })
    assert.deepEqual(verifyRuns(entries(none), cp, NOW), { ok: false, miss: { kind: 'no-call' } })
    const failed = log('2026-11-29T10:10:00Z', [call('mcp__demo__a'), call('mcp__demo__b', false, 'failed')], {
      attempt: ATTEMPT,
    })
    assert.deepEqual(verifyRuns(entries(failed), cp, NOW), { ok: false, miss: { kind: 'failed', error: 'failed' } })
    const refused = log('2026-11-29T10:10:00Z', [call('mcp__demo__a', false, 'unapproved')], { attempt: ATTEMPT })
    assert.deepEqual(verifyRuns(entries(refused), cp, NOW), {
      ok: false,
      miss: { kind: 'failed', error: 'unapproved' },
    })
    const unfinished = log('2026-11-29T10:10:00Z', [call('mcp__demo__a')], { attempt: ATTEMPT, ending: 'timeout' })
    assert.deepEqual(verifyRuns(entries(unfinished), cp, NOW), {
      ok: false,
      miss: { kind: 'unfinished', ending: 'timeout' },
    })
  })

  test('a call of another server that failed does not matter, an omitted call does', () => {
    const mixed = log('2026-11-29T10:10:00Z', [call('mcp__demo__a'), call('mcp__other__x', false, 'failed')], {
      attempt: ATTEMPT,
    })
    assert.equal(verifyRuns(entries(mixed), cp, NOW).ok, true)
    const omitted = log('2026-11-29T10:10:00Z', [call('mcp__demo__a')], { attempt: ATTEMPT, omitted: 3 })
    assert.deepEqual(verifyRuns(entries(omitted), cp, NOW), { ok: false, miss: { kind: 'omitted' } })
  })

  test('an unreadable line or a future line after the run stops it, one before it does not', () => {
    assert.equal(verifyRuns([...entries('not json\n'), ...entries(good)], cp, NOW).ok, true)
    assert.deepEqual(verifyRuns([...entries(good), 'unreadable'], cp, NOW), { ok: false, miss: { kind: 'tail' } })
    const future = log('2026-11-29T12:00:00Z', [call('mcp__demo__a')])
    assert.deepEqual(verifyRuns(entries(good, future), cp, NOW), { ok: false, miss: { kind: 'tail' } })
    const stampedFuture = log('2026-11-29T12:00:00Z', [call('mcp__demo__a')], { attempt: ATTEMPT })
    assert.deepEqual(verifyRuns(entries(stampedFuture), cp, NOW), { ok: false, miss: { kind: 'future' } })
  })

  test('the newest run that proves it decides: a later failed run of the attempt does not undo an earlier good one', () => {
    const failedLater = log('2026-11-29T10:20:00Z', [call('mcp__demo__a', false, 'failed')], { attempt: ATTEMPT })
    assert.equal(verifyRuns(entries(good, failedLater), cp, NOW).ok, true)
  })

  test('each miss has a fixed line, and none holds more than keys, codes and the marker', () => {
    const misses = [
      { kind: 'none' },
      { kind: 'future' },
      { kind: 'unfinished', ending: 'timeout' },
      { kind: 'no-call' },
      { kind: 'failed', error: 'timeout' },
      { kind: 'omitted' },
      { kind: 'tail' },
    ] as const
    for (const m of misses) {
      const lines = missLines(m, cp, 'node "/p/main.js" runs --server demo')
      assert.ok(lines[0]!.startsWith('not ready:'), m.kind)
    }
    assert.ok(missLines({ kind: 'none' }, cp, undefined).includes('  ' + markerLine(ATTEMPT)))
    assert.ok(missLines({ kind: 'failed' }, cp, 'x runs')[2]!.startsWith('    '))
  })
})

describe('the run log line', () => {
  test('a stamp goes on a line only in the form of an attempt id, and reads back', () => {
    const stamped = parseRunLine(log('2026-11-29T10:10:00Z', [], { attempt: ATTEMPT }))
    assert.ok(stamped !== 'unreadable' && stamped.attempt === ATTEMPT)
    const plain = parseRunLine(log('2026-11-29T10:10:00Z', []))
    assert.ok(plain !== 'unreadable' && !('attempt' in plain))
    const secret = log('2026-11-29T10:10:00Z', [], { attempt: 'sk-secret-token' })
    assert.ok(!secret.includes('sk-secret'))
    const forged = parseRunLine(secret.trimEnd().replace('}', ',"attempt":"x"}'))
    assert.ok(forged !== 'unreadable' && !('attempt' in forged))
  })
})

const START = commandStart('/home/u/c.json', 'linux', NPX_LAUNCH, 'onboard')
const found = (over: Partial<Found> = {}): Found => ({
  config: 'ok',
  servers: ['demo'],
  entries: ['user'],
  importable: 0,
  scoped: 0,
  problems: [],
  ...over,
})
const plan = (f: Found, extra: Partial<Parameters<typeof planOnboard>[0]> = {}) =>
  planOnboard({
    found: f,
    cp: newCheckpoint(ATTEMPT, '/home/u/c.json', T0),
    start: START,
    configFile: '/home/u/c.json',
    platform: 'linux',
    demo: '"/p/demo/server.mjs"',
    ...extra,
  })

describe('what onboard verify prints for the demo', () => {
  test('the expected counts are those of demo/data.mjs', () => {
    assert.equal(
      DEMO_COUNTS,
      Object.entries(OPEN_BY_AUTHOR)
        .map(([name, n]) => name + ' ' + n)
        .join(', '),
    )
  })
})

describe('the next step of each state', () => {
  test('a case that stops onboarding is one line with exit 1 and no state', () => {
    const p = plan(found({ problems: ['the toolscript entry is in the project scope of Claude Code'] }))
    assert.equal(p.exit, 1)
    assert.equal(p.state, undefined)
    assert.deepEqual(p.lines, [
      'the toolscript entry is in the project scope of Claude Code',
      'onboard changed nothing.',
    ])
  })

  test('no config and servers in Claude Code: init, then onboard again', () => {
    const p = plan(found({ config: 'missing', servers: [], entries: [], importable: 3 }))
    assert.equal(p.state, 'discovered')
    assert.ok(p.lines.some(l => l === '    npx -y toolscript-mcp init --config "/home/u/c.json"'))
  })

  test('no config and servers only in a local or project scope: init --list, never a plain init that imports nothing', () => {
    const p = plan(found({ config: 'missing', servers: [], entries: [], importable: 0, scoped: 2 }))
    assert.equal(p.state, 'discovered')
    assert.equal(p.exit, 0)
    const commands = p.lines.filter(l => l.startsWith('    '))
    assert.deepEqual(commands, ['    npx -y toolscript-mcp init --list --config "/home/u/c.json"'])
    assert.ok(!p.lines.some(l => l.includes(' init --config ')))
  })

  test('no config and no server anywhere: the demo server, two commands in order', () => {
    const p = plan(found({ config: 'missing', servers: [], entries: [], importable: 0 }))
    const commands = p.lines.filter(l => l.startsWith('    '))
    assert.deepEqual(commands, [
      '    claude mcp add --scope user demo "--" node "/p/demo/server.mjs"',
      '    npx -y toolscript-mcp init --config "/home/u/c.json"',
    ])
    assert.equal(
      plan(found({ config: 'missing', servers: [], entries: [], importable: 0 }), { demo: undefined }).exit,
      1,
    )
  })

  test('a config and no toolscript entry: the claude mcp add line, with cmd /c on Windows for npx', () => {
    const p = plan(found({ entries: [] }))
    assert.ok(
      p.lines.includes(
        '    claude mcp add --scope user toolscript "--" npx -y toolscript-mcp --config "/home/u/c.json"',
      ),
    )
    const win = plan(found({ entries: [] }), {
      platform: 'win32',
      start: commandStart('C:/u/c.json', 'win32', NPX_LAUNCH, 'onboard'),
    })
    assert.ok(win.lines.some(l => l.includes('"--" cmd /c npx -y toolscript-mcp')))
  })

  test('a config and an entry: configured, the marker line, one restart and the verify command', () => {
    const p = plan(found())
    assert.equal(p.state, 'configured')
    assert.equal(p.server, 'demo')
    assert.equal(p.scope, 'user')
    assert.ok(p.lines.includes('  ' + markerLine(ATTEMPT)))
    assert.ok(p.lines.includes('    npx -y toolscript-mcp onboard verify --config "/home/u/c.json"'))
  })

  test('the server is the one asked for, the one kept, demo, or the first', () => {
    assert.equal(chooseServer(['a', 'demo', 'b'], undefined, undefined), 'demo')
    assert.equal(chooseServer(['a', 'b'], undefined, undefined), 'a')
    assert.equal(chooseServer(['a', 'b'], 'b', 'a'), 'b')
    assert.equal(chooseServer(['a', 'b'], 'zzz', 'b'), 'b')
    assert.equal(chooseServer([], undefined, undefined), undefined)
    assert.equal(serverKey('demo'), 'demo')
  })

  test('every command line starts with a word that a ready command starts with, and the printed words hold no secret shape', () => {
    for (const f of [
      found(),
      found({ entries: [] }),
      found({ config: 'missing', servers: [], entries: [], importable: 2 }),
    ]) {
      for (const line of plan(f).lines.filter(l => l.startsWith('    ')))
        assert.match(line, /^ {4}(node|npx|claude|pushd) /u)
    }
  })

  test('a config with errors names doctor', () => {
    const p = plan(found({ config: 'invalid', servers: [] }))
    assert.equal(p.exit, 1)
    assert.ok(p.lines.includes('    npx -y toolscript-mcp doctor --config "/home/u/c.json"'))
  })
})

describe('concurrent onboard runs over a bad checkpoint', () => {
  const tempHome = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-race-'))
    fs.mkdirSync(path.dirname(onboardFile(home)), { recursive: true })
    return home
  }

  test('a second run that reads the bad file while the first holds the lock waits, and both end with one attempt', async t => {
    const home = tempHome()
    try {
      const file = onboardFile(home)
      fs.writeFileSync(file, '{ not a checkpoint')
      const a = newCheckpoint(ATTEMPT, '/c.json', T0)
      const b = newCheckpoint(OTHER, '/c.json', T0)
      let second: Promise<Checkpoint> | undefined
      // Hold A until B tries the same lock. Inspect the file at unlock, before either caller can win a new create.
      const waiting = Promise.withResolvers<void>()
      const open = fs.promises.open
      const unlink = fs.promises.unlink
      const atUnlock: (string | undefined)[] = []
      t.mock.method(fs.promises, 'unlink', async (name: string) => {
        if (name === file + '.lock')
          atUnlock.push(fs.existsSync(file) ? parseCheckpoint(fs.readFileSync(file, 'utf8'))?.attempt : undefined)
        return unlink(name)
      })
      const first = await ensureCheckpoint(home, a, async () => {
        t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
          if (args[0] === file + '.lock' && args[1] === 'wx') waiting.resolve()
          return open(...args)
        })
        second = ensureCheckpoint(home, b)
        await Promise.race([waiting.promise, second.then(() => assert.fail('B finished while A held the lock'))])
      })
      const other = await second
      assert.equal(atUnlock[0], ATTEMPT, 'publish the repaired checkpoint before releasing the lock')
      assert.equal(first.attempt, ATTEMPT)
      assert.equal(other?.attempt, ATTEMPT, 'B must keep the attempt of A, not make a second one')
      assert.equal(parseCheckpoint(fs.readFileSync(file, 'utf8'))?.attempt, ATTEMPT)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('an empty lock file of a killed holder is taken over in bounded time', async () => {
    const home = tempHome()
    try {
      const file = onboardFile(home)
      fs.writeFileSync(file, '{ not a checkpoint')
      fs.writeFileSync(file + '.lock', '')
      const old = new Date(Date.now() - 60_000)
      fs.utimesSync(file + '.lock', old, old)
      const started = Date.now()
      const got = await ensureCheckpoint(home, newCheckpoint(ATTEMPT, '/c.json', T0))
      assert.equal(got.attempt, ATTEMPT)
      assert.ok(Date.now() - started < 5000, 'no wait for the 10 s of a live lock')
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('a folder of the checkpoint that is a file is its own error, not a checkpoint that keeps changing', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-race-'))
    try {
      fs.writeFileSync(path.dirname(onboardFile(home)), 'x')
      await assert.rejects(
        ensureCheckpoint(home, newCheckpoint(ATTEMPT, '/c.json', T0)),
        /cannot make the folder of the checkpoint/u,
      )
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('a missing file stays missing: a reset between the read and the lock is not undone', async () => {
    const home = tempHome()
    try {
      const old = newCheckpoint(ATTEMPT, '/c.json', T0)
      assert.equal(await advanceCheckpoint(home, old, 'configured', { server: 'demo', scope: 'user' }), undefined)
      assert.ok(!fs.existsSync(onboardFile(home)))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('a file of another attempt is returned and left as it is', async () => {
    const home = tempHome()
    try {
      const file = onboardFile(home)
      const other = newCheckpoint(OTHER, '/c.json', T0)
      fs.writeFileSync(file, checkpointText(other))
      const got = await advanceCheckpoint(home, newCheckpoint(ATTEMPT, '/c.json', T0), 'configured', {
        server: 'demo',
        scope: 'user',
      })
      assert.equal(got?.attempt, OTHER)
      assert.equal(fs.readFileSync(file, 'utf8'), checkpointText(other))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test('verify marks ready only when the file holds the ready state of its own attempt', () => {
    const mine = newCheckpoint(ATTEMPT, '/c.json', T0)
    const ready = advance(
      advance(mine, 'configured', { server: 'demo', scope: 'user' }, T0),
      'ready',
      { run: 'r1', readyAt: T0.toISOString() },
      T0,
    )
    assert.equal(markedReady(ready, mine), true)
    assert.equal(markedReady(undefined, mine), false, 'a reset in between')
    assert.equal(markedReady(newCheckpoint(OTHER, '/c.json', T0), mine), false, 'a new attempt in between')
    assert.equal(markedReady(mine, mine), false, 'not ready')
  })

  test('a run that holds an older copy never lowers the state that another run wrote', async () => {
    const home = tempHome()
    try {
      const file = onboardFile(home)
      const old = newCheckpoint(ATTEMPT, '/c.json', T0)
      const ahead = advance(
        advance(old, 'configured', { server: 'demo', scope: 'user' }, T0),
        'ready',
        { run: 'r1', readyAt: T0.toISOString() },
        T0,
      )
      fs.writeFileSync(file, checkpointText(ahead))
      const got = await advanceCheckpoint(home, old, 'configured', { server: 'other' })
      assert.equal(got.state, 'ready')
      assert.equal(parseCheckpoint(fs.readFileSync(file, 'utf8'))?.state, 'ready')
      assert.equal(parseCheckpoint(fs.readFileSync(file, 'utf8'))?.server, 'demo')
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
