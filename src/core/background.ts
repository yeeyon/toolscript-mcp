// The wait for a background command and the report of its exit (issue #91). Pure: the clock, the delay and the reader are
// parameters. The exit code, the pass word and the seconds come from the verified integer, the host's clock and the receipt
// only, never from words of the output. The tail of the output is command output and always goes inside the wrapper.
import { untrustedBlock } from './protocol.ts'

/** How long the host waits for the exit, from the receipt. Under the 10-minute task TTL, so the result stays readable. */
export const FOLLOW_CAP_MS = 9 * 60_000
/** How long a command can run before its verified working status can turn the call into a task. */
export const PROMOTE_AFTER_MS = 90_000
/** The most commands that one process follows at once. */
export const MAX_FOLLOWS = 8
/** The report, in characters, for any input. */
export const REPORT_MAX = 2000
/** The last characters of the output that the report shows. */
export const TAIL_MAX = 1200
/** The longest path that the report shows. */
export const PATH_SHOWN_MAX = 300

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The two tools of one command owner. `key` names the field of the receipt that `start` returns, and the sole argument of
 * `read`, which answers with a status.
 */
export type Pair = { readonly start: string; readonly read: string; readonly key: string }

/** A configured command server (issue #91). */
export const COMMAND_PAIR: Pair = { start: 'start_command', read: 'read_command_output', key: 'backgroundOutputPath' }
/** The background tasks of the built-in Workspace (issue #384). */
export const TASK_PAIR: Pair = { start: 'start_task', read: 'read_task', key: 'run' }

/** Auto mode only understands a reader that accepts the receipt value as its sole argument. */
export const acceptsReceipt = (schema: unknown, key: string): boolean => {
  if (!record(schema) || schema.type !== 'object' || !record(schema.properties)) return false
  const property = schema.properties[key]
  return (
    record(property) &&
    property.type === 'string' &&
    (schema.required === undefined || (Array.isArray(schema.required) && schema.required.every(name => name === key)))
  )
}

/** The value of a receipt, or undefined when the reply is no receipt or its value is not usable. */
export const receiptOf = (value: unknown, key: string): string | undefined => {
  const found = record(value) ? value[key] : undefined
  return typeof found === 'string' && found.length > 0 && found.length <= 4096 ? found : undefined
}

/** True when the value carries the key of a receipt, usable or not. */
export const hasReceiptKey = (value: unknown, key: string): boolean => record(value) && key in value

/** The wait that `TOOLSCRIPT_BACKGROUND_WAIT_MS` asks for: at least 1,000 ms and never above the cap. */
export const waitCap = (env: string | undefined): number => {
  if (env === undefined || !/^\d{1,9}$/.test(env)) return FOLLOW_CAP_MS
  const ms = Number(env)
  return ms >= 1000 ? Math.min(ms, FOLLOW_CAP_MS) : FOLLOW_CAP_MS
}

/** A shorter promotion threshold, in ms. The default is 90 s. */
export const promoteAfter = (env: string | undefined): number => {
  if (env === undefined || !/^\d{1,5}$/.test(env)) return PROMOTE_AFTER_MS
  const ms = Number(env)
  return ms > 0 && ms <= PROMOTE_AFTER_MS ? ms : PROMOTE_AFTER_MS
}

/** The pause before the next read: 250 ms for the first 10 s of the wait, then 1,000 ms. */
export const pollDelay = (elapsedMs: number): number => (elapsedMs < 10_000 ? 250 : 1000)

export type StopReason = 'refused' | 'untrusted' | 'shape' | 'policy' | 'content' | 'signal' | 'busy'

/** What one read of the status gives. A refusal carries a reason code, never the words of a server. */
export type Status =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: StopReason }
  // The read was cut off by the host: the signal aborted, or the cap of the wait passed while the read was out.
  | { readonly ok: false; readonly end: 'aborted' | 'limit' }

export type Waited =
  | {
      readonly kind: 'exit'
      readonly code: number
      readonly output: unknown
      readonly ms: number
      readonly reads: number
    }
  // A task of the own owner that its own time limit ended. `runMs`: the time that it ran.
  | {
      readonly kind: 'timedOut'
      readonly runMs: number
      readonly output: unknown
      readonly ms: number
      readonly reads: number
    }
  | { readonly kind: 'limit'; readonly ms: number; readonly reads: number }
  | { readonly kind: 'aborted'; readonly ms: number; readonly reads: number }
  | { readonly kind: 'stopped'; readonly reason: StopReason; readonly ms: number; readonly reads: number }

