// Real host and sandbox with a synthetic modern downstream server. Run npm run build first.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { watchTask, waitForTask, watchFailures, commandStatusReader } from '../demo/command-watch.mjs'
import { createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const MAIN = path.join(ROOT, 'dist', 'host', 'main.js')
const FIXTURE = path.join(ROOT, 'bench', 'task-input-server.mjs')
const COMMANDS = path.join(ROOT, 'bench', 'background-command-server.mjs')
const ID = 'io.modelcontextprotocol/tasks'
const CAP = 'io.modelcontextprotocol/clientCapabilities'
const capabilities = { extensions: { [ID]: {} }, elicitation: { form: {} } }
const CODE =
  'const p = await call("mcp__bench__prepare", {}); return await call("mcp__bench__finish", {receipt: p.receipt})'
const input = key => ({ [key]: { action: 'accept', content: { color: 'blue' } } })
const noTasks = { meta: { [CAP]: { elicitation: { form: {} } } } }

const start = (t, { flag = true, ask = false, background = false, denyReader = false } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-mcp-tasks-'))
  const config = path.join(home, 'config.json')
  const calls = path.join(home, 'calls.jsonl')
  fs.writeFileSync(calls, '')
  const setPolicy = action =>
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: { bench: { command: process.execPath, args: background ? [COMMANDS, home] : [FIXTURE, calls] } },
        policy: [
          ...(denyReader ? [{ match: 'mcp__bench__read_command_output', action: 'deny' }] : []),
          { match: 'mcp__bench__*', action },
        ],
      }),
    )
  setPolicy(ask ? 'ask' : 'allow')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TOOLSCRIPT_')))
  const child = spawn(process.execPath, [MAIN, '--config', config], {
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      TOOLSCRIPT_PROTOCOL: 'auto',
      TOOLSCRIPT_SHARE: '0',
      TOOLSCRIPT_TASKS: flag ? '1' : '0',
      ...(background ? { TOOLSCRIPT_BACKGROUND_SERVER: 'bench' } : { TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench' }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdin.on('error', () => {})
  const transport = streamTransport(child.stdout, child.stdin)
  let stderr = ''
  child.stderr.on('data', data => (stderr += String(data)))
  const exit = once(child, 'exit')
  const client = createClient(transport, { capabilities })
  t.after(async () => {
    client.close()
    try {
      await within(exit, 4000, 'host exit')
    } catch {
      child.kill()
      await exit
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const request = async (method, params, opts) => {
    const answer = await client.request(method, params, opts)
    assert.equal(answer.error, undefined, JSON.stringify(answer.error) + '\n' + stderr)
    return answer.result
  }
  return {
    client,
    home,
    setPolicy,
    request,
    events: () =>
      fs
        .readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line).event),
    run: (opts, params) => request('tools/call', { name: 'run_code', arguments: { code: CODE }, ...params }, opts),
    poll: async taskId => {
      for (let n = 0; n < 30; n++) {
        const result = await request('tasks/get', { taskId })
        if (result.status !== 'working') return result
        await delay(result.pollIntervalMs)
      }
      assert.fail('task still working')
    },
  }
}

const pending = async (host, params) => {
  const handle = await host.run(undefined, params)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  const task = await host.poll(handle.taskId)
  assert.equal(task.status, 'input_required')
  assert.equal(task.resultType, 'complete')
  assert.equal(task.pollIntervalMs, 20)
  const [[key, request]] = Object.entries(task.inputRequests)
  assert.equal(request.method, 'elicitation/create')
  assert.equal(request.params.requestedSchema.properties.color.type, 'string')
  return { taskId: handle.taskId, key }
}

test('promotes a live run, polls one stable question, and consumes duplicate answers once', async t => {
  const host = start(t)
  assert.deepEqual((await host.request('server/discover')).capabilities.extensions[ID], {})
  const { taskId, key } = await pending(host)
  assert.deepEqual(host.events(), ['prepare', 'ask'])
  const again = await host.poll(taskId)
  assert.deepEqual(Object.keys(again.inputRequests), [key])
  assert.ok(again.pollIntervalMs >= 250)
  assert.equal((await host.client.request('tasks/get', { taskId }, noTasks)).error.code, -32021)
  assert.equal((await host.client.request('tasks/get', { taskId: 'unknown' })).error.code, -32602)
  assert.deepEqual(
    await host.request('tasks/update', { taskId, inputResponses: input('unknown') }).then(a => a.resultType),
    'complete',
  )
  assert.equal((await host.poll(taskId)).status, 'input_required')
  const bad = await host.client.request('tasks/update', { taskId, inputResponses: { [key]: { action: 'accept' } } })
  assert.equal(bad.error.code, -32602)
  assert.equal((await host.poll(taskId)).status, 'input_required')
  await Promise.all([1, 2].map(() => host.request('tasks/update', { taskId, inputResponses: input(key) })))
  const complete = await host.poll(taskId)
  assert.equal(complete.status, 'completed')
  assert.equal(complete.result.isError, false)
  assert.deepEqual(host.events(), ['prepare', 'ask', 'commit'])
  assert.match(complete.result.content[0].text, /blue/)
})

test('relays a declined form once', async t => {
  const host = start(t)
  await host.request('server/discover')
  const { taskId, key } = await pending(host)
  await host.request('tasks/update', { taskId, inputResponses: { [key]: { action: 'decline' } } })
  assert.equal((await host.poll(taskId)).status, 'completed')
  assert.deepEqual(host.events(), ['prepare', 'ask', 'decline'])
})

test('cancels a paused task without retrying the nested tool', async t => {
  const host = start(t)
  await host.request('server/discover')
  const { taskId, key } = await pending(host)
  await host.request('tasks/cancel', { taskId })
  await host.request('tasks/update', { taskId, inputResponses: input(key) })
  assert.equal((await host.poll(taskId)).status, 'cancelled')
  assert.deepEqual(host.events(), ['prepare', 'ask'])
})

test('keeps the pre-run approval and starts no effect before acceptance', async t => {
  const host = start(t, { ask: true })
  await host.request('server/discover')
  const approval = await host.run()
  assert.equal(approval.resultType, 'input_required')
  assert.deepEqual(host.events(), [])
  await pending(host, { requestState: approval.requestState, inputResponses: { approve: { action: 'accept' } } })
  assert.deepEqual(host.events(), ['prepare', 'ask'])
})

test('keeps modern clients without Tasks and modern hosts without the flag on the refusal path', async t => {
  const withFlag = start(t)
  await withFlag.request('server/discover')
  const withoutCapability = await withFlag.run(noTasks)
  assert.equal(withoutCapability.resultType, 'complete')
  assert.match(withoutCapability.content[0].text, /input/)
  const withoutFlag = start(t, { flag: false })
  assert.equal((await withoutFlag.request('server/discover')).capabilities.extensions?.[ID], undefined)
  assert.equal((await withoutFlag.run()).resultType, 'complete')
  assert.deepEqual(withoutFlag.events(), ['prepare', 'ask'])
})

test('does not resume after the policy changes while a task is paused', async t => {
  const host = start(t)
  await host.request('server/discover')
  const { taskId, key } = await pending(host)
  host.setPolicy('deny')
  await host.request('tasks/update', { taskId, inputResponses: input(key) })
  const finished = await host.poll(taskId)
  assert.equal(finished.status, 'completed')
  assert.equal(finished.result.isError, true)
  assert.deepEqual(host.events(), ['prepare', 'ask'])
})

test('does not send a form to a modern Tasks client that can only show URLs', async t => {
  const host = start(t)
  await host.request('server/discover')
  const reply = await host.run({ meta: { [CAP]: { ...capabilities, elicitation: { url: {} } } } })
  assert.equal(reply.resultType, 'complete')
  assert.deepEqual(host.events(), ['prepare', 'ask'])
})

test('does not advertise or expose Tasks on the legacy connection', async t => {
  const host = start(t)
  const opening = await host.client.legacyOpen()
  assert.equal(opening.result.capabilities.extensions?.[ID], undefined)
  const unavailable = await host.client.legacyRequest('tasks/get', { taskId: 'unknown' })
  assert.equal(unavailable.error.code, -32601)
})

const commandClient = { meta: { [CAP]: { extensions: { [ID]: {} } } } }
const run = (host, code) => host.request('tools/call', { name: 'run_code', arguments: { code } }, commandClient)

async function until(check, label) {
  const deadline = Date.now() + 5000
  while (!(await check())) {
    assert.ok(Date.now() < deadline, label)
    await delay(20)
  }
}
function processOwner(t, dir) {
  const child = spawn(process.execPath, [COMMANDS, dir], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  const transport = streamTransport(child.stdout, child.stdin)
  const client = createClient(transport, { capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } } })
  t.after(async () => {
    client.close()
    await within(exited, 4000, 'event source exit')
  })
  return async (method, params) => {
    const reply = await client.request(method, params)
    assert.equal(reply.error, undefined, JSON.stringify(reply))
    return reply.result
  }
}

test('a real background exit reaches the caller once and working polls never wake its model', async t => {
  const host = start(t, { background: true })
  await host.request('server/discover')
  const handle = await run(host, 'return await call("mcp__bench__start_command", {exitCode: 23})')
  assert.equal(handle.resultType, 'task')
  assert.equal(handle.status, 'working')
  const [out] = fs.readdirSync(host.home).filter(f => f.endsWith('.log') && /^[a-f0-9-]{36}\.log$/.test(f))
  await until(
    () => fs.readFileSync(path.join(host.home, out), 'utf8').includes('PASS'),
    'child wrote preliminary output',
  )
  const modelDeliveries = []
  const check = watchTask(host.request, handle.taskId, result => modelDeliveries.push(result))
  for (let i = 0; i < 3; i++) assert.equal((await check()).status, 'working')
  assert.deepEqual(modelDeliveries, [])
  fs.writeFileSync(path.join(host.home, out.replace('.log', '.release')), '')
  const terminal = await waitForTask(check, AbortSignal.timeout(10000))
  await Promise.all([check(), check()])
  assert.deepEqual(modelDeliveries, [terminal])
  assert.equal(terminal.status, 'completed') // tools/call completed with a tool error.
  assert.equal(terminal.result.isError, true)
  const text = terminal.result.content.map(block => block.text).join('\n')
  assert.equal(text.match(/Background command exited with status 23/g)?.length, 1, text)
  assert.equal(host.client.messages.filter(m => m.method === 'sampling/createMessage').length, 0)
  t.diagnostic(
    '3 confirmed working polls, 0 model callbacks while waiting, 1 terminal callback, exit 23, 2 repeated terminal reads',
  )
})

test('Events observes an external failure, verifies it through ToolScript and deduplicates a wire replay', async t => {
  const host = start(t, { background: true })
  await host.request('server/discover')
  const external = processOwner(t, host.home)
  const reports = []
  let lookups = 0
  let replayCursor
  const watch = await watchFailures(
    (method, params) =>
      external(
        method,
        method === 'events/poll' && replayCursor !== undefined ? { ...params, cursor: replayCursor } : params,
      ),
    commandStatusReader(async (method, params) => {
      lookups++
      return host.request(method, params, commandClient)
    }, 'bench'),
    report => reports.push(report),
  )
  const { cursor } = await watch()
  async function externalCommand(exitCode) {
    const receipt = await external('tools/call', { name: 'start_command', arguments: { exitCode } })
    return receipt.structuredContent.backgroundOutputPath.slice(0, -4)
  }
  const passed = await externalCommand(0)
  fs.writeFileSync(path.join(host.home, passed + '.release'), '')
  await until(() => fs.existsSync(path.join(host.home, passed + '.json')), 'external command succeeded')
  const failed = await externalCommand(23)
  await watch()
  assert.deepEqual(reports, [])
  assert.equal(lookups, 0)
  fs.writeFileSync(path.join(host.home, failed + '.release'), '')
  await until(async () => {
    await watch()
    return reports.length > 0
  }, 'failure event reached the observer')
  replayCursor = cursor
  const replay = await external('events/poll', { name: 'command.failed', arguments: {}, cursor })
  assert.deepEqual(
    replay.events.map(event => event.eventId),
    [failed],
  )
  await Promise.all([watch(), watch()])
  assert.deepEqual(reports, [{ jobId: failed, exitCode: 23 }])
  assert.equal(lookups, 1)
  assert.equal(host.client.messages.filter(m => m.method === 'sampling/createMessage').length, 0)
  t.diagnostic(
    'external success and idle polls: 0 reports; failure plus replay: 1 ToolScript lookup, 1 report, exit 23',
  )
})

test('the background reader needs its own policy permission', async t => {
  const host = start(t, { background: true, denyReader: true })
  await host.request('server/discover')
  const handle = await run(host, 'return await call("mcp__bench__start_command", {exitCode: 23})')
  assert.equal(handle.resultType, 'task')
  const result = await host.poll(handle.taskId)
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /read_command_output/)
  assert.doesNotMatch(result.result.content[0].text, /exited with status/)
})
