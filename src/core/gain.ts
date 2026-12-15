// Pure parts of `toolscript-mcp gain`: the units, the estimate and the report lines, and (issue #359) the days: the
// rows that the run log folds into `learned/gain.json`, their parse as untrusted text, the calendar steps and the
// window. No Node modules, no clock and no zone: the caller gives `dayOf`.

import { utf8Length } from './broker.ts'
import { serverKey } from './config.ts'
import { splitToolName } from './protocol.ts'
import { isFuture, type LogEntry, type ReadRun } from './runlog.ts'

/** The estimate counts this many UTF-8 bytes as one token, rounded up on each side. */
export const BYTES_PER_TOKEN = 4

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const
const TOKEN_UNITS = ['', 'K', 'M', 'B'] as const

/** One decimal of `value / 1000 ** step`, moving up a step when the rounding reaches 1000. */
const scaled = (value: number, units: readonly string[]): { text: string; unit: string } => {
  let step = 0
  let n = value
  while (step < units.length - 1 && Math.round(n * 10) / 10 >= 1000) {
    n /= 1000
    step++
  }
  return { text: (Math.round(n * 10) / 10).toFixed(1), unit: units[step]! }
}

const signed = (n: number, text: string): string => (n < 0 ? `-${text}` : text)

/** Whole numbers with a fixed "," between groups of three digits, whatever the locale. */
export const formatCount = (n: number): string => {
  const digits = String(Math.abs(Math.trunc(n)))
  return signed(n, digits.replace(/\B(?=(\d{3})+$)/g, ','))
}

/** Decimal sizes (1 KB is 1000 bytes): "512 B", "47.4 MB". Below 1000 the count is exact. */
export const formatBytes = (n: number): string => {
  const abs = Math.abs(n)
  if (abs < 1000) return `${formatCount(n)} B`
  const { text, unit } = scaled(abs / 1000, BYTE_UNITS.slice(1))
  return signed(n, `${text} ${unit}`)
}

/** Token counts with K, M or B and one decimal: "820", "11.5M". Below 1000 the count is exact. */
export const formatTokens = (n: number): string => {
  const abs = Math.abs(n)
  if (abs < 1000) return formatCount(n)
  const { text, unit } = scaled(abs / 1000, TOKEN_UNITS.slice(1))
  return signed(n, `${text}${unit}`)
}

export type GainTotals = { measured: number; skipped: number; downstreamBytes: number; returnedBytes: number }

/** The exact numbers of a report: the JSON of `gain --json`. */
export type GainReport = GainTotals & {
  version: 1
  bytesPerToken: number
  tokensSaved: number
  reductionPercent: number | null
}

/** The saving as a percent with one decimal: the magnitude is rounded, the sign is kept, and it is never -0. */
const percentOf = (downstream: number, returned: number): number => {
  const magnitude = Math.round((1000 * Math.abs(downstream - returned)) / downstream) / 10
  return returned > downstream && magnitude > 0 ? -magnitude : magnitude
}

export const gainReport = (totals: GainTotals): GainReport => {
  const { downstreamBytes, returnedBytes } = totals
  return {
    version: 1,
    ...totals,
    bytesPerToken: BYTES_PER_TOKEN,
    tokensSaved: Math.ceil(downstreamBytes / BYTES_PER_TOKEN) - Math.ceil(returnedBytes / BYTES_PER_TOKEN),
    reductionPercent: downstreamBytes === 0 ? null : percentOf(downstreamBytes, returnedBytes),
  }
}

const runsText = (n: number): string => `${formatCount(n)} text-only run${n === 1 ? '' : 's'}`

/** The days that a report covers: `days` calendar days from `since` to `until` (the local today), as `YYYY-MM-DD`. */
export type GainWindow = { readonly days: number; readonly since: string; readonly until: string }

/** The text for a person: the saving first, then the coverage and the sizes. */
export const gainLines = (r: GainReport, window?: GainWindow): string[] => {
  const skipped = `Skipped ${formatCount(r.skipped)} log ${r.skipped === 1 ? 'entry' : 'entries'}.`
  if (r.measured === 0) {
    return [
      `Measured ${runsText(r.measured)}. ${skipped}`,
      'Run a program that calls a text tool with the run log on to get an estimate.',
    ]
  }
  const span =
    window === undefined ? '' : ` in the last ${formatCount(window.days)} days (since ${window.since}, local time)`
  const p = r.reductionPercent
  const more = r.returnedBytes > r.downstreamBytes
  const detail = p === null ? '' : ` (${Math.abs(p).toFixed(1)}% ${more ? 'more' : 'less'} result text)`
  return [
    `Estimated tokens saved: ${formatTokens(r.tokensSaved)}${detail}`,
    `Measured ${runsText(r.measured)}${span}. ${skipped}`,
    `Tool results: ${formatBytes(r.downstreamBytes)}. Returned to the model: ${formatBytes(r.returnedBytes)}.`,
  ]
}

