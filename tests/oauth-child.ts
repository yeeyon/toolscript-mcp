// One toolscript-mcp process of tests/oauth-lock.test.ts. It runs the real connect and a tool call of
// src/host/downstream.ts for each server of the config, over the store in HOME. The parent drives it on stdin:
// `go` runs one round, `refresh <ms>` sets the refresh timeout of the next rounds, `block` and `unblock` make a rename onto
// a store file (`*.json`) fail with EPERM or not (a program that holds the store open, on Windows), `exit` ends it. It answers on
// stdout, one JSON line each: `ready`, then for each round one `{ key, text, at }` line for each server and `end`.
// Arguments: the home folder, the config file and the refresh timeout in ms.

import fs from 'node:fs'
import readline from 'node:readline'
import { parseConfig } from '../src/core/config.ts'
import { CONNECT_TIMEOUT_MS, connectAll } from '../src/host/downstream.ts'

const [home = '', configFile = '', firstRefreshMs = ''] = process.argv.slice(2)
let refreshMs = firstRefreshMs
const parsed = parseConfig(fs.readFileSync(configFile, 'utf8'), {}, process.execPath, process.platform)
if (!parsed.ok) throw new Error('bad config')
// The test injection of a blocked store lives here, never in src/.
let blocked = false
const rename = fs.promises.rename.bind(fs.promises)
fs.promises.rename = async (from, to) => {
  if (blocked && String(to).endsWith('.json'))
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
  return rename(from, to)
}
const say = (value: unknown) => void process.stdout.write(`${JSON.stringify(value)}\n`)

const round = async () => {
  const downstream = connectAll(parsed.config.servers, '0', () => {}, {
    home,
    // This file tests the refresh and its lock, not the wait of a run for a server that is still connecting (RETRY_WAIT_MS,
    // 5 s, which tests/downstream tests prove). Each caller here waits for its own connect to end, so on a loaded runner a
    // slow connect cannot end a round with "still connecting" in place of the answer under test.
    retryWaitMs: CONNECT_TIMEOUT_MS,
    ...(refreshMs !== '' && { refreshTimeoutMs: Number(refreshMs) }),
  })
  try {
    await Promise.all(
      [...parsed.config.servers.keys()].map(async key => {
        const link = await downstream.client(key)
        let text: string
        if (!link.ok) text = link.reason
        else {
          const r = await link.client.callTool({ name: 'ping', arguments: {} }).catch((err: Error) => err)
          text = r instanceof Error ? r.message : JSON.stringify(r.content)
        }
        say({ key, text, at: Date.now() })
      }),
    )
  } finally {
    await downstream.close()
  }
  say({ end: true })
}

say({ ready: true })
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line.startsWith('refresh ')) refreshMs = line.slice('refresh '.length)
  if (line === 'block' || line === 'unblock') blocked = line === 'block'
  if (line === 'go') await round()
  if (line === 'exit') process.exit(0)
}
