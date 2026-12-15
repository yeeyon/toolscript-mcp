// The views of `toolscript-mcp gain` (issue #359, slice 2): the buckets of days, weeks and months, the graph and the JSON
// of a view. Pure, like `gain.ts`: it works on rows and dates and reads no clock and no zone. Every step is a calendar
// step on the `YYYY-MM-DD` text, never a step of 24 hours.

import {
  formatBytes,
  formatCount,
  formatTokens,
  gainJson,
  gainLines,
  gainReport,
  shiftDay,
  totalsOf,
  type GainReport,
  type GainRow,
  type GainWindow,
} from './gain.ts'
import { tableLines } from './runlog.ts'

export type TableView = 'daily' | 'weekly' | 'monthly'
export type GainView = 'total' | TableView | 'graph'

/** The graph shows this many days at most, one line each, and its longest bar has this many characters. */
export const GRAPH_DAYS = 30
export const GRAPH_BAR = 40

/** The Monday of the week that holds `day`: a calendar step, whatever the zone. */
export const weekStart = (day: string): string => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return shiftDay(day, -((weekday + 6) % 7))
}

/** The key of the bucket of a day: the day, the Monday of its week, or `YYYY-MM`. */
export const bucketKey = (day: string, view: TableView): string =>
  view === 'daily' ? day : view === 'weekly' ? weekStart(day) : day.slice(0, 7)

/** The rows of the runs that called `server`. A run that called two servers has one row that both keys match. */
export const rowsOfServer = (rows: readonly GainRow[], server: string): GainRow[] =>
  rows.filter(r => r.servers !== null && r.servers.includes(server))

/** One bucket: its key and the exact numbers of its own bytes. */
export type GainBucket = Omit<GainReport, 'version' | 'bytesPerToken'> & { key: string }

/** The buckets that hold a measured run, oldest first. The bytes of a bucket give its tokens and its percent. */
export const bucketsOf = (rows: readonly GainRow[], view: TableView): GainBucket[] => {
  const groups = new Map<string, GainRow[]>()
  for (const row of rows) {
    const key = bucketKey(row.day, view)
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([key, group]) => {
      const { version: _v, bytesPerToken: _b, ...numbers } = gainReport(totalsOf(group))
      return numbers.measured === 0 ? [] : [{ key, ...numbers }]
    })
}

const HEADER: Record<TableView, string> = {
  daily: 'day (local time)',
  weekly: 'week of (local time)',
  monthly: 'month (local time)',
}
const NOUN: Record<TableView, string> = { daily: 'day', weekly: 'week', monthly: 'month' }

const percentText = (p: number | null): string => (p === null ? '-' : `${p.toFixed(1)}%`)

const cells = (key: string, r: Omit<GainReport, 'version' | 'bytesPerToken'>): string[] => [
  key,
  formatCount(r.measured),
  formatBytes(r.downstreamBytes),
  formatBytes(r.returnedBytes),
  formatTokens(r.tokensSaved),
  percentText(r.reductionPercent),
]

/** The lines that say which runs a `--server` view counts. Each is at most 80 columns, whatever the key. */
export const serverLines = (server: string): string[] => [
  `Server: ${server}`,
  'Only the runs that called it. A run that called two servers counts for both.',
]

const spanText = (window: GainWindow): string => `in the last ${formatCount(window.days)} days (since ${window.since})`

/** With no measured run in the rows: the text of #358. With a server it ends at the line that says no run called it. */
const noRun = (total: GainReport, window: GainWindow, server?: string): string[] =>
  server === undefined ? gainLines(total, window) : [...serverLines(server), 'No run in the window called it.']

/** The lines of plain `gain`: those of #358 for the window, with the server that was asked for. */
export const totalViewLines = (total: GainReport, window: GainWindow, server?: string): string[] =>
  total.measured === 0
    ? noRun(total, window, server)
    : [...(server === undefined ? [] : serverLines(server)), ...gainLines(total, window)]

/** One table, oldest bucket first, and a total line. The total comes from the total bytes, so the buckets may differ from it by a few tokens. */
export const tableViewLines = (
  view: TableView,
  buckets: readonly GainBucket[],
  total: GainReport,
  window: GainWindow,
  server?: string,
): string[] => {
  if (total.measured === 0) return noRun(total, window, server)
  const table = [[HEADER[view], 'runs', 'tool results', 'returned', 'tokens saved', 'saved']]
  for (const b of buckets) table.push(cells(b.key, b))
  table.push(cells('total', total))
  return [
    `Tokens saved by ${NOUN[view]} ${spanText(window)}.`,
    ...(server === undefined ? [] : serverLines(server)),
    ...tableLines(table, false),
  ]
}

/** One line for each of the last GRAPH_DAYS days of the window, days with no run included. ASCII, under 80 characters. */
export const graphViewLines = (
  rows: readonly GainRow[],
  total: GainReport,
  window: GainWindow,
  server?: string,
): string[] => {
  if (total.measured === 0) return noRun(total, window, server)
  // A run of a zone ahead can hold the day after today: the graph then ends on it. At 30 days it drops its oldest day, a short window gets one more line.
  const end = rows.some(r => r.day === shiftDay(window.until, 1)) ? shiftDay(window.until, 1) : window.until
  const n = Math.min(GRAPH_DAYS, window.days + (end === window.until ? 0 : 1))
  const days = Array.from({ length: n }, (_, i) => shiftDay(end, i + 1 - n))
  const saved = days.map(day => gainReport(totalsOf(rows.filter(r => r.day === day))).tokensSaved)
  const best = Math.max(0, ...saved)
  const lines = days.map((day, i) => {
    const v = saved[i]!
    const bar = v > 0 ? '#'.repeat(Math.max(1, Math.round((v / best) * GRAPH_BAR))) : ''
    return `${day} ${bar.padEnd(GRAPH_BAR)} ${formatTokens(v)}`
  })
  return [
    `Tokens saved per day, last ${n} days (local time). Longest bar (${GRAPH_BAR} #): ${formatTokens(best)}.`,
    ...(server === undefined ? [] : serverLines(server)),
    ...lines,
  ]
}

/** The JSON of `gain --json`: the fields of the total, `view`, the server when given and the buckets of a table view. */
export const viewJson = (
  view: GainView,
  report: GainReport,
  window: GainWindow,
  unreadable: number,
  server?: string,
  buckets?: readonly GainBucket[],
) => ({
  ...gainJson(report, window, unreadable),
  view,
  ...(server === undefined ? {} : { server }),
  ...(buckets === undefined ? {} : { buckets }),
})
