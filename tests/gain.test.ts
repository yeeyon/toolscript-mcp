import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { formatBytes, formatCount, formatTokens, gainLines, gainReport, gainWindow } from '../src/core/gain.ts'
import { runGain } from '../src/host/gain.ts'
import { localDay } from '../src/host/gainstore.ts'

test('formatBytes uses decimal units and moves up when the rounding reaches 1000', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(999), '999 B')
  assert.equal(formatBytes(1000), '1.0 KB')
  assert.equal(formatBytes(1500), '1.5 KB')
  assert.equal(formatBytes(999_949), '999.9 KB')
  assert.equal(formatBytes(999_950), '1.0 MB')
  assert.equal(formatBytes(47_396_362), '47.4 MB')
  assert.equal(formatBytes(2_500_000_000), '2.5 GB')
  assert.equal(formatBytes(999_950_000_000), '1.0 TB')
})

test('formatTokens uses K, M and B with one decimal and keeps small counts exact', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(820), '820')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1000), '1.0K')
  assert.equal(formatTokens(999_950), '1.0M')
  assert.equal(formatTokens(1_500_000), '1.5M')
  assert.equal(formatTokens(11_485_917), '11.5M')
  assert.equal(formatTokens(3_200_000_000), '3.2B')
  assert.equal(formatTokens(-1500), '-1.5K')
})

test('formatCount groups digits with a comma', () => {
  assert.equal(formatCount(0), '0')
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(8909), '8,909')
  assert.equal(formatCount(1_234_567), '1,234,567')
})

test('the report of the sample in issue 358', () => {
  const r = gainReport({ measured: 768, skipped: 8909, downstreamBytes: 47_396_362, returnedBytes: 1_458_000 })
  assert.equal(r.tokensSaved, 11_849_091 - 364_500)
  assert.deepEqual(gainLines(r), [
    'Estimated tokens saved: 11.5M (96.9% less result text)',
    'Measured 768 text-only runs. Skipped 8,909 log entries.',
    'Tool results: 47.4 MB. Returned to the model: 1.5 MB.',
  ])
})

test('the percent rounds the magnitude and agrees with the sign of the saving', () => {
  const line = (downstreamBytes: number, returnedBytes: number) =>
    gainLines(gainReport({ measured: 1, skipped: 0, downstreamBytes, returnedBytes }))[0]
  assert.equal(line(2000, 2001), 'Estimated tokens saved: -1 (0.1% more result text)')
  assert.equal(
    gainReport({ measured: 1, skipped: 0, downstreamBytes: 2000, returnedBytes: 2001 }).reductionPercent,
    -0.1,
  )
  assert.equal(line(2000, 3), 'Estimated tokens saved: 499 (99.9% less result text)')
  assert.equal(line(16, 21), 'Estimated tokens saved: -2 (31.3% more result text)')
  assert.equal(gainReport({ measured: 1, skipped: 0, downstreamBytes: 16, returnedBytes: 21 }).reductionPercent, -31.3)
})

test('a run that returned more than it read, and a log with no bytes', () => {
  const more = gainLines(gainReport({ measured: 1, skipped: 0, downstreamBytes: 400, returnedBytes: 800 }))
  assert.equal(more[0], 'Estimated tokens saved: -100 (100.0% more result text)')
  assert.equal(more[1], 'Measured 1 text-only run. Skipped 0 log entries.')
  const zero = gainReport({ measured: 1, skipped: 0, downstreamBytes: 0, returnedBytes: 0 })
  assert.equal(zero.reductionPercent, null)
  assert.equal(gainLines(zero)[0], 'Estimated tokens saved: 0')
})

const withLog = async (lines: string[], args: string[]) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-gain-unit-'))
  try {
    fs.mkdirSync(path.join(home, '.toolscript-mcp'))
    fs.writeFileSync(path.join(home, '.toolscript-mcp', 'runs.jsonl'), lines.join('\n'))
    const printed: string[] = []
    const code = await runGain(args, { home, print: t => printed.push(t) })
    return { code, text: printed.join('\n') }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

const run = (gain?: { downstreamBytes: number; returnedBytes: number }) =>
  JSON.stringify({
    time: new Date().toISOString(),
    id: 'r',
    ms: 1,
    ending: 'done',
    chars: 1,
    calls: [],
    ...(gain && { gain }),
  })

test('gain prints the saving first, and exact numbers with --json', async () => {
  const lines = [
    run({ downstreamBytes: 3_000_000, returnedBytes: 40_000 }),
    run({ downstreamBytes: 1_000_000, returnedBytes: 10_000 }),
    run(),
    'bad line',
  ]
  const text = await withLog(lines, [])
  assert.equal(text.code, 0)
  assert.equal(
    text.text,
    [
      'Estimated tokens saved: 987.5K (98.8% less result text)',
      `Measured 2 text-only runs in the last 90 days (since ${gainWindow(localDay(new Date()), 90).since}, local time). Skipped 1 log entry.`,
      'Tool results: 4.0 MB. Returned to the model: 50.0 KB.',
      '1 log line is not a run and not counted.',
    ].join('\n'),
  )
  const json = await withLog(lines, ['--json'])
  assert.deepEqual(JSON.parse(json.text), {
    version: 1,
    unreadable: 1,
    measured: 2,
    skipped: 1,
    downstreamBytes: 4_000_000,
    returnedBytes: 50_000,
    bytesPerToken: 4,
    tokensSaved: 987_500,
    reductionPercent: 98.8,
    days: 90,
    since: gainWindow(localDay(new Date()), 90).since,
    until: localDay(new Date()),
    view: 'total',
    dayZone: 'local',
  })
})

test('gain with no measured run, and with a bad flag', async () => {
  const none = await withLog([run()], [])
  assert.match(none.text, /^Measured 0 text-only runs\. Skipped 1 log entry\.\nRun a program/)
  const json = await withLog([], ['--json'])
  assert.equal(JSON.parse(json.text).reductionPercent, null)
  const bad = await withLog([], ['--nope'])
  assert.equal(bad.code, 2)
  assert.match(
    bad.text,
    /usage: toolscript-mcp gain \[--daily \| --weekly \| --monthly \| --graph\] \[--server <key>\] \[--json\]/,
  )
})
