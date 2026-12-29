// The stdio transport of every stdio server (issue #63, slice 5; for direct children too since the fix of the wrapper
// that ignores EOF). Like the SDK's, with three differences: it counts the
// requests that wait for an answer (the idle clock runs only with none open), it tells the host at each message (a call
// sets the clock back), and it stops the child as the broker does: end stdin, wait STOP_WAIT_MS, then end the whole
// tree (`taskkill /T /F` on Windows, the process group elsewhere), so a wrapper or a grandchild never stays.

import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { connectionClosed } from './sdk/errors.ts'
import { deserializeMessage } from './sdk/transport.ts'
import { defaultEnvironment } from '../core/childenv.ts'
import type { JSONRPCMessage, Transport } from './sdk/transport.ts'
import crossSpawn from 'cross-spawn'
import { KILL_WAIT_MS, STOP_WAIT_MS } from '../core/broker.ts'
import { FrameReader, frameOf } from '../core/codec.ts'
import { spawnCode, spawnReason, trustedSpawnError } from '../core/spawn.ts'
import { endTree } from './broker.ts'
import type { Guard } from './childguard.ts'
import { findCommand, type FindCommand } from './commandfind.ts'

/** The text of the bytes, as the SDK reader decodes a line: with U+FFFD for a bad byte, and a BOM kept. */
const utf8 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString()

/**
 * The same time at the shutdown of the host: the client of the host waits about 2 s after it ends our stdin, then kills
 * the host (the SDK does, at once on Windows), so the host must have ended the tree of each child by then. The rest of
 * the shutdown (the start of `taskkill`, the exit of the tree, the exit of the host) took 0.5 to 0.8 s on Windows, and
 * with 300 ms here the stop of a direct child took 1.2 to 1.6 s: too near. Children stop in parallel.
 */
export const HURRY_WAIT_MS = process.platform === 'win32' ? 100 : 300

/** Outside Windows, the wait between the SIGTERM to the group of a child and the end of its tree. */
export const TERM_WAIT_MS = 200

const TOO_LARGE = 'a reply of the server was too large: over 10 MiB. The connection closed. Ask for less data'

/**
 * Adds a chunk to `reader`, which has read each complete line that it held. A line that passes the cap of the reader is
 * dropped to its end, also over later chunks, and what follows it is kept: another call can have its answer there.
 * `cut` is what the last call gave: true while the end of a dropped line has not come.
 */
export const appendPastCut = (
  reader: { append(chunk: Uint8Array): void },
  chunk: Uint8Array,
  cut: boolean,
  overflow: (error: unknown) => void,
): boolean => {
  let rest = chunk
  // An overflow goes round once more with the same bytes, less the end of the cut line.
  for (;;) {
    if (cut) {
      const end = rest.indexOf(10)
      if (end === -1) return true
      rest = rest.subarray(end + 1)
      cut = false
    }
    try {
      reader.append(rest)
      return false
    } catch (error) {
      cut = true
      overflow(error)
    }
  }
}

export type ChildParams = {
  readonly command: string
  readonly args: readonly string[]
  /** The env of the config. The SDK's short list of safe variables is added under it, as the SDK transport does. */
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  /** The child guard: it ends the tree of this child if the host dies with no cleanup. Absent: none. */
  readonly guard?: Guard
  /** The look for a command on the failure path of a Windows start: a test gives a fake. */
  readonly find?: FindCommand
  /** Ends the tree of the child: a test holds it back. */
  readonly kill?: typeof endTree
}

/** The env that the child gets. The cache key of a launch does not hash it: it holds the inherited PATH. */
export const childEnvironment = (env: Readonly<Record<string, string>>): Record<string, string> => ({
  ...defaultEnvironment(process.platform, process.env),
  ...env,
})

