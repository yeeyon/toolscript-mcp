// The views of `gain` (issue #359, slice 2): the buckets, the graph and the flags. The calendar tests need no zone; the
// command tests use a temp HOME, never the real one, and times at noon UTC so that no zone moves them to another date.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { gainReport, shiftDay, totalsOf, type GainRow } from '../src/core/gain.ts'
import {
  GRAPH_BAR,
  serverLines,
  bucketKey,
  bucketsOf,
  graphViewLines,
  rowsOfServer,
  tableViewLines,
  viewJson,
  weekStart,
} from '../src/core/gainviews.ts'
import { gainWindow } from '../src/core/gain.ts'
import { runLogFile } from '../src/core/paths.ts'
import { GAIN_USAGE, runGain } from '../src/host/gain.ts'

const row = (day: string, servers: string[] | null, runs: number, down: number, ret: number, skipped = 0): GainRow => ({
  day,
  servers,
  runs,
  skipped,
  downstreamBytes: down,
  returnedBytes: ret,
})

const ROWS: GainRow[] = [
  row('2026-12-14', ['github'], 2, 8000, 400),
  row('2026-12-15', ['github', 'jira'], 1, 4000, 400, 1),
  row('2026-12-21', null, 1, 1000, 1000),
]
const WINDOW = gainWindow('2026-12-22', 90)

test('weeks start on Monday, across a year end, and months are YYYY-MM', () => {
  assert.equal(weekStart('2026-12-14'), '2026-12-14')
  assert.equal(weekStart('2026-12-20'), '2026-12-14')
  assert.equal(weekStart('2027-01-01'), '2026-12-28')
  assert.equal(weekStart('2028-02-29'), '2028-02-28')
  assert.equal(bucketKey('2027-01-01', 'monthly'), '2027-01')
  assert.equal(bucketKey('2027-01-01', 'weekly'), '2026-12-28')
  assert.equal(bucketKey('2027-01-01', 'daily'), '2027-01-01')
})

test('buckets keep only days with a measured run, oldest first, with the numbers of their own bytes', () => {
  const rows = [
    row('2026-12-30', null, 1, 4000, 0),
    row('2027-01-02', null, 1, 4000, 4000),
    row('2027-01-03', null, 0, 0, 0, 3),
  ]
  const weekly = bucketsOf(rows, 'weekly')
  assert.deepEqual(
    weekly.map(b => [b.key, b.measured, b.skipped, b.tokensSaved]),
    [['2026-12-28', 2, 3, 1000]],
  )
  assert.deepEqual(
    bucketsOf(rows, 'monthly').map(b => [b.key, b.measured, b.skipped]),
    [
      ['2026-12', 1, 0],
      ['2027-01', 1, 3],
    ],
  )
  assert.deepEqual(
    bucketsOf(rows, 'daily').map(b => b.key),
    ['2026-12-30', '2027-01-02'],
  )
})

test('a server view takes the rows that hold the key, and a two-server run counts for both', () => {
  assert.equal(rowsOfServer(ROWS, 'github').length, 2)
  assert.equal(rowsOfServer(ROWS, 'jira').length, 1)
  assert.equal(rowsOfServer(ROWS, 'other').length, 0)
  assert.equal(rowsOfServer(ROWS, '').length, 0)
})

test('the daily table is exact text', () => {
  const total = gainReport(totalsOf(ROWS))
  const text = tableViewLines('daily', bucketsOf(ROWS, 'daily'), total, WINDOW).join('\n')
  assert.equal(
    text,
    [
      'Tokens saved by day in the last 90 days (since 2026-09-24).',
      'day (local time)  runs  tool results  returned  tokens saved  saved',
      '2026-12-14           2        8.0 KB     400 B          1.9K  95.0%',
      '2026-12-15           1        4.0 KB     400 B           900  90.0%',
      '2026-12-21           1        1.0 KB    1.0 KB             0   0.0%',
      'total                4       13.0 KB    1.8 KB          2.8K  86.2%',
    ].join('\n'),
  )
})

