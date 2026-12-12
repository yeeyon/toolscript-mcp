import { parseArgs } from 'node:util'
import { errorText } from '../core/protocol.ts'
import { readRunLog, type CheckIo } from './diagnose.ts'

export const GAIN_USAGE = 'usage: toolscript-mcp gain [--help]'

/** Report the text bytes of comparable runs in the current and rotated logs. Starts no server. */
export const runGain = async (args: readonly string[], io: Pick<CheckIo, 'home' | 'print'>): Promise<number> => {
  try {
    const { values } = parseArgs({ args: [...args], options: { help: { type: 'boolean', short: 'h' } } })
    if (values.help) {
      io.print(GAIN_USAGE)
      return 0
    }
  } catch (err) {
    io.print(`${errorText(err)}\n${GAIN_USAGE}`)
    return 2
  }

  try {
    const entries = await readRunLog(io.home)
    let measured = 0
    let downstream = 0
    let returned = 0
    for (const entry of entries) {
      if (entry === 'unreadable' || entry.gain === undefined) continue
      measured++
      downstream += entry.gain.downstreamBytes
      returned += entry.gain.returnedBytes
    }
    const coverage = `Measured ${measured} text-only run${measured === 1 ? '' : 's'}. Skipped ${entries.length - measured} log entries.`
    if (measured === 0) {
      io.print(`${coverage}\nRun a program that calls a text tool with the run log on to get an estimate.`)
      return 0
    }
    const percent = downstream === 0 ? 'n/a' : `${((100 * (downstream - returned)) / downstream).toFixed(1)}%`
    const saved = Math.ceil(downstream / 4) - Math.ceil(returned / 4)
    io.print(
      [
        coverage,
        `Downstream text: ${downstream} bytes. Returned text: ${returned} bytes.`,
        `Estimated result tokens saved: ${saved} (byte reduction ${percent}, 4 UTF-8 bytes per token).`,
      ].join('\n'),
    )
    return 0
  } catch (err) {
    io.print(`cannot read the run log: ${errorText(err)}`)
    return 1
  }
}
