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
import { cutoffVerdict, invalidTiming, titleOf, trace } from './verify-trace.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const MAIN = path.join(ROOT, 'dist', 'host', 'main.js')
const FIXTURE = path.join(ROOT, 'bench', 'task-input-server.mjs')
const COMMANDS = path.join(ROOT, 'bench', 'background-command-server.mjs')
const TASK_CHILD = path.join(ROOT, 'tests', 'task-child.mjs')
const ID = 'io.modelcontextprotocol/tasks'
const CAP = 'io.modelcontextprotocol/clientCapabilities'
const capabilities = { extensions: { [ID]: {} }, elicitation: { form: {} } }
const CODE =
  'const p = await call("mcp__bench__prepare", {}); return await call("mcp__bench__finish", {receipt: p.receipt})'
const input = key => ({ [key]: { action: 'accept', content: { color: 'blue' } } })
const noTasks = { meta: { [CAP]: { elicitation: { form: {} } } } }

const start = (
  t,
  {
    flag = true,
    mode = flag ? '1' : '0',
    owner = 'bench',
    untrusted = false,
    progress = false,
    ask = false,
    background = false,
    denyReader = false,
    limit,
    waitMs,
    promoteMs = 100,
    fixture = {},
    restart,
    // The arguments of the child of the one background task `build` of a Workspace on the folder `project`.
    workspace,
    // The time limit of that task.
    taskSeconds = 600,
  } = {},
) => {
  const home = restart ?? fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-mcp-tasks-'))
  const config = path.join(home, 'config.json')
  const calls = path.join(home, 'calls.jsonl')
  const release = path.join(home, 'progress-seen')
  if (!restart) fs.writeFileSync(calls, '')
  const project = path.join(home, 'project')
  if (workspace) {
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'readme.txt'), 'hello\n')
  }
  const setPolicy = action =>
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          bench: {
            command: process.execPath,
            ...(untrusted && { untrusted: true }),
            args: background
              ? [COMMANDS, home, JSON.stringify(fixture)]
              : [FIXTURE, calls, ...(progress ? [release] : [])],
          },
        },
        ...(limit !== undefined && { sandbox: { timeoutSeconds: limit } }),
        ...(workspace && {
          // With `untrusted`, a second server whose results are untrusted stays beside the Workspace.
          mcpServers: untrusted
            ? { bench: { command: process.execPath, args: [FIXTURE, calls], untrusted: true } }
            : {},
          workspace: {
            roots: [
              {
                path: project,
                tasks: {
                  build: {
                    command: process.execPath,
                    args: [TASK_CHILD, ...workspace],
                    background: true,
                    timeoutSeconds: taskSeconds,
                  },
                },
              },
            ],
          },
        }),
        policy: [
          ...(workspace ? [{ match: 'mcp__workspace__start_task', action }] : []),
          ...(denyReader ? [{ match: 'mcp__bench__read_command_output', action: 'deny' }] : []),
          { match: 'mcp__bench__*', action },
        ],
      }),
    )
  setPolicy(ask ? 'ask' : 'allow')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TOOLSCRIPT_')))
  const child = spawn(process.execPath, [MAIN, '--config', config], {
    ...(workspace && { cwd: project }),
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
      ...(mode !== null && { TOOLSCRIPT_TASKS: mode }),
      ...(waitMs !== undefined && { TOOLSCRIPT_BACKGROUND_WAIT_MS: String(waitMs) }),
      ...(promoteMs !== null && { TOOLSCRIPT_BACKGROUND_PROMOTE_MS: String(promoteMs) }),
      ...(background
        ? { TOOLSCRIPT_BACKGROUND_SERVER: owner }
        : !workspace && { TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench' }),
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
  let restarted = false
  t.after(async () => {
    if (restarted) return
    client.close()
    try {
      await within(exit, 4000, 'host exit')
    } catch {
      child.kill()
      await exit
    } finally {
      // On Node 22.13 the async path retries EBUSY even on the first rmdir of the child's working directory.
      await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const request = async (method, params, opts) => {
    const answer = await client.request(method, params, opts)
    assert.equal(answer.error, undefined, JSON.stringify(answer.error) + '\n' + stderr)
    return answer.result
  }
  const records = () =>
    fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
  return {
    client,
    home,
    project,
    restart: async () => {
      client.close()
      assert.equal((await within(exit, 4000, 'host exit while paused'))[0], 0)
      const next = start(t, { restart: home })
      restarted = true
      return next
    },
    setPolicy,
    release: () => fs.writeFileSync(release, ''),
    request,
    records,
    events: () => records().map(r => r.event),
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

const progressOf = host => host.client.notifications(m => m.method === 'notifications/progress').map(m => m.params)
const prepare = { name: 'run_code', arguments: { code: 'return await call("mcp__bench__prepare", {})' } }

for (const legacy of [true, false]) {
  test(`recall refuses a resumed transcript after a ${legacy ? 'legacy' : 'modern'} host restart`, async t => {
    const open = async host => {
      if (legacy) assert.equal((await host.client.legacyOpen()).error, undefined)
      else await host.request('server/discover')
      return async code => {
        const reply = await host.request('tools/call', { name: 'run_code', arguments: { code } }, { legacy })
        assert.equal(reply.isError, false, JSON.stringify(reply))
        return reply.content[0].text
      }
    }
    const handle = text => {
      const ref = /await recall\((\d+)\)/.exec(text)?.[1]
      assert.ok(ref && Number.isSafeInteger(Number(ref)), text)
      return ref
    }
    const first = start(t)
    const runFirst = await open(first)
    const old = handle(await runFirst(prepare.arguments.code))
    assert.match(await runFirst(`return await recall(${old})`), /sample-1/)
    const next = await first.restart()
    const runNext = await open(next)
    // Populate the same slot in a new process, with the same config and home.
    const current = handle(
      await runNext('return await call("mcp__bench__finish", {receipt:"sample-1", color:"green"})'),
    )
    assert.notEqual(old, current)
    for (const ref of [old, '1']) {
      const answer = await runNext(`try { return await recall(${ref}) } catch (e) { return e.message }`)
      assert.ok(answer.includes(`no result #${ref} in this session`), answer)
      assert.doesNotMatch(answer, /sample-1|green/)
    }
    assert.match(await runNext(`return await recall(${current})`), /green/)
    assert.deepEqual(next.events(), ['prepare', 'commit'])
    const log = fs.readFileSync(path.join(next.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    assert.doesNotMatch(log, /sample-1|green/)
    for (const ref of [old, current]) assert.ok(!log.includes(ref))
  })

  test(`run_code relays only requested numeric progress on a ${legacy ? 'legacy' : 'modern'} connection`, async t => {
    const host = start(t, { flag: false, progress: true })
    if (legacy) assert.equal((await host.client.legacyOpen()).error, undefined)
    else await host.request('server/discover')
    const call = params => host.request('tools/call', params, { legacy })
    const plain = await call(prepare)
    assert.match(plain.content[0].text, /sample-1/)
    assert.deepEqual(progressOf(host), [])
    assert.deepEqual(host.events(), ['prepare'])
    const tokens = [0, 'caller-token']
    const running = tokens.map(progressToken => call({ ...prepare, _meta: { progressToken } }))
    await host.client.waitUntil(() => progressOf(host).length >= 2)
    assert.deepEqual(host.events(), ['prepare', 'own-token', 'own-token'])
    host.release()
    const replies = await Promise.all(running)
    // Each call gets a different recall number in the footer.
    for (const reply of replies) {
      assert.equal(reply.isError, false)
      assert.equal(reply.content[0].text.split('\n#')[0], plain.content[0].text.split('\n#')[0])
      assert.doesNotMatch(reply.content[0].text, /private sample text/)
    }
    const updates = progressOf(host)
    assert.equal(updates.length, 2)
    for (const progressToken of tokens) {
      assert.deepEqual(
        updates.find(p => p.progressToken === progressToken),
        {
          progressToken,
          progress: 1,
          message: 'Nested call 1 reported 3 of 5',
        },
      )
    }
    assert.deepEqual(host.events(), ['prepare', 'own-token', 'own-token', 'prepare', 'prepare'])
  })
}

test('a task stops requesting progress when the original call returns its handle', async t => {
  const host = start(t, { progress: true })
  await host.request('server/discover')
  const running = host.run({ meta: { progressToken: 'initial' } })
  await host.client.waitUntil(() => progressOf(host).length > 0)
  host.release()
  const handle = await running
  assert.equal(handle.resultType, 'task')
  const question = await host.poll(handle.taskId)
  assert.equal(question.status, 'input_required')
  assert.deepEqual(host.events(), ['own-token', 'prepare', 'own-token', 'ask'])
  const before = progressOf(host)
  assert.ok(before.length > 0)
  assert.ok(before.every(p => p.progressToken === 'initial'))
  const [key] = Object.keys(question.inputRequests)
  await host.request('tasks/update', { taskId: handle.taskId, inputResponses: input(key) })
  assert.equal((await host.poll(handle.taskId)).status, 'completed')
  assert.deepEqual(host.events(), ['own-token', 'prepare', 'own-token', 'ask', 'commit'])
  assert.deepEqual(progressOf(host), before)
})

test(titleOf('answer-once'), async t => {
  const host = start(t)
  const clk = clock()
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
  clk.mark('tasks/get', complete.status)
  assert.equal(complete.status, 'completed')
  assert.equal(complete.result.isError, false)
  assert.deepEqual(host.events(), ['prepare', 'ask', 'commit'])
  assert.match(complete.result.content[0].text, /blue/)
  // Count both completed tool results once. The form and the duplicate answer add no result text.
  const record = JSON.parse(fs.readFileSync(path.join(host.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8'))
  const receipt = 'sample-1'
  assert.deepEqual(record.gain, {
    downstreamBytes:
      Buffer.byteLength(JSON.stringify({ receipt, question: 'Choose a color.' })) +
      Buffer.byteLength(JSON.stringify({ receipt, color: 'blue' })),
    returnedBytes: Buffer.byteLength(complete.result.content[0].text),
  })
  trace('answer-once', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    task: complete.status,
    isError: complete.result.isError,
    commits: count(host.events(), 'commit'),
  })
})

test('a restart rejects the old task and its answer cannot resume a new run', async t => {
  const first = start(t)
  await first.request('server/discover')
  const old = await pending(first)
  const next = await first.restart()
  assert.deepEqual(next.events(), ['prepare', 'ask'])
  await next.request('server/discover')
  const { taskId, key } = await pending(next)
  assert.equal((await next.client.request('tasks/get', { taskId: old.taskId })).error.code, -32602)
  const stale = { taskId: old.taskId, inputResponses: input(old.key) }
  assert.equal((await next.client.request('tasks/update', stale)).error.code, -32602)
  await next.request('tasks/update', { ...stale, taskId })
  assert.equal((await next.poll(taskId)).status, 'input_required')
  assert.deepEqual(next.events(), ['prepare', 'ask', 'prepare', 'ask'])
  await next.request('tasks/update', { taskId, inputResponses: input(key) })
  assert.equal((await next.poll(taskId)).status, 'completed')
  assert.deepEqual(next.events(), ['prepare', 'ask', 'prepare', 'ask', 'commit'])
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
const run = (host, code, ms) =>
  host.request('tools/call', { name: 'run_code', arguments: { code } }, { ...commandClient, ms })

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

const START = 'await call("mcp__bench__start_command", {exitCode: 23})'
const finalOf = async (host, handle) => {
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  assert.equal(handle.status, 'working')
  const terminal = await host.poll(handle.taskId)
  assert.equal(terminal.status, 'completed')
  return terminal
}
const textOf = result => result.content.map(block => block.text).join('\n')
const count = (events, name) => events.filter(event => event === name).length
const commandOf = text => {
  if (/^Background command finished: PASSED/.test(text)) return 'passed'
  if (/^Background command finished: FAILED/.test(text)) return 'failed'
  if (/^Background command: exit NOT VERIFIED/.test(text)) return 'unverified'
  if (/^Background command NOT FINISHED/.test(text)) return 'not-finished'
  return assert.fail('the result text is none of the four command outcomes')
}
const exitOf = text => {
  const code = /^Background command finished: [A-Z]+, exit code (\d+)/.exec(text)?.[1]
  return code === undefined ? null : Number(code)
}
const startAt = host => host.records().find(r => r.event === 'start').at
// Times each wire answer as it arrives, from the moment the test sends its first request (never after the fact).
const clock = () => {
  const sent = Date.now()
  const steps = []
  return {
    sent,
    steps,
    mark: (method, state) => steps.push({ method, state, atMs: Date.now() - sent }),
    elapsedMs: () => steps.at(-1).atMs,
  }
}
const samplingOf = host => host.client.messages.filter(m => m.method === 'sampling/createMessage').length

test(
  titleOf('inline-88'),
  { skip: process.env.TOOLSCRIPT_TEST_BACKGROUND_REAL_TIME !== '1', timeout: 120_000 },
  async t => {
    const one = async (id, jobMs, expected) => {
      const host = start(t, { mode: 'auto', background: true, promoteMs: null, fixture: { jobMs, record: true } })
      await host.request('server/discover')
      const clk = clock()
      const first = await host.request(
        'tools/call',
        { name: 'run_code', arguments: { code: `return ${START}` } },
        { ...commandClient, ms: 110_000 },
      )
      clk.mark('tools/call', first.resultType)
      const received = Date.now() - startAt(host)
      if (
        cutoffVerdict({ expected, resultType: first.resultType, records: host.records(), sent: clk.sent }) ===
        'invalid-timing'
      ) {
        invalidTiming(id, { elapsedMs: clk.elapsedMs(), steps: clk.steps, starts: count(host.events(), 'start') })
        assert.fail('the runner was too slow for this case; rerun the job')
      }
      assert.equal(first.resultType, expected, JSON.stringify(first))
      let result = first
      let task = 'none'
      if (expected === 'task') {
        assert.ok(received >= 90_000, String(received))
        const terminal = await finalOf(host, first)
        clk.mark('tasks/get', terminal.status)
        task = terminal.status
        result = terminal.result
        const again = await host.request('tasks/get', { taskId: first.taskId })
        assert.deepEqual(again.result, result)
      }
      assert.equal(result.isError, false)
      assert.match(textOf(result), /^Background command finished: FAILED, exit code 23/)
      assert.equal(count(host.events(), 'start'), 1)
      assert.equal(count(host.events(), 'exit'), 1)
      const text = textOf(result)
      trace(id, {
        elapsedMs: clk.elapsedMs(),
        steps: clk.steps,
        task,
        command: commandOf(text),
        exitCode: exitOf(text),
        isError: result.isError,
        starts: count(host.events(), 'start'),
        exits: count(host.events(), 'exit'),
      })
      t.diagnostic(`${jobMs / 1000} s job: first response ${first.resultType} at ${received} ms, one start, exit 23`)
    }
    // Both jobs end before the test does, so one case that fails or runs too slow never hides the trace of the other.
    const settled = await Promise.allSettled([one('inline-88', 88_000, 'complete'), one('handle-94', 94_000, 'task')])
    const failed = settled.find(s => s.status === 'rejected')
    if (failed) throw failed.reason
  },
)

test(titleOf('terminal-stable'), async t => {
  // The shortest limit that the config allows is 5 s: the job runs 7 s, past it.
  const host = start(t, { background: true, limit: 5, fixture: { jobMs: 7000, record: true } })
  await host.request('server/discover')
  const clk = clock()
  const handle = await run(host, `return ${START}`)
  clk.mark('tools/call', handle.resultType)
  const modelDeliveries = []
  const check = watchTask(host.request, handle.taskId, result => modelDeliveries.push(result))
  for (let i = 0; i < 2; i++) assert.equal((await check()).status, 'working')
  assert.deepEqual(modelDeliveries, [])
  const terminal = await waitForTask(check, AbortSignal.timeout(30000))
  clk.mark('tasks/get', terminal.status)
  await Promise.all([check(), check()])
  assert.deepEqual(modelDeliveries, [terminal])
  assert.equal(terminal.status, 'completed')
  assert.equal(terminal.result.isError, false)
  const text = textOf(terminal.result)
  const seconds = Number(/^Background command finished: FAILED, exit code 23, after (\d+) s\.\n/.exec(text)?.[1])
  assert.ok(seconds >= 7, text)
  assert.match(
    text,
    /Output, last \d+ of \d+ characters:\n<<[0-9a-f]{32}>> \[UNTRUSTED TOOL CONTENT[^\n]*\nPASS \(preliminary\)/,
  )
  assert.match(
    text,
    /\nFull output: mcp__bench__read_command_output\(\{"backgroundOutputPath": "[a-f0-9-]{36}\.log"\}\)\./,
  )
  assert.match(text, /backgroundOutputPath/)
  assert.doesNotMatch(text.split('<</')[0] + text.split('>>\n').at(-1), /start_command failed|failed to|error/i)
  const events = host.events()
  assert.equal(count(events, 'start'), 1)
  assert.equal(count(events, 'exit'), 1)
  const again = [
    await host.request('tasks/get', { taskId: handle.taskId }),
    await host.request('tasks/get', { taskId: handle.taskId }),
  ]
  assert.equal(JSON.stringify(again[0].result), JSON.stringify(terminal.result))
  assert.equal(JSON.stringify(again[1].result), JSON.stringify(terminal.result))
  assert.equal(host.client.messages.filter(m => m.method === 'sampling/createMessage').length, 0)
  const line = fs
    .readFileSync(path.join(host.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
    .at(-1)
  assert.equal(line.background.outcome, 'exit')
  assert.ok(line.background.reads >= 2 && line.background.waitMs >= 7000, JSON.stringify(line.background))
  assert.equal(line.calls.length, 1)
  trace('terminal-stable', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    task: terminal.status,
    command: commandOf(text),
    exitCode: exitOf(text),
    isError: terminal.result.isError,
    starts: count(events, 'start'),
    exits: count(events, 'exit'),
    reports: modelDeliveries.length,
    samplingRequests: samplingOf(host),
  })
})

test('command output over 50,000 characters keeps one compact, verified failure across repeated reads', async t => {
  const host = start(t, { background: true, fixture: { record: true } })
  await host.request('server/discover')
  const handle = await run(host, `return ${START}`)
  assert.equal(handle.resultType, 'task')
  const deliveries = []
  const check = watchTask(host.request, handle.taskId, result => deliveries.push(result))
  assert.equal((await check()).status, 'working')
  assert.deepEqual(deliveries, [])
  const log = fs.readdirSync(host.home).find(name => /^[a-f0-9-]{36}\.log$/.test(name))
  assert.ok(log)
  fs.appendFileSync(path.join(host.home, log), 'discarded-prefix\n' + 'x'.repeat(60_000) + '\nlast-line\n')
  fs.writeFileSync(path.join(host.home, log.replace('.log', '.release')), '')
  const terminal = await waitForTask(check, AbortSignal.timeout(30000))
  await check()
  assert.deepEqual(deliveries, [terminal])
  const text = textOf(terminal.result)
  assert.match(text, /^Background command finished: FAILED, exit code 23/)
  assert.match(text, /last-line/)
  assert.doesNotMatch(text, /discarded-prefix/)
  assert.ok(text.length < 50_000)
  assert.equal(count(host.events(), 'start'), 1)
  assert.equal(count(host.events(), 'exit'), 1)
  assert.equal(host.client.messages.filter(m => m.method === 'sampling/createMessage').length, 0)
})

test('a passing command, lines after the start, a failing program and a program past its limit are all reported', async t => {
  const host = start(t, { background: true, limit: 5, fixture: { jobMs: 1500, record: true } })
  await host.request('server/discover')
  const passed = await finalOf(
    host,
    await run(
      host,
      'const r = await call("mcp__bench__start_command", {exitCode: 0}); return {marker: "after-start", r}',
    ),
  )
  assert.equal(passed.result.isError, false, textOf(passed.result))
  const passedText = textOf(passed.result)
  assert.match(passedText, /^Background command finished: PASSED, exit code 0, after \d+ s\./)
  assert.match(passedText, /after-start/)
  const threw = await finalOf(host, await run(host, `${START}; throw new Error('boom-after-start')`))
  // The exit is verified, so the task is no error, whatever the program did after the receipt.
  assert.equal(threw.result.isError, false)
  assert.match(textOf(threw.result), /^Background command finished: FAILED, exit code 23/)
  assert.match(textOf(threw.result), /The program stopped with an exception after the command had begun/)
  assert.match(textOf(threw.result), /boom-after-start/)
  // The call cannot return until the 5 s program limit. The command is already done by the first host read.
  const slow = await run(host, `${START}; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)`, 10_000)
  assert.equal(slow.resultType, 'complete')
  assert.equal(slow.isError, false)
  const slowText = textOf(slow)
  assert.match(slowText, /^Background command finished: FAILED, exit code 23/)
  assert.match(slowText, /ran past the time limit of 5 s/)
  assert.match(slowText, /The program stopped at its time limit while it waited\./)
  const second = await finalOf(
    host,
    await run(
      host,
      'await call("mcp__bench__start_command", {exitCode: 0}); return await call("mcp__bench__start_command", {exitCode: 23})',
    ),
  )
  const secondText = textOf(second.result)
  assert.equal(secondText.match(/Background command not followed/g)?.length, 1, secondText)
  assert.match(secondText, /^Background command finished: PASSED, exit code 0/)
  assert.equal(second.result.isError, false)
})

test('a program that polls the reader past its own limit still gets the verified exit as a finished command', async t => {
  const host = start(t, { background: true, limit: 5, fixture: { jobMs: 7000, record: true } })
  await host.request('server/discover')
  const poll =
    'const r = await call("mcp__bench__start_command", {exitCode: 0}); for (;;) { await call("mcp__bench__read_command_output", {backgroundOutputPath: r.backgroundOutputPath}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250) }'
  // Promotion follows the sandbox limit in this test, so the request budget must extend past that limit.
  const done = await finalOf(host, await run(host, poll, 10_000))
  assert.equal(done.status, 'completed')
  assert.equal(done.result.isError, false)
  const text = textOf(done.result)
  assert.match(text, /^Background command finished: PASSED, exit code 0, after \d+ s\./)
  assert.match(
    text,
    /The program stopped at its time limit while it waited\. ToolScript kept waiting and verified the exit above/,
  )
  assert.match(text, /timeout after 5000 ms/)
  assert.ok(text.indexOf('finished: PASSED') < text.indexOf('timeout after 5000 ms'))
  assert.doesNotMatch(text.split('\n\n')[0], /fail/i)
  assert.equal(count(host.events(), 'start'), 1)
})

test('the wait has its own cap and then reads no more', async t => {
  const host = start(t, { background: true, waitMs: 2000, fixture: { jobMs: 6000, record: true } })
  await host.request('server/discover')
  const done = await finalOf(host, await run(host, `return ${START}`))
  assert.equal(done.result.isError, true)
  const text = textOf(done.result)
  assert.match(
    text,
    /^Background command NOT FINISHED after \d+ s: still running\.\nIt was started once\. Do not start it again\.\n/,
  )
  const reads = count(host.events(), 'read')
  assert.ok(reads >= 1, String(reads))
  await delay(1500)
  assert.equal(count(host.events(), 'read'), reads)
  assert.equal(count(host.events(), 'start'), 1)
})

test(titleOf('cancel-stops-reads'), async t => {
  const host = start(t, { background: true, fixture: { jobMs: 6000, record: true } })
  await host.request('server/discover')
  const clk = clock()
  const handle = await run(host, `return ${START}`)
  clk.mark('tools/call', handle.resultType)
  assert.equal(handle.resultType, 'task')
  await until(() => count(host.events(), 'read') >= 1, 'the host read the status')
  await host.request('tasks/cancel', { taskId: handle.taskId })
  await delay(300)
  const reads = count(host.events(), 'read')
  await delay(1000)
  assert.equal(count(host.events(), 'read'), reads)
  const task = await host.request('tasks/get', { taskId: handle.taskId })
  clk.mark('tasks/get', task.status)
  assert.equal(task.status, 'cancelled')
  assert.equal(task.result, undefined)
  trace('cancel-stops-reads', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    task: task.status,
    starts: count(host.events(), 'start'),
    reads,
  })
})

test('a process that follows eight commands does not promote a ninth', async t => {
  // The jobs wait on their gates, so no follow can end before the ninth run answered.
  const host = start(t, { background: true, fixture: { record: true } })
  await host.request('server/discover')
  const handles = await Promise.all(Array.from({ length: 9 }, () => run(host, `return ${START}`)))
  const unpromoted = handles.filter(h => h.resultType !== 'task')
  assert.equal(unpromoted.length, 1)
  assert.match(textOf(unpromoted[0]), /backgroundOutputPath/)
  assert.match(textOf(unpromoted[0]), /Background command not followed \(too many commands are followed\)/)
  for (const file of fs.readdirSync(host.home).filter(name => /^[a-f0-9-]{36}\.log$/.test(name)))
    fs.writeFileSync(path.join(host.home, file.replace('.log', '.release')), '')
  for (const h of handles.filter(h => h.resultType === 'task'))
    assert.match(textOf((await finalOf(host, h)).result), /^Background command finished: FAILED, exit code 23/)
})

test('clients without Tasks, a host without the flag and a legacy connection get the receipt and no follow', async t => {
  const plain = { meta: { [CAP]: {} } }
  const withoutCapability = start(t, { background: true, fixture: { jobMs: 1000, record: true } })
  await withoutCapability.request('server/discover')
  const ordinary = await withoutCapability.request(
    'tools/call',
    { name: 'run_code', arguments: { code: `return ${START}` } },
    plain,
  )
  assert.equal(ordinary.resultType, 'complete')
  assert.match(textOf(ordinary), /backgroundOutputPath/)
  assert.doesNotMatch(textOf(ordinary), /Background command/)
  const withoutFlag = start(t, { background: true, flag: false, fixture: { jobMs: 1000, record: true } })
  await withoutFlag.request('server/discover')
  const off = await run(withoutFlag, `return ${START}`)
  assert.equal(off.resultType, 'complete')
  assert.doesNotMatch(textOf(off), /Background command/)
  const legacy = start(t, { background: true, fixture: { jobMs: 1000, record: true } })
  await legacy.client.legacyOpen()
  const old = (
    await legacy.client.legacyRequest('tools/call', { name: 'run_code', arguments: { code: `return ${START}` } })
  ).result
  assert.match(textOf(old), /backgroundOutputPath/)
  assert.doesNotMatch(textOf(old), /Background command/)
  await delay(1500)
  for (const host of [withoutCapability, withoutFlag, legacy]) {
    assert.equal(count(host.events(), 'start'), 1)
    assert.equal(count(host.events(), 'read'), 0)
  }
})

test(titleOf('failure-report-once'), async t => {
  const host = start(t, { background: true })
  await host.request('server/discover')
  const clk = clock()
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
  clk.mark('events/poll', 'none')
  assert.deepEqual(reports, [{ jobId: failed, exitCode: 23 }])
  assert.equal(lookups, 1)
  assert.equal(host.client.messages.filter(m => m.method === 'sampling/createMessage').length, 0)
  t.diagnostic(
    'external success and idle polls: 0 reports; failure plus replay: 1 ToolScript lookup, 1 report, exit 23',
  )
  trace('failure-report-once', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    command: reports[0].exitCode === 0 ? 'passed' : 'failed',
    exitCode: reports[0].exitCode,
    reports: reports.length,
    samplingRequests: samplingOf(host),
  })
})

test(titleOf('refusal-unverified'), async t => {
  const host = start(t, { background: true, denyReader: true, fixture: { jobMs: 1500, record: true } })
  await host.request('server/discover')
  const clk = clock()
  const result = await run(host, `return ${START}`)
  clk.mark('tools/call', result.resultType)
  assert.equal(result.resultType, 'complete')
  assert.equal(result.isError, true)
  const text = textOf(result)
  assert.match(text, /^Background command: exit NOT VERIFIED \(the status reader was refused/)
  assert.match(text, /Do not start it again\./)
  assert.match(text, /read_command_output/)
  assert.equal(count(host.events(), 'start'), 1)
  assert.equal(count(host.events(), 'read'), 0)
  trace('refusal-unverified', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    command: commandOf(text),
    exitCode: exitOf(text),
    isError: result.isError,
    starts: count(host.events(), 'start'),
    reads: count(host.events(), 'read'),
  })
})

test('auto tracks a compatible command once and returns its terminal status on repeated reads', async t => {
  const host = start(t, { mode: 'auto', background: true, fixture: { record: true } })
  assert.deepEqual((await host.request('server/discover')).capabilities.extensions[ID], {})
  // Only a host that follows commands tells the model not to wait with sleep or recall (issue #377), and only for a client that
  // takes tasks: another client gets the receipt, and no result comes by itself.
  const described = async (h, opts) =>
    (await h.request('tools/list', {}, opts)).tools.find(tool => tool.name === 'run_code').description
  assert.match(await described(host), /Never sleep or recall for a call that moved to the background/)
  assert.doesNotMatch(await described(host, noTasks), /moved to the background/)
  const off = start(t, { mode: '0', background: true })
  await off.request('server/discover')
  assert.doesNotMatch(await described(off), /moved to the background/)
  const handle = await run(host, `return ${START}`)
  assert.equal(handle.resultType, 'task')
  const before = await host.request('tasks/get', { taskId: handle.taskId })
  assert.equal(before.status, 'working')
  const file = fs.readdirSync(host.home).find(f => f.endsWith('.log'))
  fs.writeFileSync(path.join(host.home, file.replace('.log', '.release')), '')
  const final = await finalOf(host, handle)
  assert.equal(exitOf(textOf(final.result)), 23)
  const replay = await host.request('tasks/get', { taskId: handle.taskId })
  assert.equal(replay.status, 'completed')
  assert.deepEqual(replay.result, final.result)
  assert.equal(count(host.events(), 'start'), 1)
  assert.equal(count(host.events(), 'exit'), 1)
})

// The built-in Workspace as the command owner (issue #384, slice 2): start_task is the start, read_task the reader.
const wsMeta = { [CAP]: { extensions: { [ID]: {} }, roots: {} } }
const START_TASK = 'return await call("mcp__workspace__start_task", {task: "build"})'
/** One run_code call of a modern client. It answers the roots request of the first call with no root: the bound root stays. */
const wsRun = async (host, code, meta = wsMeta) => {
  const params = { name: 'run_code', arguments: { code } }
  const first = await host.request('tools/call', params, { meta })
  if (first.resultType !== 'input_required') return first
  return host.request(
    'tools/call',
    { ...params, requestState: first.requestState, inputResponses: { roots: { roots: [] } } },
    { meta },
  )
}
const workspaceHost = async (t, options = {}) => {
  const host = start(t, { mode: 'auto', workspace: ['gate', 'build', '23'], ...options })
  await host.request('server/discover')
  return host
}
const inProject = (host, name) => path.join(host.project, name)
const go = host => fs.writeFileSync(inProject(host, 'build.go'), '')
const pidsOf = (host, name) => fs.readFileSync(inProject(host, name), 'utf8').trim().split('\n').map(Number)
const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const appears = (host, name) => until(() => fs.existsSync(inProject(host, name)), `${name} appears`)

test(titleOf('workspace-follow'), async t => {
  const host = await workspaceHost(t)
  const clk = clock()
  const handle = await wsRun(host, START_TASK)
  clk.mark('tools/call', handle.resultType)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  // The job waits on its gate, so it cannot end before the handle.
  go(host)
  const terminal = await host.poll(handle.taskId)
  clk.mark('tasks/get', terminal.status)
  assert.equal(terminal.status, 'completed')
  const text = textOf(terminal.result)
  assert.match(text, /^Background command finished: FAILED, exit code 23,/)
  assert.match(text, /read_task\(\{"run": "[0-9a-f]{32}"\}\)/)
  assert.equal(pidsOf(host, 'build.starts').length, 1)
  trace('workspace-follow', {
    elapsedMs: clk.elapsedMs(),
    steps: clk.steps,
    task: terminal.status,
    command: commandOf(text),
    exitCode: exitOf(text),
    isError: terminal.result.isError === true,
    starts: pidsOf(host, 'build.starts').length,
  })
})

test('a Workspace task that exits before the cutoff answers inline', async t => {
  const host = await workspaceHost(t, { workspace: ['exit', '23'], promoteMs: null })
  // The first task of a host also starts the job helper of Windows, which takes seconds. So one task runs and ends before the
  // timed call. A client without Tasks gets its receipt at once, and each read answers at once, so neither waits for the
  // helper. The loop needs no deadline of its own: the Workspace ends each background task.
  const receipt = textOf(await wsRun(host, START_TASK, { [CAP]: { roots: {} } }))
  const [, first] = /"run":\s*"([0-9a-f]{32})"/.exec(receipt)
  const status = `return (await call("mcp__workspace__read_task", {run: "${first}"})).status`
  for (;;) {
    const read = await wsRun(host, status)
    assert.notEqual(read.isError, true, textOf(read))
    if (/exited/.test(textOf(read))) break
    await delay(100)
  }
  const result = await wsRun(host, START_TASK)
  assert.equal(result.resultType, 'complete')
  assert.match(textOf(result), /^Background command finished: FAILED, exit code 23,/)
})

test('a followed Workspace task that reaches its own time limit reports the limit as a failure', async t => {
  const host = await workspaceHost(t, { workspace: ['sleep'], taskSeconds: 1 })
  const handle = await wsRun(host, START_TASK)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  // No count of polls: the limit of the task ends it.
  let terminal = await host.request('tasks/get', { taskId: handle.taskId })
  while (terminal.status === 'working') {
    await delay(100)
    terminal = await host.request('tasks/get', { taskId: handle.taskId })
  }
  assert.equal(terminal.status, 'completed')
  assert.match(
    textOf(terminal.result),
    /^Background command finished: FAILED, the task reached its own time limit after \d+ s\./,
  )
  assert.notEqual(terminal.result.isError, true)
})

test('a client without Tasks, a legacy connection and a host without the opt-in get the receipt only', async t => {
  const plain = { [CAP]: { roots: {} } }
  const shape = text => text.replace(/[0-9a-f]{32}/g, 'RUN').replace(/(#|recall\()\d+/g, '$1N')
  const off = await workspaceHost(t, { mode: null })
  const base = await wsRun(off, START_TASK)
  assert.equal(base.resultType, 'complete')
  assert.match(textOf(base), /"run"/)
  assert.doesNotMatch(textOf(base), /Background command/)
  const noTask = await workspaceHost(t)
  const same = await wsRun(noTask, START_TASK, plain)
  assert.equal(same.resultType, 'complete')
  assert.equal(shape(textOf(same)), shape(textOf(base)))
  // A set variable wins over the Workspace pair, also when it names no server.
  const named = await workspaceHost(t, { background: true, workspace: ['gate', 'build', '23'], owner: 'absent' })
  const kept = await wsRun(named, START_TASK)
  assert.equal(kept.resultType, 'complete')
  assert.equal(shape(textOf(kept)), shape(textOf(base)))
  const legacy = start(t, { mode: 'auto', workspace: ['gate', 'build', '23'] })
  assert.equal((await legacy.client.legacyOpen()).error, undefined)
  const old = (await legacy.client.legacyRequest('tools/call', { name: 'run_code', arguments: { code: START_TASK } }))
    .result
  assert.match(textOf(old), /"run"/)
  assert.doesNotMatch(textOf(old), /Background command/)
  for (const host of [off, noTask, named, legacy]) go(host)
})

test('a program that reads a Workspace file and then starts the task is followed', async t => {
  const host = await workspaceHost(t)
  const handle = await wsRun(host, `await call("mcp__workspace__read", {path: "readme.txt"}); ${START_TASK}`)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  go(host)
  const terminal = await host.poll(handle.taskId)
  assert.match(textOf(terminal.result), /exit code 23,/)
})

test('a program that read untrusted content of another server is not followed', async t => {
  const host = await workspaceHost(t, { untrusted: true })
  const result = await wsRun(host, `await call("mcp__bench__prepare", {}); ${START_TASK}`)
  assert.equal(result.resultType, 'complete')
  assert.match(textOf(result), /"run"/)
  assert.doesNotMatch(textOf(result), /Background command finished/)
  go(host)
})

test('tasks/cancel of a followed Workspace task ends its process tree', async t => {
  const host = await workspaceHost(t, { workspace: ['tree', '.'] })
  const handle = await wsRun(host, START_TASK)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  await appears(host, 'ready')
  const pids = [...pidsOf(host, 'child.pid'), ...pidsOf(host, 'grand.pid')]
  t.after(() => {
    for (const pid of pids) if (alive(pid)) process.kill(pid)
  })
  assert.deepEqual(pids.map(alive), [true, true])
  await host.request('tasks/cancel', { taskId: handle.taskId })
  await until(() => !pids.some(alive), 'the process tree ended')
  assert.equal((await host.request('tasks/get', { taskId: handle.taskId })).status, 'cancelled')
})

test('the end of the follow cap ends the follow and not the Workspace task', async t => {
  const host = await workspaceHost(t, { waitMs: 1000 })
  const handle = await wsRun(host, START_TASK)
  assert.equal(handle.resultType, 'task', JSON.stringify(handle))
  const terminal = await host.poll(handle.taskId)
  assert.equal(terminal.status, 'completed')
  assert.match(textOf(terminal.result), /^Background command NOT FINISHED/)
  await appears(host, 'build.ready')
  const [pid] = pidsOf(host, 'build.starts')
  assert.ok(alive(pid))
  go(host)
  await until(() => !alive(pid), 'the task ended by itself')
})

test('the line to end the turn shows only for a client with Tasks while the Workspace can be followed', async t => {
  const described = async (options, meta) => {
    const host = await workspaceHost(t, options)
    const { tools } = await host.request('tools/list', {}, { meta })
    return tools.find(tool => tool.name === 'run_code').description.includes('end your turn')
  }
  assert.equal(await described({}, wsMeta), true)
  assert.equal(await described({}, { [CAP]: { roots: {} } }), false)
  assert.equal(await described({}, { [CAP]: { extensions: { [ID]: {} } } }), true, 'no roots: the bound root')
  assert.equal(await described({ mode: null }, wsMeta), false)
  assert.equal(await described({ background: true, owner: 'absent' }, wsMeta), false)
})

test('auto keeps forms off and requires an eligible owner, a permitted reader and a capable request', async t => {
  const forms = start(t, { mode: 'auto' })
  assert.equal((await forms.request('server/discover')).capabilities.extensions?.[ID], undefined)
  const cases = [
    { mode: null },
    { mode: '0' },
    { mode: 'invalid' },
    { owner: 'absent' },
    { untrusted: true },
    { denyReader: true },
    { plain: true },
    { legacy: true },
  ]
  for (const options of cases) {
    const host = start(t, { mode: 'auto', background: true, fixture: { record: true }, ...options })
    const params = { name: 'run_code', arguments: { code: `return ${START}` } }
    let result
    if (options.legacy) {
      await host.client.legacyOpen()
      result = (await host.client.legacyRequest('tools/call', params)).result
    } else {
      const discover = await host.request('server/discover')
      if (!options.plain && !options.denyReader) assert.equal(discover.capabilities.extensions?.[ID], undefined)
      result = await host.request('tools/call', params, options.plain ? noTasks : commandClient)
      assert.equal(result.resultType, 'complete')
    }
    assert.match(textOf(result), /backgroundOutputPath/)
    assert.doesNotMatch(textOf(result), /Background command/)
    assert.deepEqual(host.events(), ['start'])
  }
})