/** The JSON of `gain --json`: the report, the window and the view. */
export const gainJson = (r: GainReport, window: GainWindow, unreadable = 0) => ({
  ...r,
  unreadable,
  days: window.days,
  since: window.since,
  until: window.until,
  view: 'total' as const,
  dayZone: 'local' as const,
})

// ---- The days (issue #359) ----

/** The saved history keeps this many days when `TOOLSCRIPT_GAIN_DAYS` is not set, at most MAX_GAIN_DAYS. */
export const DEFAULT_GAIN_DAYS = 90
export const MAX_GAIN_DAYS = 730
/** `gain.json` is read and written at no more than this many bytes. */
export const MAX_GAIN_BYTES = 2 * 1024 * 1024
/** A run log file over this size is not read for a fold. */
export const MAX_FOLD_BYTES = 16 * 1024 * 1024
const SETS_PER_DAY = 16
const SERVERS_PER_RUN = 8
const KEY_MAX = 64
const MAX_INT = Number.MAX_SAFE_INTEGER

/** True for a server key that `gain.json` may hold and `--server` may name: the key rule of the config, at most 64 characters. */
export const isGainServerKey = (key: string): boolean => key.length <= KEY_MAX && serverKey(key) !== undefined

/** The days of `TOOLSCRIPT_GAIN_DAYS`, and a line that says so when the value is not a whole number from 1 to 730. */
export const gainDays = (value: string | undefined): { days: number; note?: string } => {
  if (value === undefined || value === '') return { days: DEFAULT_GAIN_DAYS }
  const n = /^\d{1,4}$/.test(value) ? Number(value) : 0
  if (n >= 1 && n <= MAX_GAIN_DAYS) return { days: n }
  return {
    days: DEFAULT_GAIN_DAYS,
    note: `TOOLSCRIPT_GAIN_DAYS is not a whole number from 1 to ${MAX_GAIN_DAYS}: using ${DEFAULT_GAIN_DAYS}.`,
  }
}

/** One day and one set of servers. `servers` is the sorted server keys of the runs, or null ("other"). Counts only. */
export type GainRow = {
  readonly day: string
  readonly servers: readonly string[] | null
  readonly runs: number
  readonly skipped: number
  readonly downstreamBytes: number
  readonly returnedBytes: number
}

/**
 * The content of `gain.json`. `folded` is the id of the last run of the run log file that was folded last. With
 * `foldedFirst` (its first run) and `foldedBytes` (the bytes that were read) it is a checkpoint: a later fold of the same
 * file takes only the bytes after it. A file from before the checkpoint has both as null.
 */
export type GainStore = {
  readonly version: 1
  readonly folded: string | null
  readonly foldedFirst: string | null
  readonly foldedBytes: number | null
  readonly resetAt: string | null
  readonly rows: readonly GainRow[]
}

export const emptyStore = (): GainStore => ({
  version: 1,
  folded: null,
  foldedFirst: null,
  foldedBytes: null,
  resetAt: null,
  rows: [],
})

const pad = (n: number, width: number): string => String(n).padStart(width, '0')

/** The date text of a year, a month (1 to 12) and a day of the month. The one place that makes the text. */
export const dayOfParts = (year: number, month: number, date: number): string =>
  `${pad(year, 4)}-${pad(month, 2)}-${pad(date, 2)}`

