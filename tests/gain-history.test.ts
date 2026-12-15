import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_GAIN_BYTES,
  dayOfParts,
  emptyStore,
  gainDays,
  gainJson,
  gainLines,
  gainReport,
  gainRows,
  gainWindow,
  isDay,
  lastRunId,
  mergeRows,
  parseGain,
  pruneRows,
  shiftDay,
  storeText,
  totalsOf,
  windowRows,
  type GainRow,
} from '../src/core/gain.ts'
import { parseRunLine } from '../src/core/runlog.ts'

const utcDay = (t: Date): string => dayOfParts(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
// A zone 8 hours ahead of UTC, as a function: the pure rule takes any day function.
const aheadDay = (t: Date): string => utcDay(new Date(t.getTime() + 8 * 3600_000))
const NOW = new Date('2026-12-15T10:00:00Z')

const line = (time: string, tools: string[], gain?: { d: number; r: number }, id = time) =>
  parseRunLine(
    JSON.stringify({
      time,
      id,
      ms: 1,
      ending: 'done',
      chars: 1,
      calls: tools.map(tool => ({ tool, decision: 'allow', ms: 1, ok: true })),
      ...(gain && { gain: { downstreamBytes: gain.d, returnedBytes: gain.r } }),
    }),
  )

const row = (day: string, servers: string[] | null, runs = 1, d = 100, r = 10, skipped = 0): GainRow => ({
  day,
  servers,
  runs,
  skipped,
  downstreamBytes: d,
  returnedBytes: r,
})

test('calendar steps never use 24 hours: every date once across month ends, a leap day and a year end', () => {
  assert.equal(shiftDay('2026-01-31', 1), '2026-02-01')
  assert.equal(shiftDay('2026-02-28', 1), '2026-03-01')
  assert.equal(shiftDay('2028-02-28', 1), '2028-02-29')
  assert.equal(shiftDay('2028-02-29', 1), '2028-03-01')
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01')
  assert.equal(shiftDay('2027-01-01', -1), '2026-12-31')
  const seen = new Set<string>()
  let day = '2027-12-01'
  for (let i = 0; i < 800; i++) {
    assert.ok(isDay(day), day)
    assert.ok(!seen.has(day), `twice: ${day}`)
    seen.add(day)
    const next = shiftDay(day, 1)
    assert.ok(next > day)
    assert.equal(shiftDay(next, -1), day)
    day = next
  }
  assert.ok(seen.has('2028-02-29') && !seen.has('2028-02-30') && seen.has('2028-12-31'))
})

test('a window across the days of 23 and 25 hours shows each date once', () => {
  // 2026-03-08 has 23 hours in New York and 2026-11-01 has 25: a date step reads no zone, so they are plain days.
  assert.deepEqual(gainWindow('2026-03-09', 4), { days: 4, since: '2026-03-06', until: '2026-03-09' })
  assert.deepEqual(gainWindow('2026-11-02', 3), { days: 3, since: '2026-10-31', until: '2026-11-02' })
  assert.deepEqual(gainWindow('2026-12-15', 90), { days: 90, since: '2026-09-17', until: '2026-12-15' })
  assert.deepEqual(
    [0, 1, 2, 3].map(n => shiftDay('2026-03-06', n)),
    ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'],
  )
  assert.deepEqual(
    [0, 1, 2].map(n => shiftDay('2026-10-31', n)),
    ['2026-10-31', '2026-11-01', '2026-11-02'],
  )
})

test('isDay accepts real dates only', () => {
  for (const bad of ['2026-02-30', '2026-13-01', '2026-1-01', '1999-12-31', 'x', 7, null, '2026-02-29'])
    assert.equal(isDay(bad), false, String(bad))
  assert.equal(isDay('2028-02-29'), true)
})

test('gainRows: server sets, skipped runs and the day function of the caller', () => {
  const entries = [
    line('2026-12-14T20:00:00Z', ['mcp__github__list', 'mcp__atlassian__get', 'mcp__github__get'], { d: 400, r: 40 }),
    line('2026-12-14T21:00:00Z', ['mcp__github__list'], { d: 100, r: 10 }),
    line('2026-12-14T21:30:00Z', ['mcp__github__list']),
    'unreadable' as const,
    line('2026-12-14T22:00:00Z', [], { d: 5, r: 1 }),
  ]
  const utc = gainRows(entries, { dayOf: utcDay, now: NOW })
  assert.equal(utc.unreadable, 1)
  assert.deepEqual(utc.rows, [
    row('2026-12-14', null, 1, 5, 1),
    row('2026-12-14', ['atlassian', 'github'], 1, 400, 40),
    row('2026-12-14', ['github'], 1, 100, 10, 1),
  ])
  // 20:00 UTC is 04:00 the next day 8 hours ahead: the day comes from the function, not from the text of the time.
  const ahead = gainRows(entries, { dayOf: aheadDay, now: NOW })
  assert.deepEqual(
    ahead.rows.map(r => `${r.day} ${r.servers?.join('+') ?? '-'}`),
    ['2026-12-15 -', '2026-12-15 atlassian+github', '2026-12-15 github'],
  )
})

test('gainRows: a key outside the rule, more than 8 servers and a call with no tool go to other', () => {
  const nine = Array.from({ length: 9 }, (_, i) => `mcp__s${i}__t`)
  const entries = [
    line('2026-12-14T10:00:00Z', ['mcp__bad.key__t'], { d: 1, r: 1 }),
    line('2026-12-14T10:01:00Z', ['plain-tool'], { d: 1, r: 1 }),
    line('2026-12-14T10:02:00Z', nine, { d: 1, r: 1 }),
    line('2026-12-14T10:03:00Z', ['mcp__a__t'], { d: 1, r: 1 }),
    line('2026-12-14T10:04:00Z', [`mcp__${'x'.repeat(65)}__t`], { d: 1, r: 1 }),
    line('2026-12-14T10:05:00Z', [`mcp__${'x'.repeat(64)}__t`], { d: 1, r: 1 }),
  ]
  const { rows } = gainRows(entries, { dayOf: utcDay, now: NOW })
  assert.deepEqual(
    rows.map(r => [r.servers?.join('+') ?? null, r.runs]),
    [
      [null, 4],
      [['x'.repeat(64)].join(''), 1],
      ['a', 1],
    ].sort((a, b) => String(a[0] ?? '').localeCompare(String(b[0] ?? ''))),
  )
})

test('gainRows: at most 16 server sets for a day, later ones merge into other', () => {
  const entries = Array.from({ length: 20 }, (_, i) =>
    line(`2026-12-14T10:${String(i).padStart(2, '0')}:00Z`, [`mcp__s${String(i).padStart(2, '0')}__t`], {
      d: 10,
      r: 1,
    }),
  )
  const { rows } = gainRows(entries, { dayOf: utcDay, now: NOW })
  assert.equal(rows.length, 16)
  const other = rows.find(r => r.servers === null)!
  assert.equal(other.runs, 5)
  assert.equal(totalsOf(rows).measured, 20)
  // The same rule runs when two lists of rows are added.
  const merged = mergeRows(rows, [row('2026-12-14', ['zzz'])])
  assert.equal(merged.length, 16)
  assert.equal(merged.find(r => r.servers === null)!.runs, 6)
})

test('gainRows: the reset time and future lines count nowhere', () => {
  const entries = [
    line('2026-12-14T10:00:00Z', ['mcp__a__t'], { d: 1, r: 1 }, 'a'),
    line('2026-12-14T11:00:00Z', ['mcp__a__t'], { d: 2, r: 1 }, 'b'),
    line('2026-12-14T12:00:00Z', ['mcp__a__t'], { d: 4, r: 1 }, 'c'),
    line('2026-12-20T12:00:00Z', ['mcp__a__t'], { d: 8, r: 1 }, 'future'),
  ]
  const after = Date.parse('2026-12-14T11:00:00Z')
  const { rows, unreadable } = gainRows(entries, { dayOf: utcDay, now: NOW, after })
  assert.equal(unreadable, 0)
  assert.deepEqual(rows, [row('2026-12-14', ['a'], 1, 4, 1)])
  assert.equal(lastRunId(entries), 'future')
  assert.equal(lastRunId(['unreadable', entries[0]!, 'unreadable']), 'a')
  assert.equal(lastRunId(['unreadable']), undefined)
})

test('lastRunId returns only an id that gain.json can hold', () => {
  const entries = [
    line('2026-12-14T10:00:00Z', [], undefined, 'good-1'),
    line('2026-12-14T10:01:00Z', [], undefined, 'odd_id/2'),
  ]
  assert.equal(lastRunId(entries), 'good-1')
  assert.equal(lastRunId([entries[1]!]), undefined)
  assert.equal(lastRunId([line('2026-12-14T10:00:00Z', [], undefined, 'x'.repeat(65))]), undefined)
  assert.equal(
    lastRunId([line('2026-12-14T10:00:00Z', [], undefined, '3f2a9c1e-0d4b-4c7a-9e11-0123456789ab')]),
    '3f2a9c1e-0d4b-4c7a-9e11-0123456789ab',
  )
})

test('gainRows: a time that does not parse is unreadable', () => {
  const bad = line('not a time', ['mcp__a__t'], { d: 1, r: 1 })
  assert.equal(gainRows([bad], { dayOf: utcDay, now: NOW }).unreadable, 1)
})

test('parseGain keeps good rows and refuses planted ones', () => {
  const good = row('2026-12-14', ['a', 'b'], 2, 20, 2)
  const text = (rows: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 1, folded: 'abc-1', resetAt: null, rows, ...extra })
  const parsed = parseGain(
    text([
      good,
      { ...good, runs: 99 },
      { ...good, day: '2026-12-13', runs: 1.5 },
      { ...good, day: '2026-12-12', runs: -1 },
      { ...good, day: '2026-12-11', servers: ['C:/Users/me/secret'] },
      { ...good, day: '2026-12-10', servers: ['b', 'a'] },
      { ...good, day: '2026-12-09', servers: ['a', 'a'] },
      { ...good, day: '2026-12-08', servers: [] },
      { ...good, day: '2026-12-07', servers: ['__proto__'] },
      { ...good, day: '2026-12-06', servers: ['__proto__x'], downstreamBytes: 2 ** 60 },
      { ...good, day: '2026-02-30' },
      { ...good, day: '2026-12-05', servers: null },
      'x',
    ]),
  )
  assert.equal(parsed.kind, 'ok')
  if (parsed.kind !== 'ok') return
  assert.deepEqual(parsed.store.rows, [row('2026-12-05', null, 2, 20, 2), good])
  assert.equal(parsed.store.folded, 'abc-1')
  assert.equal(Object.getPrototypeOf(parsed.store.rows[0]), Object.prototype)
})

