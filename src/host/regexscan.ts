// The regex scan of Workspace `search` (issue #332): one worker thread for each provider, so no pattern runs on the main
// thread. The worker (runtime/regex-worker.mjs) holds fixed code and gets only the patterns, the flags and the text of a file
// that the walk opened and proved. A scan that runs too long ends the worker and fails the call; the next search starts a
// new one. It ends after LIMITS.regexIdleMs with no regex search, and at close.

import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { LIMITS, REGEX_FAILED, REGEX_SLOW, WorkspaceError, regexFlags } from '../core/workspace.ts'

export const REGEX_WORKER = fileURLToPath(new URL('../../runtime/regex-worker.mjs', import.meta.url))

export type RegexJob = {
  readonly patterns: readonly string[]
  readonly ignoreCase: boolean
  readonly text: string
  readonly kind: 'matches' | 'files' | 'count'
  /** `matches`: at most this many hits for each pattern. */
  readonly cap: number
}

/** `hits`: for each match, the pattern index, the line and the column (1-based), flat. `counts`: the places for each pattern. */
export type RegexResult = {
  readonly hits: readonly number[]
  readonly counts: readonly number[]
  readonly found: boolean
}

/** The scans of one search call. After one fails, every later scan of the session fails at once with the same error. */
export type RegexSession = { readonly scan: (job: RegexJob) => Promise<RegexResult> }

export type RegexScanner = {
  /** `remaining`: ms left of the walk budget of the call. A scan gets the smaller of that and `fileMs`, at least 250. */
  readonly session: (remaining: () => number) => RegexSession
  readonly alive: () => boolean
  readonly close: () => void
}

export type RegexScannerOptions = {
  readonly fileMs?: number
  readonly idleMs?: number
  readonly log: (line: string) => void
}

type Current = { readonly id: number; readonly done: (r: RegexResult | WorkspaceError) => void }

export const createRegexScanner = (options: RegexScannerOptions): RegexScanner => {
  const fileMs = options.fileMs ?? LIMITS.regexFileMs
  const idleMs = options.idleMs ?? LIMITS.regexIdleMs
  let worker: Worker | undefined
  let online: Promise<void> | undefined
  let stopOnline: (() => void) | undefined
  let current: Current | undefined
  let idle: NodeJS.Timeout | undefined
  let next = 0
  let closed = false

  const drop = (w: Worker): void => {
    if (worker === w) {
      worker = undefined
      online = undefined
      stopOnline?.()
      stopOnline = undefined
    }
    w.removeAllListeners()
    // An error of a worker that is going away has nobody to tell.
    w.on('error', () => {})
    void w.terminate().catch(() => {})
  }

  const crash = (w: Worker, error: WorkspaceError): void => {
    const was = current
    current = undefined
    drop(w)
    was?.done(error)
  }

  const start = (): Worker => {
    const w = new Worker(REGEX_WORKER, {
      stdout: true,
      stderr: true,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: LIMITS.regexWorkerMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    })
    w.unref()
    online = new Promise<void>((go, stop) => {
      stopOnline = () => stop(new WorkspaceError('cancelled', 'the call was cancelled'))
      w.once('online', go)
      w.once('error', () => stop(new WorkspaceError('bad-input', REGEX_FAILED)))
      w.once('exit', () => stop(new WorkspaceError('bad-input', REGEX_FAILED)))
    })
    online.catch(() => {})
    w.on('message', (m: { id: number; failed?: boolean } & RegexResult) => {
      const was = current
      if (was === undefined || was.id !== m.id) return
      current = undefined
      armIdle()
      was.done(m.failed === true ? new WorkspaceError('bad-input', REGEX_FAILED) : m)
    })
    w.on('error', () => {
      options.log('workspace: the regex worker ended with an error')
      crash(w, new WorkspaceError('bad-input', REGEX_FAILED))
    })
    w.on('messageerror', () => crash(w, new WorkspaceError('bad-input', REGEX_FAILED)))
    w.on('exit', () => {
      if (worker === w) crash(w, new WorkspaceError('bad-input', REGEX_FAILED))
    })
    worker = w
    return w
  }

  const armIdle = (): void => {
    if (idle !== undefined) clearTimeout(idle)
    idle = setTimeout(() => {
      idle = undefined
      if (worker !== undefined && current === undefined) drop(worker)
    }, idleMs)
    idle.unref()
  }

  const send = async (job: RegexJob, limitMs: number): Promise<RegexResult> => {
    if (closed) throw new WorkspaceError('cancelled', 'the call was cancelled')
    if (idle !== undefined) clearTimeout(idle)
    const w = worker ?? start()
    await online
    if (worker !== w) throw new WorkspaceError('bad-input', REGEX_FAILED)
    const id = ++next
    return new Promise<RegexResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (current?.id === id) {
          current = undefined
          drop(w)
          reject(new WorkspaceError('bad-input', REGEX_SLOW))
        }
      }, limitMs)
      current = {
        id,
        done: r => {
          clearTimeout(timer)
          if (r instanceof WorkspaceError) reject(r)
          else resolve(r)
        },
      }
      w.postMessage({
        id,
        patterns: job.patterns,
        flags: regexFlags(job.ignoreCase),
        text: job.text,
        kind: job.kind,
        cap: job.cap,
      })
    })
  }

  return {
    session: remaining => {
      let failure: WorkspaceError | undefined
      let tail: Promise<unknown> = Promise.resolve()
      return {
        scan: job => {
          const result = tail.then(() => {
            if (failure !== undefined) throw failure
            return send(job, Math.min(fileMs, Math.max(250, remaining())))
          })
          tail = result.catch(() => {})
          return result.catch((err: unknown) => {
            if (err instanceof WorkspaceError) failure ??= err
            throw err
          })
        },
      }
    },
    alive: () => worker !== undefined,
    close: () => {
      closed = true
      if (idle !== undefined) clearTimeout(idle)
      const was = current
      current = undefined
      if (worker !== undefined) drop(worker)
      was?.done(new WorkspaceError('cancelled', 'the call was cancelled'))
    },
  }
}
