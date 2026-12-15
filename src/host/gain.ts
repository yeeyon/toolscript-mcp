import readline from 'node:readline'
import { parseArgs } from 'node:util'
import {
  emptyStore,
  gainDays,
  gainReport,
  gainRows,
  formatCount,
  gainWindow,
  isGainServerKey,
  mergeRows,
  resetMs,
  RESET_TEXT,
  totalsOf,
  windowRows,
  type GainStore,
} from '../core/gain.ts'
import { oldRunLogFile, runLogFile } from '../core/paths.ts'
import {
  bucketsOf,
  graphViewLines,
  rowsOfServer,
  tableViewLines,
  totalViewLines,
  viewJson,
  type GainView,
  type TableView,
} from '../core/gainviews.ts'
import { errorText } from '../core/protocol.ts'
import { type CheckIo } from './diagnose.ts'
import { localDay, loadStore, resetStore, type Loaded } from './gainstore.ts'
import { entriesOf, readLog, unfolded } from './runlog.ts'

export const GAIN_USAGE =
  'usage: toolscript-mcp gain [--daily | --weekly | --monthly | --graph] [--server <key>] [--json] [--reset [--yes]] [--help]'

const TABLE_VIEWS = ['daily', 'weekly', 'monthly'] as const satisfies readonly TableView[]

/** What `runGain` takes beyond the home folder and the printer. A test gives each of them. */
export type GainIo = Pick<CheckIo, 'home' | 'print'> & {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => Date
  /** Asks a question on a terminal and gives the answer. Absent: there is no terminal. */
  readonly ask?: (question: string) => Promise<string>
}

/** The question function of a process with a terminal on standard input and error, else undefined. */
export const terminalAsk = (): GainIo['ask'] =>
  process.stdin.isTTY && process.stderr.isTTY
    ? question =>
        new Promise(resolve => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
          rl.question(question, answer => {
            rl.close()
            resolve(answer)
          })
        })
    : undefined

/** How a log file is read: a test gives its own, to put a rotation between two reads. */
export type ReadLog = (file: string) => Promise<string>

const same = (a: Loaded, b: Loaded): boolean =>
  a.kind === 'ok' && b.kind === 'ok'
    ? a.store.folded === b.store.folded && a.store.resetAt === b.store.resetAt
    : a.kind === b.kind

/**
 * The store and the logs, read again (at most 3 times) when a fold or a reset happened in between. No lock. The current
 * log is read first, then the old one, one after the other: a rotation that lands between the two reads moves the
 * current file to the old name, so its runs show twice (`readGainRows` drops the copy) and never none. The other way
 * round would miss the file.
 */
const snapshot = async (home: string, read: ReadLog) => {
  for (let attempt = 1; ; attempt++) {
    const before = await loadStore(home)
    const newText = await read(runLogFile(home))
    const oldText = await read(oldRunLogFile(home))
    const after = await loadStore(home)
    if (same(before, after) || attempt >= 3) return { loaded: before, oldText, newText }
  }
}

/**
 * The rows of the window: the saved history, plus the runs of the logs that it does not hold yet. The live runs are cut
 * into days here, in the zone of this process. A saved row keeps the day that its folding process gave it.
 */
export const readGainRows = async (home: string, now: Date, days: number, read: ReadLog = readLog) => {
  const { loaded, oldText, newText } = await snapshot(home, read)
  const store: GainStore = loaded.kind === 'ok' ? loaded.store : emptyStore()
  const newEntries = entriesOf(newText)
  // The part of the old file that the last fold took is in the rows already.
  const { fresh: oldEntries } = unfolded(store, Buffer.from(oldText, 'utf8'))
  // A run of the current file that a rotation moved to the old name between the two reads shows in both: ids are UUIDs.
  const seen = new Set(newEntries.flatMap(e => (e === 'unreadable' ? [] : [e.id])))
  const fresh = oldEntries.filter(e => e === 'unreadable' || !seen.has(e.id))
  const live = gainRows([...fresh, ...newEntries], {
    dayOf: localDay,
    now,
    after: resetMs(store),
  })
  const window = gainWindow(localDay(now), days)
  return {
    loaded,
    store,
    window,
    rows: windowRows(mergeRows(store.rows, live.rows), window),
    unreadable: live.unreadable,
  }
}