test('a server table says which runs it counts, and no run gives the no-run text with the key', () => {
  const only = rowsOfServer(ROWS, 'jira')
  const text = tableViewLines('weekly', bucketsOf(only, 'weekly'), gainReport(totalsOf(only)), WINDOW, 'jira')
  assert.match(
    text.join('\n'),
    /^Tokens saved by week .*\nServer: jira\nOnly the runs that called it\. A run that called two servers counts for both\.\nweek of \(local time\)/,
  )
  const none = tableViewLines('daily', [], gainReport(totalsOf([])), WINDOW, 'nope')
  assert.deepEqual(none, [
    'Server: nope',
    'Only the runs that called it. A run that called two servers counts for both.',
    'No run in the window called it.',
  ])
  assert.doesNotMatch(none.join('\n'), /Run a program/)
  const long = 'k'.repeat(64)
  const rows = rowsOfServer([row('2026-12-14', [long], 1, 4000, 0)], long)
  const total = gainReport(totalsOf(rows))
  for (const lines of [
    tableViewLines('daily', bucketsOf(rows, 'daily'), total, WINDOW, long),
    graphViewLines(rows, total, WINDOW, long),
    serverLines(long),
    tableViewLines('daily', [], gainReport(totalsOf([])), WINDOW, long),
  ])
    for (const l of lines) assert.ok(l.length <= 80, l)
})

test('the graph shows each date of the last 30 days once, across a 23 h day, a month end and a leap day', () => {
  for (const until of ['2026-03-12', '2026-11-04', '2028-03-02', '2027-01-05']) {
    const rows = [row(shiftDay(until, -3), null, 1, 4000, 0)]
    const lines = graphViewLines(rows, gainReport(totalsOf(rows)), gainWindow(until, 90))
    const dates = lines.slice(1).map(l => l.slice(0, 10))
    assert.equal(dates.length, 30)
    assert.deepEqual(
      dates,
      Array.from({ length: 30 }, (_, i) => shiftDay(until, i - 29)),
    )
    assert.equal(new Set(dates).size, 30)
  }
  const leap = graphViewLines(
    [row('2028-03-01', null, 1, 4000, 0)],
    gainReport({ measured: 1, skipped: 0, downstreamBytes: 4000, returnedBytes: 0 }),
    gainWindow('2028-03-02', 90),
  )
  assert.ok(leap.some(l => l.startsWith('2028-02-29 ')))
})

test('the graph scales to the best day, keeps one # for a small value and none for zero or a loss, ASCII under 80 characters', () => {
  const rows = [
    row('2026-12-10', ['a'], 1, 40_000_000, 0),
    row('2026-12-11', ['a'], 1, 400, 0),
    row('2026-12-12', ['a'], 1, 1000, 5000),
    row('2026-12-13', ['a'], 1, 4000, 4000),
    row('2026-12-14', ['a'], 1, 20_000_000, 0),
  ]
  const lines = graphViewLines(rows, gainReport(totalsOf(rows)), gainWindow('2026-12-14', 90))
  assert.equal(lines[0], 'Tokens saved per day, last 30 days (local time). Longest bar (40 #): 10.0M.')
  const by = Object.fromEntries(lines.slice(1).map(l => [l.slice(0, 10), l]))
  assert.equal(by['2026-12-10']!.slice(11, 11 + GRAPH_BAR), '#'.repeat(40))
  assert.equal(by['2026-12-14']!.slice(11, 11 + GRAPH_BAR), '#'.repeat(20).padEnd(40))
  assert.equal(by['2026-12-11']!.slice(11, 11 + GRAPH_BAR), '#'.padEnd(40))
  assert.equal(by['2026-12-12']!.slice(11, 11 + GRAPH_BAR), ''.padEnd(40))
  assert.ok(by['2026-12-12']!.endsWith(' -1.0K'), by['2026-12-12'])
  assert.equal(by['2026-12-13']!.trimEnd(), '2026-12-13 ' + ''.padEnd(40) + ' 0')
  for (const l of lines) {
    assert.ok(l.length <= 80, l)
    assert.match(l, /^[\x20-\x7e]+$/)
  }
})

