// The free checks of the Tasks POC (issue #91): the raw servers of bench/ over JSON-RPC with no model, and the pure parts of
// bench/tasks-arms.mjs (cells, estimate, row, verdict, transcript). No pty, no Claude Code, no spend.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { numberOf } from '../bench/long-job.mjs'
import {
  ARMS,
  EVENTS,
  TASKS_ID,
  armEnv,
  cellsFor,
  estimateUsd,
  parseTranscript,
  planText,
  platformRefusal,
  rowOf,
  spentUsd,
  toolscriptConfig,
  answeredAt,
  backgroundedIn,
  firstAnswer,
  turnEndAfter,
  trustStep,
  turnsIn,
  usageIn,
  verdictOf,
  wallMinutes,
} from '../bench/tasks-arms.mjs'

const BENCH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-poc-'))
const procs: ReturnType<typeof spawn>[] = []
after(() => {
  for (const p of procs) p.kill()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
})

type Msg = Record<string, any>
const start = (script: string, env: Record<string, string>) => {
  const child = spawn(process.execPath, [path.join(BENCH, script)], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  procs.push(child)
  const lines: Msg[] = []
  readline.createInterface({ input: child.stdout }).on('line', l => lines.push(JSON.parse(l)))
  let n = 0
  // It ends with the message or with the end of the server, not at a time: a busy machine starts two processes slowly.
  const waitFor = async (pred: (m: Msg) => boolean) => {
    for (;;) {
      const ended = child.exitCode !== null || child.signalCode !== null
      const m = lines.find(pred)
      if (m !== undefined) return m
      if (ended) throw new Error(`the server ended with no matching message: ${JSON.stringify(lines)}`)
      await sleep(20)
    }
  }
  const call = async (method: string, params: Msg = {}, opts: { modern?: boolean; optIn?: boolean } = {}) => {
    const id = ++n
    const meta =
      opts.modern === false
        ? {}
        : {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: opts.optIn === false ? {} : { [TASKS_ID]: {} },
              },
            },
          }
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, ...meta } })}\n`)
    return waitFor(m => m.id === id)
  }
  return { child, call, lines, waitFor, send: (m: Msg) => child.stdin.write(`${JSON.stringify(m)}\n`) }
}
const jobLines = (file: string) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []

describe('task-server', () => {
  const log = path.join(temp, 'ts.log')
  const s = start('task-server.mjs', { BENCH_JOB_LOG: log, TASK_POLL_MS: '100' })
  test('discover offers the extension, a call with no opt-in is -32021', async () => {
    const d = await s.call('server/discover')
    assert.deepEqual(Object.keys(d.result.capabilities.extensions), [TASKS_ID])
    const bad = await s.call('tools/call', { name: 'long_job', arguments: { seconds: 1, id: 'x' } }, { optIn: false })
    assert.equal(bad.error.code, -32021)
  })
  test('a call with the opt-in is a task that completes with the number, tasks/get of an unknown id is -32602', async () => {
    const r = await s.call('tools/call', { name: 'long_job', arguments: { seconds: 1, id: 'id-a' } })
    assert.equal(r.result.resultType, 'task')
    const taskId = r.result.taskId
    assert.equal((await s.call('tasks/get', { taskId })).result.status, 'working')
    await sleep(1300)
    const done = (await s.call('tasks/get', { taskId })).result
    assert.equal(done.status, 'completed')
    assert.equal(done.result.content[0].text, String(numberOf('id-a')))
    assert.equal(typeof done.ttlMs, 'number')
    assert.equal((await s.call('tasks/get', { taskId: 'nope' })).error.code, -32602)
  })
  test('tasks/cancel stops the job and the log has one start and one cancel', async () => {
    const r = await s.call('tools/call', { name: 'long_job', arguments: { seconds: 60, id: 'id-c' } })
    await s.call('tasks/cancel', { taskId: r.result.taskId })
    const t = (await s.call('tasks/get', { taskId: r.result.taskId })).result
    assert.equal(t.status, 'cancelled')
    const mine = jobLines(log).filter(l => l.id === 'id-c')
    assert.deepEqual(
      mine.map(l => l.event),
      ['start', 'cancel'],
    )
  })
})

describe('long-server (plain MCP, 2025)', () => {
  const log = path.join(temp, 'ls.log')
  const s = start('long-server.mjs', { BENCH_JOB_LOG: log })
  test('long_job answers with the number, a cancel notification ends a running job', async () => {
    const init = await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} }, { modern: false })
    assert.ok(init.result.capabilities.tools)
    const r = await s.call('tools/call', { name: 'long_job', arguments: { seconds: 1, id: 'id-p' } }, { modern: false })
    assert.equal(r.result.content[0].text, String(numberOf('id-p')))
    s.send({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'long_job', arguments: { seconds: 60, id: 'id-q' } },
    })
    await sleep(300)
    s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } })
    await sleep(300)
    assert.deepEqual(
      jobLines(log)
        .filter(l => l.id === 'id-q')
        .map(l => l.event),
      ['start', 'cancel'],
    )
  })
})

describe('task-keeper: the state survives the death of the server process, and the keeper ends when idle', () => {
  // The time limit is only a guard against a hang: every wait below ends on an event.
  test(
    'a second server process finds the task, and the keeper ends after its idle time',
    { timeout: 180_000 },
    async () => {
      const dir = path.join(temp, 'keeper')
      fs.mkdirSync(dir)
      const log = path.join(temp, 'keeper.log')
      const env = { BENCH_JOB_LOG: log, BENCH_KEEPER: dir, TASK_KEEPER_IDLE_MS: '2500', TASK_POLL_MS: '100' }
      const a = start('task-server.mjs', env)
      const r = await a.call('tools/call', { name: 'long_job', arguments: { seconds: 5, id: 'id-k' } })
      assert.equal(r.result.resultType, 'task')
      // b runs before a ends, so its start time counts for nothing. It has no state of its own.
      const b = start('task-server.mjs', env)
      await b.call('server/discover')
      const gone = once(a.child, 'exit')
      a.child.kill()
      await gone
      const t1 = (await b.call('tasks/get', { taskId: r.result.taskId })).result
      assert.ok(['working', 'completed'].includes(t1.status), t1.status)
      let t2 = t1
      while (t2.status === 'working') {
        await sleep(250)
        t2 = (await b.call('tasks/get', { taskId: r.result.taskId })).result
      }
      assert.equal(t2.status, 'completed')
      assert.equal(t2.result.content[0].text, String(numberOf('id-k')))
      b.child.kill()
      while (!jobLines(log).some(l => l.event === 'keeper-end')) await sleep(250)
      const events = jobLines(log).map(l => l.event)
      assert.equal(events.filter(e => e === 'start').length, 1)
      assert.ok(events.includes('keeper-end'), `no keeper-end in ${events.join(',')}`)
      assert.ok(!fs.existsSync(path.join(dir, 'keeper.json')))
    },
  )
})

describe('tasks-arms', () => {
  test('the plan: 30 runs, task-keeper only in the exit cell, one start place for each event', () => {
    const cells = cellsFor()
    assert.equal(cells.length, 9 + 6 + 3 + 4 * 3)
    assert.deepEqual(
      cells.filter(c => c.arm === 'task-keeper').map(c => c.event),
      ['exit'],
    )
    assert.equal(cells.filter(c => c.seconds === 60 && c.event === undefined && c.arm === 'task').length, 3)
    assert.equal(
      cells.filter(c => c.event === 'two').every(c => c.jobs === 2),
      true,
    )
    assert.equal(new Set(cells.map(c => c.key)).size, cells.length)
  })
  test('the estimate is under the cap of 3 USD, the dry run says so and names the backgrounding value', () => {
    const cells = cellsFor()
    assert.ok(estimateUsd(cells) < 3)
    assert.ok(wallMinutes(cells) > 120)
    const text = planText({ cells })
    assert.match(text, /CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0/)
    assert.match(text, /CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=default/)
    assert.doesNotMatch(planText({ cells, maxSpend: 1 }), /^$/)
    assert.match(planText({ cells, maxSpend: 1 }), /REFUSED/)
  })
  test('sync raises the time limits and turns the backgrounding off, autobg leaves it at the default', () => {
    const sync = armEnv('sync', 900)
    assert.equal(sync.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '0')
    assert.equal(sync.MCP_TOOL_TIMEOUT, String((900 + 120) * 1000))
    assert.equal('CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS' in armEnv('autobg', 900), false)
    assert.equal(armEnv('autobg', 900).MCP_TOOL_TIMEOUT, sync.MCP_TOOL_TIMEOUT)
    assert.deepEqual(armEnv('task', 900), {})
    const cfg = toolscriptConfig({
      seconds: 900,
      node: 'node',
      longServer: 'long-server.mjs',
      runDir: 'run',
      jobLog: 'job.log',
    })
    assert.equal(cfg.sandbox.timeoutSeconds, 1020)
    assert.equal(cfg.sandbox.callTimeoutSeconds, 960)
    assert.ok(ARMS.sync.toolscript && !ARMS.task.toolscript)
    assert.ok(EVENTS.two.jobs === 2)
  })
  test('the transcript: tokens in a window, turns, the first answer', () => {
    const line = (type: string, at: string, message: Msg) => JSON.stringify({ type, timestamp: at, uuid: at, message })
    const text = [
      line('user', '2026-12-01T10:00:00Z', { content: 'start' }),
      line('assistant', '2026-12-01T10:00:05Z', {
        id: 'm1',
        content: [{ type: 'tool_use', name: 'x' }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
      }),
      line('user', '2026-12-01T10:00:06Z', { content: [{ type: 'tool_result', content: 'backgrounded' }] }),
      line('assistant', '2026-12-01T10:05:00Z', {
        id: 'm2',
        content: [{ type: 'text', text: 'the number is 123456' }],
        usage: { input_tokens: 1, output_tokens: 2 },
      }),
      'not json',
      line('assistant', '2026-12-01T10:05:00Z', { id: 'm2', content: [], usage: { input_tokens: 99 } }),
    ].join('\n')
    const ev = parseTranscript(text)
    assert.equal(ev.length, 5)
    assert.equal(turnsIn(ev), 1)
    assert.equal(usageIn(ev).calls, 2)
    assert.equal(usageIn(ev, Date.parse('2026-12-01T10:01:00Z')).calls, 1)
  })
})

describe('the verdict', () => {
  const good = (c: { key: string; seconds: number }, over: Record<string, any> = {}) => {
    const seconds = c.seconds
    return rowOf(c as never, {
      callAt: 0,
      secondAnswerAt: 5000,
      jobEndAt: seconds * 1000,
      finalAt: seconds * 1000 + 3000,
      numbers: [1],
      finalText: 'n=1',
      starts: 1,
      poll: { usd: 0.01 },
      cancelLoggedAfterS: 2,
      jobsLeft10s: 0,
      procsLeft30s: 0,
      ...over,
    })
  }
  // Every planned cell has a row; the overrides are by event, for the task arms and for autobg.
  const rowsFor = (taskOver: Record<string, any>, autoOver: Record<string, any>) =>
    cellsFor().map(c => {
      const table = c.arm === 'task' || c.arm === 'task-keeper' ? taskOver : c.arm === 'autobg' ? autoOver : {}
      return good(c, c.event === undefined ? undefined : table[c.event])
    })
  const autoLost = { clear: { finalText: 'UNKNOWN' }, exit: { finalText: 'UNKNOWN' } }
  test('go: the task arm gains in two of four and the rest of rule 13 holds', () => {
    const v = verdictOf(rowsFor({}, { ...autoLost, cancel: { jobsLeft10s: 1 } }))
    assert.equal(v.verdict, 'go', v.reasons.join('; '))
  })
  test('no-go: autobg is fine everywhere and the task arm gains in fewer than two', () => {
    const v = verdictOf(rowsFor({}, {}))
    assert.equal(v.verdict, 'no-go')
  })
  test('no-go: a task run with a second start', () => {
    const rows = rowsFor({ clear: { starts: 2 } }, {})
    assert.equal(verdictOf(rows).verdict, 'no-go')
  })
  test('non-result: an incomplete run, and a task arm that blocks over 30 s', () => {
    const rows = rowsFor({}, autoLost)
    const broken = [...rows.slice(1), { ...rows[0], complete: false, error: 'driver' }]
    const b = verdictOf(broken)
    assert.equal(b.verdict, 'non-result')
    assert.match(b.reasons.join(' '), /incomplete runs: sync-plain-60s-r1/)
    const slow = rowsFor({}, autoLost)
    const cell = cellsFor().find(c => c.key === 'task-plain-300s-r1')!
    slow[slow.findIndex(r => r.key === cell.key)] = good(cell, { secondAnswerAt: 90_000 })
    assert.equal(verdictOf(slow).verdict, 'non-result')
  })
  test('non-result: rows for some of the planned cells only (--only, or a stop at the cap), never go', () => {
    const keep = new Set([
      'task-plain-300s-r1',
      'autobg-plain-300s-r1',
      'task-clear-300s',
      'autobg-clear-300s',
      'task-keeper-exit-300s',
      'autobg-exit-300s',
      'task-cancel-300s',
      'autobg-cancel-300s',
    ])
    const rows = rowsFor({}, { ...autoLost, cancel: { jobsLeft10s: 1 } }).filter(r => keep.has(r.key))
    assert.equal(rows.length, 8)
    const v = verdictOf(rows)
    assert.equal(v.verdict, 'non-result')
    assert.match(v.reasons.join(' '), /no complete row for planned cells: .*sync-plain-60s-r1/)
  })
})

describe('the spend of the cap', () => {
  test('counts every line of the rows file, a replaced one too, and skips a line that is not a row', () => {
    const text = [
      JSON.stringify({ key: 'a', totalUsd: 0.5 }),
      'not json',
      JSON.stringify({ key: 'a', totalUsd: 0.25 }),
      JSON.stringify({ key: 'b', totalUsd: null }),
      '',
    ].join('\n')
    assert.equal(spentUsd(text), 0.75)
  })
})

describe('the platform guard', () => {
  test('a paid run is refused outside Windows, with one line', () => {
    assert.equal(platformRefusal('win32'), undefined)
    for (const p of ['linux', 'darwin']) {
      const text = platformRefusal(p)!
      assert.match(text, /Windows only/)
      assert.equal(text.includes('\n'), false)
    }
  })
})

describe('the trust prompt', () => {
  const prompt = (cursor: number) =>
    [
      'Quick safety check: is this a project you created or one you trust?',
      '',
      `${cursor === 0 ? '❯' : ' '} 1. No, exit`,
      `${cursor === 1 ? '❯' : ' '} 2. Yes, I trust this folder`,
    ].join('\n')
  test('the cursor on "No, exit" is a move down, on "Yes, I trust this folder" is Enter, never a fixed key', () => {
    assert.equal(trustStep(prompt(0)), 'down')
    assert.equal(trustStep(prompt(1)), 'enter')
    assert.equal(trustStep(prompt(2)), 'unreadable')
  })
  test('the input box and an empty screen are not the prompt', () => {
    assert.equal(trustStep('❯ \n? for shortcuts'), 'none')
    assert.equal(trustStep(''), 'none')
  })
})

// Real transcripts of the smoke run of 2026-12-01 (Claude Code 2.1.333, Haiku, 60 s job), cut to their structure. The final screens
// beside them show what the run looked like; the code reads the transcripts, not the screen.
describe('the smoke transcripts', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tasks-poc')
  const load = (name: string) => ({
    events: parseTranscript(fs.readFileSync(path.join(dir, `${name}.transcript.jsonl`), 'utf8')),
    facts: JSON.parse(fs.readFileSync(path.join(dir, `${name}.facts.json`), 'utf8')),
  })
  const secondSent = Date.parse('2026-12-01T05:30:29.633Z')
  test('sync: the second prompt is taken into the turn and answered after the job, so it blocked for about 63 s, and the number was never stated', () => {
    const { events, facts } = load('sync')
    const second = firstAnswer(events, t => t.includes('PING-ACK-7731'), secondSent)
    assert.ok(second !== undefined, 'the answer is on a line that shares its message id with a thinking line')
    const blocked = (second.at - facts.callAt) / 1000
    assert.ok(blocked > 60 && blocked < 66, String(blocked))
    assert.ok(second.at > facts.jobEndAt)
    assert.equal(answeredAt(events, facts.numbers, facts.callAt), undefined)
    assert.equal(turnsIn(events), 2)
    assert.ok(turnEndAfter(events, facts.jobEndAt) !== undefined)
    assert.equal(usageIn(events).calls, facts.apiCalls)
    assert.equal(backgroundedIn(events), false)
  })
  test('autobg: the same at 60 s, and nothing was backgrounded (the log decides)', () => {
    const { events, facts } = load('autobg')
    assert.equal(backgroundedIn(events), false)
    assert.ok(firstAnswer(events, t => t.includes('PING-ACK-7731'), facts.callAt) !== undefined)
    assert.equal(answeredAt(events, facts.numbers, facts.callAt), undefined)
  })
  test('task: the second prompt is answered while the job runs, and the result comes with no follow-up', () => {
    const { events, facts } = load('task')
    const second = firstAnswer(events, t => t.includes('PING-ACK-7731'), facts.callAt)
    assert.ok(second !== undefined && second.at < facts.jobEndAt)
    const fin = answeredAt(events, facts.numbers, facts.callAt)
    assert.ok(fin !== undefined && fin.at > facts.jobEndAt)
    const row = rowOf({ key: 'k', arm: 'task', seconds: 60, event: undefined, rep: 1, jobs: 1 } as never, {
      ...facts,
      secondAnswerAt: second.at,
      finalAt: fin.at,
      finalText: fin.text,
    })
    assert.equal(row.correct, true)
    assert.equal(row.secondBeforeEnd, true)
    assert.ok(row.blockedS !== null && row.blockedS < 30)
    assert.equal(row.followUp, false)
  })
})