test('parseGain: a prototype key at the top, a big text, a newer version and broken text', () => {
  assert.equal(parseGain('{"version":1,"folded":null,"resetAt":null,"rows":[],"__proto__":{"x":1}}').kind, 'ok')
  assert.equal(({} as Record<string, unknown>).x, undefined)
  assert.equal(parseGain(' '.repeat(3 * 1024 * 1024)).kind, 'broken')
  assert.equal(parseGain('{"version":2,"rows":[]}').kind, 'newer')
  assert.equal(parseGain('{"version":1.5,"rows":[]}').kind, 'broken')
  assert.equal(parseGain('not json').kind, 'broken')
  assert.equal(parseGain('[]').kind, 'broken')
  assert.equal(parseGain('{"version":1,"folded":"../x","resetAt":null,"rows":[]}').kind, 'broken')
  assert.equal(parseGain('{"version":1,"folded":null,"resetAt":"never","rows":[]}').kind, 'broken')
  assert.equal(parseGain('{"version":1,"folded":null,"resetAt":null}').kind, 'broken')
  const stamp = parseGain('{"version":1,"folded":null,"resetAt":"2026-12-15T10:00:00+08:00","rows":[]}')
  assert.equal(stamp.kind === 'ok' && stamp.store.resetAt, '2026-12-15T02:00:00.000Z')
})

