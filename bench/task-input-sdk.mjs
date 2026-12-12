// Optional interoperability smoke using the official Tasks requester and the repository's raw stdio transport.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { startInputHost } from './task-input-host.mjs'

const [main, sdkEntry] = process.argv.slice(2)
if (!main || !sdkEntry)
  throw new Error('usage: node bench/task-input-sdk.mjs <candidate main.js> <Tasks client ESM entry>')
const { withTasks, resultFromTaskOutcome } = await import(pathToFileURL(path.resolve(sdkEntry)))
const parent = mkdtempSync(path.join(os.tmpdir(), 'task-input-sdk-'))
const host = startInputHost(parent, main, true)
const id = 'io.modelcontextprotocol/tasks'
const capsKey = 'io.modelcontextprotocol/clientCapabilities'
try {
  const discovered = await host.client.discover()
  const capabilities = discovered.result.capabilities.extensions[id]
  assert.deepEqual(capabilities, {})
  let forms = 0
  const methods = []
  const port = {
    endpointId: 'local-stdio-fixture',
    taskCapabilities: { generation: 'v2', capabilities },
    invalidated: false,
    onServerRequest: () => () => {},
    onNotification: () => () => {},
    onInvalidated: () => () => {},
    async dispatch({ method, params }) {
      methods.push(method)
      // Keep the transport's form capability when the requester adds its per-call Tasks capability.
      const framed = {
        ...params,
        _meta: { ...params?._meta, [capsKey]: { ...params?._meta?.[capsKey], elicitation: { form: {} } } },
      }
      const { result, error } = await host.client.request(method, framed)
      return error ? { kind: 'error', error } : { kind: 'result', result }
    },
  }
  const session = withTasks(port, {
    async onInputRequest(form, context) {
      assert.equal(form.kind, 'elicitation')
      assert.equal(context.delivery, 'task-update')
      assert.match(form.params.message, /Choose a color/)
      await sleep(2000)
      assert.deepEqual(
        host.events().map(r => r.event),
        ['prepare', 'ask'],
      )
      forms++
      return { action: 'accept', content: { color: 'blue' } }
    },
  })
  try {
    const code =
      'const s = await call("mcp__bench__prepare", {}); return await call("mcp__bench__finish", {receipt:s.receipt})'
    const run = await session.callTool('run_code', { code })
    const { outcome } = await run.settle({ signal: AbortSignal.timeout(15000) })
    assert.match(resultFromTaskOutcome(outcome).content[0].text, /blue/)
    assert.equal(forms, 1)
    assert.deepEqual(
      host.events().map(r => r.event),
      ['prepare', 'ask', 'commit'],
    )
    console.log(JSON.stringify({ forms, holdMs: 2000, methods, commits: 1 }))
  } finally {
    await session.close()
  }
} finally {
  host.client.close()
  await host.exit
  rmSync(parent, { recursive: true, force: true })
}