test('a row of the day after today (a zone ahead) shows on the graph, which keeps 30 lines', () => {
  const rows = [row('2026-12-14', null, 1, 4000, 0), row('2026-12-15', null, 1, 8000, 0)]
  const lines = graphViewLines(rows, gainReport(totalsOf(rows)), gainWindow('2026-12-14', 90))
  assert.equal(lines.length, 31)
  assert.equal(lines[1]!.slice(0, 10), '2026-11-16')
  assert.equal(lines.at(-1), '2026-12-15 ' + '#'.repeat(40) + ' 2.0K')
  assert.match(lines[0]!, /Longest bar \(40 #\): 2\.0K\./)
})

test('a short window with a row on tomorrow keeps its since day and gets one more line', () => {
  const rows = [row('2026-12-08', null, 1, 4000, 0), row('2026-12-15', null, 1, 4000, 0)]
  const lines = graphViewLines(rows, gainReport(totalsOf(rows)), gainWindow('2026-12-14', 7))
  assert.equal(lines.length, 9)
  assert.match(lines[0]!, /last 8 days/)
  assert.equal(lines[1]!.slice(0, 10), '2026-12-08')
  assert.equal(lines.at(-1)!.slice(0, 10), '2026-12-15')
})

test('the graph of a window shorter than 30 days has that many lines', () => {
  const rows = [row('2026-12-14', null, 1, 4000, 0)]
  const lines = graphViewLines(rows, gainReport(totalsOf(rows)), gainWindow('2026-12-14', 7))
  assert.equal(lines.length, 8)
  assert.match(lines[0]!, /last 7 days/)
})

test('the JSON of a view has view, server, buckets and the local day zone', () => {
  const rows = rowsOfServer(ROWS, 'github')
  const j = viewJson('weekly', gainReport(totalsOf(rows)), WINDOW, 0, 'github', bucketsOf(rows, 'weekly'))
  assert.equal(j.view, 'weekly')
  assert.equal(j.server, 'github')
  assert.equal(j.dayZone, 'local')
  assert.deepEqual(j.buckets, [
    {
      key: '2026-12-14',
      measured: 3,
      skipped: 1,
      downstreamBytes: 12000,
      returnedBytes: 800,
      tokensSaved: 2800,
      reductionPercent: 93.3,
    },
  ])
  assert.equal('server' in viewJson('total', gainReport(totalsOf(rows)), WINDOW, 0), false)
})

// ---- The command, on a temp HOME ----

const NOW = new Date('2026-12-22T12:00:00Z')

const withHome = async (body: (home: string) => Promise<void>): Promise<void> => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-views-'))
  try {
    const file = runLogFile(home)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const lines: string[] = []
    // 8 weeks of runs: one a day on a spread of servers, at noon UTC.
    for (let i = 0; i < 56; i++) {
      const day = shiftDay('2026-12-22', -i)
      const tools =
        i % 3 === 0 ? ['mcp__github__a', 'mcp__jira__b'] : i % 3 === 1 ? ['mcp__github__a'] : ['mcp__jira__b']
      lines.push(
        JSON.stringify({
          time: `${day}T12:00:00.000Z`,
          id: `run-${i}`,
          ms: 1,
          ending: 'done',
          chars: 1,
          calls: tools.map(tool => ({ tool, decision: 'allow', ms: 1, ok: true })),
          gain: { downstreamBytes: 4000 + i, returnedBytes: 40 },
        }),
      )
    }
    fs.writeFileSync(file, lines.join('\n') + '\n')
    await body(home)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

const gain = async (home: string, args: string[]) => {
  const printed: string[] = []
  const code = await runGain(args, { home, env: {}, now: () => NOW, print: t => printed.push(t) })
  return { code, text: printed.join('\n') }
}

test('each view prints on a log of eight weeks', () =>
  withHome(async home => {
    const daily = await gain(home, ['--daily'])
    assert.equal(daily.code, 0)
    assert.match(daily.text, /^Tokens saved by day in the last 90 days \(since 2026-09-24\)\.\nday \(local time\) /)
    assert.equal(daily.text.split('\n').filter(l => /^2026-/.test(l)).length, 56)
    assert.match(daily.text, /\ntotal +56 /)
    const weekly = await gain(home, ['--weekly'])
    assert.match(weekly.text, /\nweek of \(local time\) +runs/)
    assert.match(weekly.text, /\n2026-10-26 /)
    assert.ok(
      weekly.text
        .split('\n')
        .filter(l => /^2026-/.test(l))
        .every(l => new Date(l.slice(0, 10) + 'T00:00:00Z').getUTCDay() === 1),
    )
    const monthly = await gain(home, ['--monthly'])
    assert.deepEqual(
      monthly.text
        .split('\n')
        .filter(l => /^2026-/.test(l))
        .map(l => l.slice(0, 7)),
      ['2026-10', '2026-11', '2026-12'],
    )
    const graph = await gain(home, ['--graph'])
    assert.equal(graph.code, 0)
    assert.equal(graph.text.split('\n').filter(l => /^2026-/.test(l)).length, 30)
    assert.ok(graph.text.split('\n').every(l => l.length <= 80))
  }))

test('--server counts the runs that called it, and a key with no run is a clear exit 0', () =>
  withHome(async home => {
    const all = JSON.parse((await gain(home, ['--json'])).text)
    const github = JSON.parse((await gain(home, ['--json', '--server', 'github'])).text)
    const jira = JSON.parse((await gain(home, ['--json', '--server', 'jira'])).text)
    assert.equal(all.measured, 56)
    assert.equal(github.server, 'github')
    // 19 runs call both servers, so the two counts add up to more than the total.
    assert.equal(github.measured + jira.measured, 56 + 19)
    const view = await gain(home, ['--weekly', '--server', 'github'])
    assert.match(
      view.text,
      /Server: github\nOnly the runs that called it\. A run that called two servers counts for both\./,
    )
    const none = await gain(home, ['--daily', '--server', 'nope'])
    assert.equal(none.code, 0)
    assert.match(none.text, /Server: nope\n.*\nNo run in the window called it\./)
    assert.doesNotMatch(none.text, /Run a program/)
  }))

test('--json has view, dayZone and, for a table view, buckets', () =>
  withHome(async home => {
    const total = JSON.parse((await gain(home, ['--json'])).text)
    assert.equal(total.view, 'total')
    assert.equal(total.dayZone, 'local')
    assert.equal('buckets' in total, false)
    for (const [flag, view, count] of [
      ['--daily', 'daily', 56],
      ['--weekly', 'weekly', 9],
      ['--monthly', 'monthly', 3],
    ] as const) {
      const j = JSON.parse((await gain(home, [flag, '--json'])).text)
      assert.equal(j.view, view)
      assert.equal(j.buckets.length, count)
      assert.deepEqual(Object.keys(j.buckets[0]), [
        'key',
        'measured',
        'skipped',
        'downstreamBytes',
        'returnedBytes',
        'tokensSaved',
        'reductionPercent',
      ])
      assert.equal(
        j.buckets.reduce((s: number, b: { measured: number }) => s + b.measured, 0),
        56,
      )
    }
  }))

test('flags that do not go together exit 2 with the usage line and change nothing', () =>
  withHome(async home => {
    for (const args of [
      ['--daily', '--weekly'],
      ['--weekly', '--graph'],
      ['--monthly', '--daily'],
      ['--graph', '--json'],
      ['--reset', '--daily'],
      ['--reset', '--yes', '--server', 'github'],
      ['--server', 'a/b'],
      ['--server', 'x'.repeat(65)],
      ['--server'],
    ]) {
      const r = await gain(home, args)
      assert.equal(r.code, 2, args.join(' '))
      assert.ok(r.text.includes(GAIN_USAGE), args.join(' '))
    }
    assert.equal(fs.existsSync(path.join(home, '.toolscript-mcp', 'learned', 'gain.json')), false)
  }))
