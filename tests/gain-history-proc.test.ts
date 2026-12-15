// Real processes on a temp HOME: two hosts that append across rotations, and the zones of the day (TZ is set in the
// environment of each child at spawn, never in this process).

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { oldRunLogFile, runLogFile } from '../src/core/paths.ts'
import { runGain } from '../src/host/gain.ts'

const CHILD = path.join(import.meta.dirname, 'gain-history-child.ts')

const withHome = async (body: (home: string) => Promise<void>): Promise<void> => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-proc-'))
  try {
    await body(home)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

const ARGS = ['--experimental-strip-types', '--no-warnings', CHILD]

const childAsync = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  new Promise<unknown>((resolve, reject) => {
    const proc = spawn(process.execPath, [...ARGS, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, ...env },
    })
    let out = ''
    proc.stdout.on('data', d => (out += d))
    proc.on('error', reject)
    proc.on('close', code => {
      if (code !== 0) reject(new Error(`child ${args[0]} exited ${code}`))
      else resolve(JSON.parse(out.trim().split('\n').at(-1)!))
    })
  })

const child = (args: string[], tz: string): unknown => {
  const r = spawnSync(process.execPath, [...ARGS, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, TZ: tz },
  })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!)
}

// The rotation size is 20000 bytes and the 120 lines are about 30000: exactly one rotation happens. A writer that stalls
// across a rotation still lands in `runs.1.jsonl`, which the next fold or the refold counts, and only a stall across two
// rotations can lose a line, so under any load the sum is exact by construction. An overcount always fails the equality.
test('two processes append across a rotation on one HOME and the sum is exact', async () => {
  await withHome(async home => {
    const results = (await Promise.all(
      ['a', 'b'].map(prefix => childAsync(['append', home, prefix, '60', '20000'])),
    )) as { ok: number[]; errors: string[] }[]
    const all = results.flatMap(r => r.ok)
    assert.ok(all.length > 0)
    const printed: string[] = []
    assert.equal(await runGain(['--json'], { home, env: {}, print: t => printed.push(t) }), 0)
    const json = JSON.parse(printed.join(''))
    assert.equal(json.measured, all.length)
    assert.equal(
      json.downstreamBytes,
      all.reduce((s, n) => s + 1000 + n, 0),
    )
    assert.equal(json.returnedBytes, all.length * 10)
    // The log rotated: the old file exists, and the history holds its runs.
    assert.ok(fs.existsSync(oldRunLogFile(home)), 'the log rotated')
  })
})

const ZONES = [
  { tz: 'Asia/Singapore', offset: -480, day: '2026-03-08' },
  { tz: 'America/New_York', offset: 300, day: '2026-03-07' },
  { tz: 'UTC', offset: 0, day: '2026-03-07' },
]

/** True when the child cuts the day in the zone that it was given; else the case skips with one line. */
const zoneWorks = (t: TestContext, tz: string, offset: number): boolean => {
  const probe = child(['probe'], tz) as { offset: number }
  if (probe.offset === offset) return true
  const message = `TZ=${tz} is ignored by Node here (offset ${probe.offset}, wanted ${offset}): skipped`
  console.log(message)
  t.skip(message)
  return false
}

const runLine = (time: string, id: string, down: number): string =>
  JSON.stringify({
    time,
    id,
    ms: 1,
    ending: 'done',
    chars: 1,
    calls: [{ tool: 'mcp__github__list', decision: 'allow', ms: 1, ok: true }],
    gain: { downstreamBytes: down, returnedBytes: 1 },
  })

const writeLogs = (home: string, old: string[], current: string[]): void => {
  fs.mkdirSync(path.dirname(runLogFile(home)), { recursive: true })
  if (old.length > 0) fs.writeFileSync(oldRunLogFile(home), `${old.join('\n')}\n`)
  fs.writeFileSync(runLogFile(home), `${current.join('\n')}\n`)
}

type Rows = { rows: { day: string; servers: string[] | null; runs: number; downstreamBytes: number }[] }
const dayRuns = (r: Rows): Record<string, number> => Object.fromEntries(r.rows.map(x => [x.day, x.runs]))