/** Report the text bytes of comparable runs in the saved history and the current and rotated logs. Starts no server. */
export const runGain = async (args: readonly string[], io: GainIo): Promise<number> => {
  let json = false
  let reset = false
  let yes = false
  let view: GainView = 'total'
  let server: string | undefined
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        reset: { type: 'boolean' },
        yes: { type: 'boolean' },
        daily: { type: 'boolean' },
        weekly: { type: 'boolean' },
        monthly: { type: 'boolean' },
        graph: { type: 'boolean' },
        server: { type: 'string' },
      },
    })
    if (values.help) {
      io.print(GAIN_USAGE)
      return 0
    }
    json = values.json === true
    reset = values.reset === true
    yes = values.yes === true
    const views: GainView[] = [
      ...TABLE_VIEWS.filter(v => values[v] === true),
      ...(values.graph === true ? ['graph' as const] : []),
    ]
    server = values.server
    if (
      (reset && (json || views.length > 0 || server !== undefined)) ||
      (yes && !reset) ||
      views.length > 1 ||
      (views[0] === 'graph' && json)
    ) {
      io.print(GAIN_USAGE)
      return 2
    }
    view = views[0] ?? 'total'
    if (server !== undefined && !isGainServerKey(server)) {
      io.print(`--server needs a server key: letters, digits, - and _, at most 64 characters.\n${GAIN_USAGE}`)
      return 2
    }
  } catch (err) {
    io.print(`${errorText(err)}\n${GAIN_USAGE}`)
    return 2
  }
  const now = io.now?.() ?? new Date()

  if (reset) {
    if (!yes) {
      if (io.ask === undefined) {
        io.print('gain --reset changes nothing without a terminal. Run it in a terminal, or add --yes.')
        return 2
      }
      const answer = (await io.ask('Set the gain count back to zero? The run log is kept. [y/N] ')).trim().toLowerCase()
      if (answer !== 'y' && answer !== 'yes') {
        io.print('Nothing was changed.')
        return 0
      }
    }
    // The time of the reset is read once the lock is held, after the question.
    const done = await resetStore(io.home, () => io.now?.() ?? new Date())
    io.print(done.ok ? RESET_TEXT : `gain --reset failed: ${done.text}`)
    return done.ok ? 0 : 1
  }

  try {
    const { days, note } = gainDays((io.env ?? {}).TOOLSCRIPT_GAIN_DAYS)
    const { loaded, store, window, rows, unreadable } = await readGainRows(io.home, now, days)
    const shown = server === undefined ? rows : rowsOfServer(rows, server)
    const report = gainReport(totalsOf(shown))
    const table = view === 'daily' || view === 'weekly' || view === 'monthly' ? view : undefined
    const buckets = table === undefined ? undefined : bucketsOf(shown, table)
    if (json) {
      io.print(JSON.stringify(viewJson(view, report, window, unreadable, server, buckets)))
      return 0
    }
    const notes = [
      ...(note === undefined ? [] : [note]),
      // Lines of the two log files that are not runs have no day: they are outside the window and its skipped count.
      ...(unreadable === 0
        ? []
        : [`${formatCount(unreadable)} log ${unreadable === 1 ? 'line is' : 'lines are'} not a run and not counted.`]),
      ...(store.resetAt === null ? [] : [`Counted since the reset at ${store.resetAt}.`]),
      ...(loaded.kind === 'broken'
        ? [
            'The saved history (learned/gain.json) is not a gain history, so it was not counted. The next fold replaces it.',
          ]
        : loaded.kind === 'newer'
          ? ['The saved history (learned/gain.json) is from a newer version of toolscript-mcp, so it was not counted.']
          : loaded.kind === 'unreadable'
            ? [`The saved history (learned/gain.json) cannot be read (${loaded.reason}), so it was not counted.`]
            : []),
    ]
    const body =
      table !== undefined && buckets !== undefined
        ? tableViewLines(table, buckets, report, window, server)
        : view === 'graph'
          ? graphViewLines(shown, report, window, server)
          : totalViewLines(report, window, server)
    io.print([...body, ...notes].join('\n'))
    return 0
  } catch (err) {
    io.print(`cannot read the run log: ${errorText(err)}`)
    return 1
  }
}
