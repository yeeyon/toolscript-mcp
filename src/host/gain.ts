import { parseArgs } from 'node:util'
import { gainLines, gainReport } from '../core/gain.ts'
import { errorText } from '../core/protocol.ts'
import { readRunLog, type CheckIo } from './diagnose.ts'

export const GAIN_USAGE = 'usage: toolscript-mcp gain [--json] [--help]'

/** Report the text bytes of comparable runs in the current and rotated logs. Starts no server. */
export const runGain = async (args: readonly string[], io: Pick<CheckIo, 'home' | 'print'>): Promise<number> => {
  let json = false
  try {
    const { values } = parseArgs({
      args: [...args],
      options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } },
    })
    if (values.help) {
      io.print(GAIN_USAGE)
      return 0
    }
    json = values.json === true
  } catch (err) {
    io.print(`${errorText(err)}\n${GAIN_USAGE}`)
    return 2
  }

  try {
    const entries = await readRunLog(io.home)
    let measured = 0
    let downstreamBytes = 0
    let returnedBytes = 0
    for (const entry of entries) {
      if (entry === 'unreadable' || entry.gain === undefined) continue
      measured++
      downstreamBytes += entry.gain.downstreamBytes
      returnedBytes += entry.gain.returnedBytes
    }
    const report = gainReport({ measured, skipped: entries.length - measured, downstreamBytes, returnedBytes })
    io.print(json ? JSON.stringify(report) : gainLines(report).join('\n'))
    return 0
  } catch (err) {
    io.print(`cannot read the run log: ${errorText(err)}`)
    return 1
  }
}