test('storeText round-trips and drops the oldest days above the cap', () => {
  const rows = [row('2026-12-13', ['a']), row('2026-12-14', null)]
  const parsed = parseGain(storeText({ ...emptyStore(), folded: 'x1', rows }))
  assert.deepEqual(parsed, {
    kind: 'ok',
    store: { version: 1, folded: 'x1', foldedFirst: null, foldedBytes: null, resetAt: null, rows },
  })
  const checkpoint = parseGain(storeText({ ...emptyStore(), folded: 'x9', foldedFirst: 'x1', foldedBytes: 1234, rows }))
  assert.deepEqual(checkpoint.kind === 'ok' && [checkpoint.store.foldedFirst, checkpoint.store.foldedBytes], [
    'x1',
    1234,
  ])
  // A file from before the checkpoint has neither field; one field alone, or a bad one, is not a store.
  assert.equal(parseGain('{"version":1,"folded":"x1","resetAt":null,"rows":[]}').kind, 'ok')
  for (const extra of [
    '"foldedFirst":"x1"',
    '"foldedBytes":5',
    '"foldedFirst":"a/b","foldedBytes":5',
    '"foldedFirst":"x1","foldedBytes":-1',
  ])
    assert.equal(parseGain(`{"version":1,"folded":"x1","resetAt":null,${extra},"rows":[]}`).kind, 'broken', extra)
  const many: GainRow[] = []
  let day = '2026-01-01'
  for (let d = 0; d < 400; d++) {
    for (let s = 0; s < 16; s++) many.push(row(day, s === 0 ? null : [`s${String(s).padStart(2, '0')}`]))
    day = shiftDay(day, 1)
  }
  const small = storeText({ ...emptyStore(), rows: many })
  assert.ok(small.length <= MAX_GAIN_BYTES)
  const kept = parseGain(small)
  assert.equal(kept.kind, 'ok')
  if (kept.kind === 'ok') {
    assert.ok(kept.store.rows.length > 0)
    assert.equal(kept.store.rows.at(-1)!.day, shiftDay('2026-01-01', 399))
  }
})

