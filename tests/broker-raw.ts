// A raw link to the broker for the tests of the 2026-07-28 era: a socket that proved the key and was attached with an entry
// (`openLink`), under the C0 client (tests/modern-client.mjs), which sends the JSON lines of either era. No SDK client.

import type net from 'node:net'
import { MARK, type Entry, type Era } from '../src/core/broker.ts'
import { openLink } from '../src/host/brokerlink.ts'
import { createClient } from './modern-client.mjs'

export type Raw = {
  readonly client: ReturnType<typeof createClient>
  readonly socket: net.Socket
  /** The era in the answer to the attach: undefined for a `legacy` entry. */
  readonly era: Era | undefined
  readonly close: () => void
}

export const rawLink = async (home: string, brokerFile: string, entry: Entry): Promise<Raw> => {
  const { socket, lines, era } = await openLink({ home, brokerFile, entry })
  const transport = {
    onMessage: (_message: unknown) => {},
    onClose: () => {},
    raw: [] as string[],
    send: (message: unknown) => void socket.write(`${JSON.stringify(message)}\n`),
    close: () => void socket.destroy(),
  }
  lines.follow(line => {
    // A marked line is the broker's own (stderr text); the rest are the lines of the child.
    if (line.startsWith(MARK)) return
    transport.raw.push(line)
    try {
      transport.onMessage(JSON.parse(line))
    } catch {}
  })
  socket.on('close', () => transport.onClose())
  const client = createClient(transport)
  return { client, socket, era, close: () => socket.destroy() }
}