/** True for `YYYY-MM-DD` that is a real calendar date from the year 2000. */
export const isDay = (v: unknown): v is string => {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null
  if (m === null) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return y >= 2000 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** The date `n` calendar days after `day`. A calendar step, never a step of 24 hours: it reads no zone. */
export const shiftDay = (day: string, n: number): string => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return dayOfParts(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** The window of `days` days that ends at `today`. */
export const gainWindow = (today: string, days: number): GainWindow => ({
  days,
  since: shiftDay(today, 1 - days),
  until: today,
})

const setKey = (servers: readonly string[] | null): string => (servers === null ? '' : servers.join(','))

const sum = (a: number, b: number): number => Math.min(MAX_INT, a + b)

type Days = Map<string, Map<string, GainRow>>

/** Adds a row to the days. A day holds at most SETS_PER_DAY sets with "other": a later set goes to "other". */
const addRow = (days: Days, row: GainRow): void => {
  const sets = days.get(row.day) ?? new Map<string, GainRow>()
  days.set(row.day, sets)
  let target = row
  let key = setKey(row.servers)
  if (row.servers !== null && !sets.has(key) && sets.size - (sets.has('') ? 1 : 0) >= SETS_PER_DAY - 1) {
    target = { ...row, servers: null }
    key = ''
  }
  const have = sets.get(key)
  sets.set(
    key,
    have === undefined
      ? target
      : {
          day: have.day,
          servers: have.servers,
          runs: sum(have.runs, target.runs),
          skipped: sum(have.skipped, target.skipped),
          downstreamBytes: sum(have.downstreamBytes, target.downstreamBytes),
          returnedBytes: sum(have.returnedBytes, target.returnedBytes),
        },
  )
}

const flatten = (days: Days): GainRow[] =>
  [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([, sets]) => [...sets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row))

/** The rows of several lists added up: one row for each day and set of servers, oldest day first. */
export const mergeRows = (...lists: readonly (readonly GainRow[])[]): GainRow[] => {
  const days: Days = new Map()
  for (const list of lists) for (const row of list) addRow(days, row)
  return flatten(days)
}

/** The rows from `since` on. Older rows leave the store. */
export const pruneRows = (rows: readonly GainRow[], today: string, days: number): GainRow[] => {
  const keep = shiftDay(today, -days)
  return rows.filter(r => r.day >= keep)
}

/** The rows that a reader counts: from `since` to the day after its today, so a zone ahead loses nothing. */
export const windowRows = (rows: readonly GainRow[], window: GainWindow): GainRow[] => {
  const last = shiftDay(window.until, 1)
  return rows.filter(r => r.day >= window.since && r.day <= last)
}

export const totalsOf = (rows: readonly GainRow[]): GainTotals =>
  rows.reduce<GainTotals>(
    (t, r) => ({
      measured: sum(t.measured, r.runs),
      skipped: sum(t.skipped, r.skipped),
      downstreamBytes: sum(t.downstreamBytes, r.downstreamBytes),
      returnedBytes: sum(t.returnedBytes, r.returnedBytes),
    }),
    { measured: 0, skipped: 0, downstreamBytes: 0, returnedBytes: 0 },
  )

/** The sorted server keys that a run called, or null: a key outside the rule, none, or more than SERVERS_PER_RUN. */
const serversOf = (calls: ReadRun['calls']): string[] | null => {
  const set = new Set<string>()
  for (const call of calls) {
    const server = call.tool === undefined ? undefined : splitToolName(call.tool)?.server
    if (server === undefined || server.length > KEY_MAX || serverKey(server) === undefined) return null
    set.add(server)
  }
  return set.size === 0 || set.size > SERVERS_PER_RUN ? null : [...set].sort()
}

export type RowsOptions = {
  /** The day of a time, in the zone of the caller. */
  readonly dayOf: (time: Date) => string
  readonly now: Date
  /** Lines with a time at or before this one (ms) never count: the time of a reset. */
  readonly after?: number | undefined
}

/**
 * The one rule of what a run counts as, for the fold and for the reader. A run with `gain` is measured, a readable
 * run without it is skipped. A line that is not a run, or has no time, is `unreadable`. A run dated after the clock,
 * and a run at or before the reset, count nowhere.
 */
export const gainRows = (
  entries: readonly LogEntry[],
  options: RowsOptions,
): { rows: GainRow[]; unreadable: number } => {
  const days: Days = new Map()
  let unreadable = 0
  for (const entry of entries) {
    const at = entry === 'unreadable' ? Number.NaN : Date.parse(entry.time)
    if (entry === 'unreadable' || Number.isNaN(at)) {
      unreadable++
      continue
    }
    if (isFuture(entry, options.now)) continue
    if (options.after !== undefined && at <= options.after) continue
    addRow(days, {
      day: options.dayOf(new Date(at)),
      servers: serversOf(entry.calls),
      runs: entry.gain === undefined ? 0 : 1,
      skipped: entry.gain === undefined ? 1 : 0,
      downstreamBytes: entry.gain?.downstreamBytes ?? 0,
      returnedBytes: entry.gain?.returnedBytes ?? 0,
    })
  }
  return { rows: flatten(days), unreadable }
}

const RUN_ID = /^[A-Za-z0-9-]{1,64}$/

/** True for an id that `gain.json` may hold as `folded`: what `parseGain` accepts. */
export const isRunId = (v: unknown): v is string => typeof v === 'string' && RUN_ID.test(v)

/**
 * The id of the last readable run with an id that `gain.json` can hold. The fold and the reader both name a log file
 * by it, so an odd id (a hand-made line) never makes the history read as broken.
 */
export const lastRunId = (entries: readonly LogEntry[]): string | undefined => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry !== 'unreadable' && isRunId(entry.id)) return entry.id
  }
  return undefined
}

