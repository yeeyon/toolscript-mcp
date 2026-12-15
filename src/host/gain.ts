import readline from 'node:readline'
import { parseArgs } from 'node:util'
import {
  emptyStore,
  gainDays,
  gainJson,
  gainLines,
  gainReport,
  gainRows,
  gainWindow,
  lastRunId,
  mergeRows,
  resetMs,
  RESET_TEXT,
  totalsOf,
  windowRows,
  type GainStore,
} from '../core/gain.ts'
import { oldRunLogFile, runLogFile } from '../core/paths.ts'
import { errorText } from '../core/protocol.ts'
import { type CheckIo } from './diagnose.ts'
import { localDay, loadStore, resetStore, type Loaded } from './gainstore.ts'
import { entriesOf, readLog } from './runlog.ts'

export const GAIN_USAGE = 'usage: toolscript-mcp gain [--json] [--reset [--yes]] [--help]'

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

const same = (a: Loaded, b: Loaded): boolean =>
  a.kind === 'ok' && b.kind === 'ok'
    ? a.store.folded === b.store.folded && a.store.resetAt === b.store.resetAt
    : a.kind === b.kind

/** The store and the logs, read again (at most 3 times) when a fold or a reset happened in between. No lock. */
const snapshot = async (home: string) => {
  for (let attempt = 1; ; attempt++) {
    const before = await loadStore(home)
    const [oldText, newText] = await Promise.all([readLog(oldRunLogFile(home)), readLog(runLogFile(home))])
    const after = await loadStore(home)
    if (same(before, after) || attempt >= 3) return { loaded: before, oldText, newText }
  }
}

/**
 * The rows of the window: the saved history, plus the runs of the logs that it does not hold yet. The live runs are cut
 * into days here, in the zone of this process. A saved row keeps the day that its folding process gave it.
 */
export const readGainRows = async (home: string, now: Date, days: number) => {
  const { loaded, oldText, newText } = await snapshot(home)
  const store: GainStore = loaded.kind === 'ok' ? loaded.store : emptyStore()
  const oldEntries = entriesOf(oldText)
  // The file that the last fold took is in the rows already.
  const last = lastRunId(oldEntries)
  const folded = last !== undefined && last === store.folded
  const live = gainRows([...(folded ? [] : oldEntries), ...entriesOf(newText)], {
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
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        reset: { type: 'boolean' },
        yes: { type: 'boolean' },
      },
    })
    if (values.help) {
      io.print(GAIN_USAGE)
      return 0
    }
    json = values.json === true
    reset = values.reset === true
    yes = values.yes === true
    if ((reset && json) || (yes && !reset)) {
      io.print(GAIN_USAGE)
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
    const done = await resetStore(io.home, now)
    io.print(done.ok ? RESET_TEXT : `gain --reset failed: ${done.text}`)
    return done.ok ? 0 : 1
  }

  try {
    const { days, note } = gainDays((io.env ?? {}).TOOLSCRIPT_GAIN_DAYS)
    const { loaded, store, window, rows, unreadable } = await readGainRows(io.home, now, days)
    const report = gainReport(totalsOf(rows, unreadable))
    if (json) {
      io.print(JSON.stringify(gainJson(report, window)))
      return 0
    }
    const notes = [
      ...(note === undefined ? [] : [note]),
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
    io.print([...gainLines(report, window), ...notes].join('\n'))
    return 0
  } catch (err) {
    io.print(`cannot read the run log: ${errorText(err)}`)
    return 1
  }
}