test('prune keeps the window and one more day, and the reader window ends the day after its today', () => {
  const rows = ['2026-09-15', '2026-09-16', '2026-09-17', '2026-12-15', '2026-12-16', '2026-12-17'].map(d =>
    row(d, null),
  )
  assert.deepEqual(
    pruneRows(rows, '2026-12-15', 90).map(r => r.day),
    ['2026-09-16', '2026-09-17', '2026-12-15', '2026-12-16', '2026-12-17'],
  )
  assert.deepEqual(
    windowRows(rows, gainWindow('2026-12-15', 90)).map(r => r.day),
    ['2026-09-17', '2026-12-15', '2026-12-16'],
  )
})

test('gainDays reads the variable', () => {
  assert.deepEqual(gainDays(undefined), { days: 90 })
  assert.deepEqual(gainDays('30'), { days: 30 })
  assert.deepEqual(gainDays('730'), { days: 730 })
  for (const bad of ['0', '731', '-1', '1.5', 'abc', '99999', ' 5'])
    assert.match(gainDays(bad).note ?? '', /TOOLSCRIPT_GAIN_DAYS is not a whole number from 1 to 730: using 90\./, bad)
  assert.equal(gainDays('abc').days, 90)
})

test('the report names its window and the JSON says the days are local', () => {
  const window = gainWindow('2026-12-15', 90)
  const r = gainReport({ measured: 768, skipped: 8909, downstreamBytes: 47_396_362, returnedBytes: 1_458_000 })
  assert.deepEqual(gainLines(r, window), [
    'Estimated tokens saved: 11.5M (96.9% less result text)',
    'Measured 768 text-only runs in the last 90 days (since 2026-09-17, local time). Skipped 8,909 log entries.',
    'Tool results: 47.4 MB. Returned to the model: 1.5 MB.',
  ])
  const json = gainJson(r, window)
  assert.deepEqual(
    {
      days: json.days,
      since: json.since,
      until: json.until,
      view: json.view,
      dayZone: json.dayZone,
      version: json.version,
    },
    { days: 90, since: '2026-09-17', until: '2026-12-15', view: 'total', dayZone: 'local', version: 1 },
  )
  const none = gainLines(gainReport({ measured: 0, skipped: 2, downstreamBytes: 0, returnedBytes: 0 }), window)
  assert.equal(none[0], 'Measured 0 text-only runs. Skipped 2 log entries.')
})