/** The id of the first readable run with an id that `gain.json` can hold. */
export const firstRunId = (entries: readonly LogEntry[]): string | undefined => {
  for (const entry of entries) if (entry !== 'unreadable' && isRunId(entry.id)) return entry.id
  return undefined
}

/** The milliseconds of the reset time of a store, or undefined. */
export const resetMs = (store: GainStore): number | undefined =>
  store.resetAt === null ? undefined : Date.parse(store.resetAt)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

const readRow = (v: unknown): GainRow | undefined => {
  if (!isObject(v)) return undefined
  const { day, servers, runs, skipped, downstreamBytes, returnedBytes } = v
  if (!isDay(day) || !count(runs) || !count(skipped) || !count(downstreamBytes) || !count(returnedBytes))
    return undefined
  if (servers !== null) {
    if (!Array.isArray(servers) || servers.length < 1 || servers.length > SERVERS_PER_RUN) return undefined
    for (let i = 0; i < servers.length; i++) {
      const s: unknown = servers[i]
      if (typeof s !== 'string' || s.length > KEY_MAX || serverKey(s) === undefined) return undefined
      if (i > 0 && !((servers[i - 1] as string) < s)) return undefined
    }
  }
  return { day, servers: servers as string[] | null, runs, skipped, downstreamBytes, returnedBytes }
}

/** What the text of `gain.json` is: a store, a file of a newer version, or text that is no store. */
export type ParsedGain =
  | { readonly kind: 'ok'; readonly store: GainStore }
  | { readonly kind: 'newer' }
  | { readonly kind: 'broken' }

/** Reads `gain.json` as untrusted text. A bad row is dropped, a second row of one day and set is dropped. */
export const parseGain = (text: string): ParsedGain => {
  if (utf8Length(text) > MAX_GAIN_BYTES) return { kind: 'broken' }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { kind: 'broken' }
  }
  if (!isObject(v)) return { kind: 'broken' }
  if (typeof v.version === 'number' && Number.isInteger(v.version) && v.version > 1) return { kind: 'newer' }
  if (v.version !== 1 || !Array.isArray(v.rows)) return { kind: 'broken' }
  const { folded, resetAt } = v
  if (folded !== null && !isRunId(folded)) return { kind: 'broken' }
  // The checkpoint is optional: a file from before it has neither field.
  const foldedFirst = v.foldedFirst ?? null
  const foldedBytes = v.foldedBytes ?? null
  if (foldedFirst !== null && !isRunId(foldedFirst)) return { kind: 'broken' }
  if (foldedBytes !== null && !count(foldedBytes)) return { kind: 'broken' }
  if ((foldedFirst === null) !== (foldedBytes === null)) return { kind: 'broken' }
  if (resetAt !== null && (typeof resetAt !== 'string' || Number.isNaN(Date.parse(resetAt)))) return { kind: 'broken' }
  const seen = new Set<string>()
  const perDay = new Map<string, number>()
  const rows: GainRow[] = []
  for (const raw of v.rows) {
    const row = readRow(raw)
    if (row === undefined) continue
    const key = `${row.day}|${setKey(row.servers)}`
    if (seen.has(key) || (perDay.get(row.day) ?? 0) >= SETS_PER_DAY) continue
    seen.add(key)
    perDay.set(row.day, (perDay.get(row.day) ?? 0) + 1)
    rows.push(row)
  }
  return {
    kind: 'ok',
    store: {
      version: 1,
      folded,
      foldedFirst,
      foldedBytes,
      resetAt: resetAt === null ? null : new Date(Date.parse(resetAt as string)).toISOString(),
      rows: mergeRows(rows),
    },
  }
}

/** The text of a store, with the oldest days dropped until it is at most MAX_GAIN_BYTES. */
export const storeText = (store: GainStore): string => {
  let rows = mergeRows(store.rows)
  for (;;) {
    const text = JSON.stringify({
      version: 1,
      folded: store.folded,
      foldedFirst: store.foldedFirst,
      foldedBytes: store.foldedBytes,
      resetAt: store.resetAt,
      rows,
    })
    if (utf8Length(text) <= MAX_GAIN_BYTES || rows.length === 0) return text
    const oldest = rows[0]!.day
    rows = rows.filter(r => r.day !== oldest)
  }
}

/** The line that tells a person that the reset keeps the run log. */
export const RESET_TEXT = 'Reset: the gain count starts now. The run log was not changed.'