/** The signal of the wait: an `AbortSignal` in the host. The core names no Node or DOM type. */
export type Stop = { readonly aborted: boolean }

export type WaitIo<S extends Stop = Stop> = {
  readonly read: () => Promise<Status>
  /** Resolves after `ms`, or at once when the signal aborts. It never rejects. */
  readonly sleep: (ms: number, signal: S) => Promise<void>
  readonly now: () => number
  readonly signal: S
  readonly capMs: number
  /** The clock of `now` at the receipt. The cap and the reported time run from here. */
  readonly since: number
  /** True when the owner is the built-in Workspace: its status says `timedOut` when the limit of the task ended it. */
  readonly ownLimit?: boolean
  /** Promote only on a working status from a read that began at or after the cutoff. */
  readonly promotion?: { readonly afterMs: number; readonly promote: () => boolean }
}

/**
 * Reads the status until the owner reports an exit. Only `{status:"exited", exitCode:<safe integer>}` ends it. No read starts
 * after the signal aborted or the cap passed.
 */
export const waitForExit = async <S extends Stop>(io: WaitIo<S>): Promise<Waited> => {
  let reads = 0
  let promotion = io.promotion
  const ms = () => Math.max(0, Math.round(io.now() - io.since))
  for (;;) {
    if (io.signal.aborted) return { kind: 'aborted', ms: ms(), reads }
    const readAt = io.now() - io.since
    if (readAt >= io.capMs) return { kind: 'limit', ms: ms(), reads }
    reads++
    const status = await io.read()
    if (!status.ok)
      return 'end' in status
        ? { kind: status.end, ms: ms(), reads }
        : { kind: 'stopped', reason: status.reason, ms: ms(), reads }
    const v = status.value
    if (record(v) && v.status === 'exited' && typeof v.exitCode === 'number' && Number.isSafeInteger(v.exitCode))
      return { kind: 'exit', code: v.exitCode, output: v.output, ms: ms(), reads }
    // Before the signal case: the limit ends a task by a signal, and the model must read the limit, not the signal.
    if (io.ownLimit === true && record(v) && v.status === 'exited' && v.timedOut === true) {
      const runMs = typeof v.ms === 'number' && Number.isFinite(v.ms) ? v.ms : ms()
      return { kind: 'timedOut', runMs, output: v.output, ms: ms(), reads }
    }
    // An owner that reports a signal and no exit code did not verify an exit.
    if (
      record(v) &&
      v.status === 'exited' &&
      (v.exitCode === null || v.exitCode === undefined) &&
      typeof v.signal === 'string'
    )
      return { kind: 'stopped', reason: 'signal', ms: ms(), reads }
    if (!record(v) || v.status !== 'working') return { kind: 'stopped', reason: 'shape', ms: ms(), reads }
    const elapsed = io.now() - io.since
    if (io.signal.aborted) return { kind: 'aborted', ms: ms(), reads }
    if (elapsed >= io.capMs) return { kind: 'limit', ms: ms(), reads }
    if (promotion !== undefined && readAt >= promotion.afterMs) {
      if (!promotion.promote()) return { kind: 'stopped', reason: 'busy', ms: ms(), reads }
      promotion = undefined
    }
    const next = promotion === undefined ? pollDelay(elapsed) : Math.max(0, promotion.afterMs - elapsed)
    await io.sleep(Math.min(pollDelay(elapsed), next, io.capMs - elapsed), io.signal)
  }
}

/** The last whole lines of `output` up to `max` characters. One line that is longer is cut to its end part. */
export const tailOf = (output: string, max = TAIL_MAX): string => {
  const lines = output.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const kept: string[] = []
  let size = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const add = line.length + (kept.length > 0 ? 1 : 0)
    if (size + add > max) {
      if (kept.length > 0) break
      const cut = line.slice(line.length - max)
      // Do not start in the middle of a surrogate pair.
      return /^[\uDC00-\uDFFF]/.test(cut) ? cut.slice(1) : cut
    }
    kept.unshift(line)
    size += add
  }
  return kept.join('\n')
}