export class ChildTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  /** Called at each message that goes or comes: the host sets the idle clock back. */
  onactivity?: () => void
  /** Called with each line of stdout that is no MCP message and not empty. */
  onnoise?: (line: string) => void
  #noisy = false
  #overflowed = false
  /** True while the end of a line over the cap has not come. */
  #cut = false
  readonly #params: ChildParams
  // A banner or a log line on stdout is skipped, as the SDK transport and the broker do: it never ends the child.
  readonly #buffer = new FrameReader<JSONRPCMessage | undefined>(line => {
    try {
      return deserializeMessage(line)
    } catch {
      if (line.trim() === '') return undefined
      this.#noisy = true
      this.onnoise?.(line)
      return undefined
    }
  }, utf8)
  readonly #stderr = new PassThrough()
  readonly #open = new Set<string | number>()
  /** The sends that wait for stdin: one pair of listeners settles them all, in the order of the sends. */
  #waiting: (() => void)[] = []
  #proc: ChildProcess | undefined
  #stopping: Promise<void> | undefined
  #grace = STOP_WAIT_MS
  #timer: NodeJS.Timeout | undefined
  #kill: (() => void) | undefined
  #term: NodeJS.Timeout | undefined
  #spawnReason: string | undefined

  constructor(params: ChildParams) {
    this.#params = params
  }

  /** The stderr of the child, from before the start, so no early line is lost. */
  get stderr(): PassThrough {
    return this.#stderr
  }

  /**
   * Why the command could not start, when the spawn failed: the first error of the spawn, whichever of the error and
   * the close of the child comes first (cross-spawn on Windows emits it after `spawn`, and elsewhere it rejects `start`).
   */
  get spawnReason(): string | undefined {
    return this.#spawnReason
  }

  /** True when the child wrote a line on stdout that is no MCP message. */
  get noisy(): boolean {
    return this.#noisy
  }

  /** The requests that wait for an answer. */
  get open(): number {
    return this.#open.size
  }

  start(): Promise<void> {
    if (this.#proc !== undefined) throw new Error('the transport already started')
    return new Promise((resolve, reject) => {
      const proc = crossSpawn(this.#params.command, [...this.#params.args], {
        env: childEnvironment(this.#params.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // The process group is how the tree of a child ends outside Windows. Windows ends it with taskkill.
        detached: process.platform !== 'win32',
        ...(this.#params.cwd !== undefined && { cwd: this.#params.cwd }),
      })
      this.#proc = proc
      proc.on('error', error => {
        const code = spawnCode(error)
        if (code !== undefined && this.#trusted(error)) this.#spawnReason ??= spawnReason(this.#params.command, code)
        reject(error)
        this.onerror?.(error)
      })
      proc.on('spawn', () => {
        this.#params.guard?.add(proc.pid)
        resolve()
      })
      proc.on('close', () => {
        this.#proc = undefined
        // Which reply passed the cap is not known, so each open request gets the reason. It goes here and not at the
        // overflow: a caller that hears it can call again at once, and the link must know by then that it is closed.
        if (this.#overflowed)
          for (const id of this.#open)
            this.onmessage?.({ jsonrpc: '2.0', id, error: { code: -32000, message: TOO_LARGE } })
        this.#open.clear()
        // A wrapper that left on EOF must not leave a grandchild that ignores it.
        endTree(proc)
        // After the group is ended, and before its id can be reused.
        this.#params.guard?.remove(proc.pid)
        this.onclose?.()
      })
      proc.stdin?.on('error', error => this.onerror?.(error))
      const settle = () => {
        for (const waiting of this.#waiting.splice(0)) waiting()
      }
      proc.stdin?.on('drain', settle)
      proc.stdin?.on('close', settle)
      proc.stdout?.on('error', error => this.onerror?.(error))
      proc.stderr?.on('error', () => {})
      proc.stderr?.pipe(this.#stderr)
      proc.stdout?.on('data', async chunk => {
        try {
          this.#cut = appendPastCut(this.#buffer, chunk, this.#cut, error => {
            this.#overflowed = true
            this.onerror?.(error as Error)
            void this.close()
          })
          for (;;) {
            const message = this.#buffer.read()
            if (message === null) break
            if (message === undefined) continue
            this.#seen(message)
            this.onmessage?.(message)
            // SDK 2.5 dispatches progress in a microtask, but a reply removes its handler synchronously.
            // Let the update run before reading a reply from the same chunk.
            if ('method' in message && message.method === 'notifications/progress') await Promise.resolve()
          }
        } catch (error) {
          this.onerror?.(error as Error)
          void this.close()
        }
      })
    })
  }

  /** The look runs only here, on the failure path of a start: a start that works makes no file system call. */
  #trusted(error: unknown): boolean {
    const { command, cwd, env, find = findCommand } = this.#params
    return trustedSpawnError(error, process.platform, () => find(command, childEnvironment(env), cwd))
  }

  #seen(message: JSONRPCMessage): void {
    if (!('method' in message) && message.id !== undefined) this.#open.delete(message.id)
    this.onactivity?.()
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.#proc?.stdin
      // An ended stdin takes no byte and drains never: without this, the send would not settle.
      if (!stdin || stdin.writableEnded || stdin.destroyed) throw new Error('Not connected')
      if ('method' in message) {
        // The one `subscriptions/listen` stream of a modern link stays open for as long as the link lives: it is no request that
        // waits for an answer, so it must not keep the idle clock of a lazy server from ending.
        if ('id' in message) {
          if (message.method !== 'subscriptions/listen') this.#open.add(message.id)
        }
        // A cancelled request gets no answer, so it is no longer open.
        else if (message.method === 'notifications/cancelled') {
          const id = (message.params as { requestId?: unknown } | undefined)?.requestId
          if (typeof id === 'string' || typeof id === 'number') this.#open.delete(id)
        }
      }
      this.onactivity?.()
      if (stdin.write(frameOf(message))) return resolve()
      // Part of the message can be with the server by then, so a closed stdin is a closed connection.
      this.#waiting.push(() => (stdin.destroyed ? reject(connectionClosed()) : resolve()))
    })
  }

  /** The host shuts down: a child that has not left HURRY_WAIT_MS after its stdin ended loses its tree now. */
  hurry(): void {
    this.#grace = HURRY_WAIT_MS
    if (this.#timer === undefined || this.#kill === undefined) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(this.#kill, HURRY_WAIT_MS)
  }

  /** Stops the child and its tree, and settles when it is gone. A second call returns the first. */
  close(): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping
    const proc = this.#proc
    if (proc === undefined) return Promise.resolve()
    this.#stopping = new Promise<void>(resolve => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        endTree(proc)
        // The 'close' event may never come on this path: the group must not stay listed.
        this.#params.guard?.remove(proc.pid)
        return resolve()
      }
      // Settles when the tree kill ended. A child that leaves on EOF has none.
      let killed: Promise<void> = Promise.resolve()
      const end = () => {
        killed = (this.#params.kill ?? endTree)(proc)
        this.#params.guard?.remove(proc.pid)
        setTimeout(resolve, KILL_WAIT_MS).unref()
        // The close event follows the kill. Do not wait for it longer than a second after that.
        void killed.then(() => setTimeout(resolve, 1000).unref())
      }
      // Outside Windows a child that ignores EOF first gets SIGTERM for its group, so it can clean up (a server that
      // removes a temp file or a lock). Windows has no such signal: its tree ends at once.
      this.#kill = () => {
        if (process.platform === 'win32' || proc.pid === undefined) return end()
        try {
          process.kill(-proc.pid, 'SIGTERM')
        } catch {}
        this.#term = setTimeout(end, TERM_WAIT_MS)
      }
      this.#timer = setTimeout(this.#kill, this.#grace)
      proc.once('close', code => {
        clearTimeout(this.#timer)
        clearTimeout(this.#term)
        // A child that left by itself on EOF, a moment after the grace, needs no wait: the detached kill ends on its own.
        // Else the close of the top process says nothing of a kill that still walks the tree.
        if (code === 0) resolve()
        else void killed.then(resolve)
      })
      try {
        proc.stdin?.end()
      } catch {}
    }).then(() => {
      this.#buffer.clear()
      this.#stopping = undefined
    })
    return this.#stopping
  }
}
