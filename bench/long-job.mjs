// The job of the Tasks POC (issue #91): `long_job({ seconds, id })` sleeps for `seconds` of real time, reports progress every
// 10 s, and returns a number made from `id` that no model can guess. Every start, cancel and end is one line in the file named by
// BENCH_JOB_LOG (a re-run is a second start). Plain Node, no SDK. bench/task-server.mjs and bench/long-server.mjs both use it.

import { createHash } from 'node:crypto'
import fs from 'node:fs'

/** The number that the job returns for `id`: six digits, from a hash with a fixed salt. */
export const numberOf = id =>
  100000 +
  (Number.parseInt(
    createHash('sha256')
      .update(`toolscript-long-job:${String(id)}`)
      .digest('hex')
      .slice(0, 8),
    16,
  ) %
    900000)

/** One line of the job log, when BENCH_JOB_LOG names a file. */
export const jobLog = (event, fields = {}) => {
  const file = process.env.BENCH_JOB_LOG
  if (file === undefined || file === '') return
  fs.appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`)
}

/**
 * Starts the job. `progress(n, total)` is called every `everyMs` (default 10 s). Returns `done`, a promise of
 * `{ cancelled, number }` (a cancel gives `number: undefined`), and `cancel()`, which returns true when it stopped a job
 * that was still running.
 */
export const startJob = ({ seconds, id, progress, everyMs = 10_000 }) => {
  const total = Math.max(0, Number(seconds) || 0)
  jobLog('start', { id, seconds: total })
  let finish
  const done = new Promise(resolve => (finish = resolve))
  let over = false
  const started = Date.now()
  const ticker = setInterval(() => {
    if (!over) progress?.(Math.min(total, Math.round((Date.now() - started) / 1000)), total)
  }, everyMs)
  const timer = setTimeout(() => {
    over = true
    clearInterval(ticker)
    jobLog('end', { id, seconds: total })
    finish({ cancelled: false, number: numberOf(id) })
  }, total * 1000)
  return {
    done,
    cancel: () => {
      if (over) return false
      over = true
      clearTimeout(timer)
      clearInterval(ticker)
      jobLog('cancel', { id, afterMs: Date.now() - started })
      finish({ cancelled: true, number: undefined })
      return true
    },
  }
}