const readerLine = (lead: string, reader: string, key: string, receipt: string): string => {
  const shownReader = reader.length <= 100 ? reader : 'the output reader'
  const quoted = JSON.stringify(receipt)
  return quoted.length <= PATH_SHOWN_MAX + 2
    ? `${lead} ${shownReader}({"${key}": ${quoted}}).`
    : `${lead} ${shownReader} with the output path of the receipt (the path is too long to show).`
}

const seconds = (ms: number): number => Math.round(ms / 1000)

const STARTED_ONCE = 'It was started once. Do not start it again.'

/** Why no exit was verified, as a fixed text. A server's words never go in. */
export const NOT_VERIFIED: Readonly<Record<StopReason | 'stopping', string>> = {
  refused: 'the status reader was refused or did not answer',
  untrusted: 'the status reader returned untrusted content',
  shape: 'the status reader returned no valid status',
  policy: 'the policy changed or could not be read',
  signal: 'the command was ended by a signal and reported no exit code',
  busy: 'no task slot was available',
  content: 'the run had read untrusted content',
  stopping: 'the host was stopping',
}

export type ReportInput = {
  readonly waited: Waited
  readonly reader: string
  /** The argument of the reader, and its value from the receipt. */
  readonly key: string
  readonly path: string
  readonly nonce: string
}

/** The first block of a result for a background command. At most REPORT_MAX characters for any input. */
export const backgroundReport = ({ waited, reader, key, path, nonce }: ReportInput): string => {
  if (waited.kind === 'exit' || waited.kind === 'timedOut') {
    const head =
      waited.kind === 'exit'
        ? `Background command finished: ${waited.code === 0 ? 'PASSED' : 'FAILED'}, exit code ${waited.code}, after ${seconds(waited.ms)} s.`
        : `Background command finished: FAILED, the task reached its own time limit after ${seconds(waited.runMs)} s.`
    const tail = readerLine('Full output:', reader, key, path)
    const out = waited.output
    if (typeof out !== 'string') return `${head}\nOutput: not returned.\n${tail}`
    if (out === '') return `${head}\nOutput: empty.\n${tail}`
    const wrapperChars = untrustedBlock('', nonce).length
    const budget = Math.max(0, Math.min(TAIL_MAX, REPORT_MAX - head.length - tail.length - wrapperChars - 80))
    const shown = tailOf(out, budget)
    const label = `Output, last ${shown.length} of ${out.length} characters:`
    return `${head}\n${label}\n${untrustedBlock(shown, nonce)}\n${tail}`
  }
  const line = readerLine('Read its output and its status with', reader, key, path)
  if (waited.kind === 'limit')
    return `Background command NOT FINISHED after ${seconds(waited.ms)} s: still running.\n${STARTED_ONCE}\n${line}`
  const reason = waited.kind === 'stopped' ? waited.reason : 'stopping'
  return `Background command: exit NOT VERIFIED (${NOT_VERIFIED[reason]}).\n${STARTED_ONCE}\n${line}`
}

/**
 * The line between a verified exit and the text of a program that ended badly after the command began. The exit is the
 * command's result and the result is no error: this line says that what follows is about the program only, so the model
 * does not read the task as a failed one. A fixed text, with no word of the output.
 */
export const programNote = (timedOut: boolean): string =>
  timedOut
    ? "The program stopped at its time limit while it waited. ToolScript kept waiting and verified the exit above: the line at the top is the command's result. The program's own text follows."
    : "The program stopped with an exception after the command had begun. The line at the top is the command's result. The program's own text follows."

export type NotFollowed = 'second' | 'busy' | 'untrusted' | 'receipt'

const NOT_FOLLOWED_WHY: Readonly<Record<NotFollowed, string>> = {
  second: 'only the first command of a run is followed',
  busy: 'too many commands are followed',
  untrusted: 'the run had read untrusted content',
  receipt: 'the receipt has no usable output path',
}

/** The one line that a run gets for a command that is not followed. */
export const notFollowedLine = (why: NotFollowed): string =>
  `Background command not followed (${NOT_FOLLOWED_WHY[why]}). Its exit is not reported.`