for (const { tz, offset, day } of ZONES) {
  test(`the day of a run is its local date: ${tz}`, async t => {
    if (!zoneWorks(t, tz, offset)) return
    assert.equal((child(['probe'], tz) as { day: string }).day, day)
    await withHome(async home => {
      writeLogs(home, [], [runLine('2026-03-07T23:30:00Z', 'x1', 1)])
      const r = child(['rows', home, '2026-03-09T12:00:00Z', '30'], tz) as Rows
      assert.deepEqual(dayRuns(r), { [day]: 1 })
    })
  })
}

test('days of 23 and 25 hours: each date is one row (New York)', async t => {
  if (!zoneWorks(t, 'America/New_York', 300)) return
  await withHome(async home => {
    // Both sides of 2026-03-08 (23 hours) and 2026-11-01 (25 hours, 01:30 twice).
    const times = [
      '2026-03-08T04:30:00Z', // 23:30 EST on 03-07
      '2026-03-08T06:59:00Z', // 01:59 EST on 03-08
      '2026-03-08T07:00:00Z', // 03:00 EDT on 03-08
      '2026-03-09T03:59:00Z', // 23:59 EDT on 03-08
      '2026-03-09T04:00:00Z', // 00:00 EDT on 03-09
      '2026-11-01T05:30:00Z', // 01:30 EDT on 11-01
      '2026-11-01T06:30:00Z', // 01:30 EST on 11-01, the second one
      '2026-11-02T04:59:00Z', // 23:59 EST on 11-01
      '2026-11-02T05:00:00Z', // 00:00 EST on 11-02
    ]
    writeLogs(
      home,
      [],
      times.map((time, i) => runLine(time, `d${i}`, 1 << i)),
    )
    const r = child(['rows', home, '2026-11-03T12:00:00Z', '400'], 'America/New_York') as Rows
    assert.deepEqual(dayRuns(r), {
      '2026-03-07': 1,
      '2026-03-08': 3,
      '2026-03-09': 1,
      '2026-11-01': 3,
      '2026-11-02': 1,
    })
    assert.equal(new Set(r.rows.map(x => x.day)).size, r.rows.length)
    assert.equal(
      r.rows.reduce((s, x) => s + x.downstreamBytes, 0),
      (1 << times.length) - 1,
    )
  })
})

test('a fold in Singapore then a read in New York keeps the folded date and cuts the live lines in New York', async t => {
  if (!zoneWorks(t, 'Asia/Singapore', -480) || !zoneWorks(t, 'America/New_York', 300)) return
  await withHome(async home => {
    const a = runLine('2026-03-07T23:30:00Z', 'a', 1) // 03-08 in Singapore, 03-07 in New York
    const b = runLine('2026-03-07T10:00:00Z', 'b', 2) // 03-07 in both
    const c = runLine('2026-03-08T01:00:00Z', 'c', 4) // 03-07 in New York
    const d = runLine('2026-03-07T23:45:00Z', 'd', 8)
    const e = runLine('2026-03-08T04:30:00Z', 'e', 16)
    writeLogs(home, [a, b], [c])
    // The trigger line rotates the log: the old file (a, b) is folded with the Singapore days.
    const folded = child(['fold', home, '2026-03-09T00:00:00Z', d], 'Asia/Singapore') as { errors: string[] }
    assert.deepEqual(folded.errors, [])
    fs.appendFileSync(runLogFile(home), `${e}\n`)
    const sg = child(['rows', home, '2026-03-09T12:00:00Z', '30'], 'Asia/Singapore') as Rows
    assert.deepEqual(dayRuns(sg), { '2026-03-07': 1, '2026-03-08': 4 })
    const ny = child(['rows', home, '2026-03-09T12:00:00Z', '30'], 'America/New_York') as Rows
    // The folded row of `a` keeps 03-08. Its lines are never cut again; c, d and e are cut in New York time.
    assert.deepEqual(dayRuns(ny), { '2026-03-07': 4, '2026-03-08': 1 })
    assert.equal(
      ny.rows.reduce((s, x) => s + x.downstreamBytes, 0),
      1 + 2 + 4 + 8 + 16,
    )
  })
})
