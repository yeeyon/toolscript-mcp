// A raw stdio MCP server, with no SDK, that writes text on stdout that is no MCP message, as many real servers do.
// argv[2]: `noise` answers every request with noise around it; `only` writes noise and never answers; `split` writes one
// answer in two parts, the second on the next request; `flood` writes one line over the 10 MB cap; `long` answers a request with a
// line over that cap; `deaf` reads nothing;
// `dies` exits after it read 1 MB.
import { createInterface } from 'node:readline'

const mode = process.argv[2] ?? 'noise'
const out = text => process.stdout.write(text)
const answer = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result })

if (mode === 'flood') out('x'.repeat(10 * 1024 * 1024 + 1))
if (mode === 'noise' || mode === 'only') out('> fake@1.0.0 start\n\n{"level":"info","msg":"listening"}\nready\r\n')
if (mode === 'deaf' || mode === 'flood') setInterval(() => {}, 1000)
else if (mode === 'dies') {
  let read = 0
  process.stdin.on('data', chunk => (read += chunk.length) > 1024 * 1024 && process.exit(1))
} else {
  let rest
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (mode === 'only' || id === undefined) return
    if (mode === 'long') return out(`${answer(id, { text: 'x'.repeat(12 * 1024 * 1024) })}\n`)
    if (mode === 'split') {
      if (rest !== undefined) return out(rest)
      const second = `${answer(id + 1, {})}\n`
      rest = second.slice(10)
      // One write: the answer and the first part of the next one arrive no later than each other.
      return out(`${answer(id, {})}\n${second.slice(0, 10)}`)
    }
    const result =
      method === 'initialize'
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'noisy', version: '1' },
          }
        : method === 'tools/list'
          ? { tools: [{ name: 'pid', inputSchema: { type: 'object' } }] }
          : method === 'tools/call'
            ? { content: [{ type: 'text', text: String(process.pid) }] }
            : undefined
    const text =
      result === undefined
        ? JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
        : answer(id, result)
    out(`debug: handling ${method}\n${text}\r\n\n`)
  })
}
