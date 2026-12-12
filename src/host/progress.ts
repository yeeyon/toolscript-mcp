// One stream per run_code request. Parallel calls have unrelated totals, so the outer counter counts updates.
// Only the numbers of a call go in the message. Downstream text can hold credentials or instructions.
type Update = { readonly progress: number; readonly total?: number }
type Send = (progress: number, message: string) => Promise<void>

export type RunProgress = {
  readonly listen: (id: number, signal: AbortSignal) => ((update: Update) => void) | undefined
  readonly close: () => void
}

export const createProgress = (send: Send, request: AbortSignal, now = () => performance.now()): RunProgress => {
  let count = 0
  let next = 0
  let busy = false
  let closed = false
  const done = () => closed || request.aborted
  return {
    listen: (id, signal) => {
      if (done() || signal.aborted) return undefined
      return ({ progress, total }) => {
        if (done() || signal.aborted || busy || !Number.isFinite(progress) || progress < 0) return
        const at = now()
        if (at < next) return
        next = at + 250
        busy = true
        const of = total !== undefined && Number.isFinite(total) && total >= progress && total > 0 ? ` of ${total}` : ''
        // Drop bursts instead of queueing them. A failed notification must never fail or delay a tool call.
        const ready = () => {
          busy = false
        }
        void send(++count, `Nested call ${id} reported ${progress}${of}`).then(ready, ready)
      }
    },
    close: () => {
      closed = true
    },
  }
}
