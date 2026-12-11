// The opt-in provider owns the process and the output path. Only its exit record ends the wait.
import { setTimeout as delay } from 'node:timers/promises'
import type { Reply } from '../core/protocol.ts'

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const backgroundPath = (value: unknown): string | undefined =>
  record(value) &&
  typeof value.backgroundOutputPath === 'string' &&
  value.backgroundOutputPath.length > 0 &&
  value.backgroundOutputPath.length <= 4096
    ? value.backgroundOutputPath
    : undefined

export const waitForExit = async (read: () => Promise<Reply>, signal: AbortSignal): Promise<Reply> => {
  while (!signal.aborted) {
    const reply = await read()
    if (!reply.ok) return reply
    const result = reply.value
    if (record(result) && result.status === 'exited' && Number.isSafeInteger(result.exitCode)) {
      return result.exitCode === 0
        ? reply
        : { ok: false, error: `Background command exited with status ${result.exitCode}` }
    }
    if (!record(result) || result.status !== 'working')
      return { ok: false, error: 'The process owner returned no verifiable command status' }
    try {
      await delay(250, undefined, { signal })
    } catch (err) {
      if (!signal.aborted) throw err
    }
  }
  return { ok: false, error: 'Stopped waiting for the background command' }
}
