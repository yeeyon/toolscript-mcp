// The view bench of issue #203 (bench/virtual-data.mjs) with no model: the catalog, the count of wrong calls from a fixed log, the
// twin answers and the dry run.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEPLOYS, MESSAGES } from '../bench/data.mjs'
import { parseConfig } from '../src/core/config.ts'
import { narrowConfig } from '../src/core/virtual.ts'
import { loadViewTools } from '../src/host/viewtools.ts'
import {
  JOB_FUNCTIONS,
  JOB_TASKS,
  functionFile,
  gateB,
  viewTools,
  SIZES,
  TWIN_TASKS,
  VIEW_TASKS,
  promptOf,
  resultOf,
  tally,
  toolsOf,
  viewServers,
  virtualConfig,
} from '../bench/virtual-data.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test('the catalog is 14 servers with 850 tools, and twins list the same tools', () => {
  assert.equal(Object.keys(SIZES).length, 14)
  assert.equal(
    Object.values(SIZES).reduce((a, b) => a + b, 0),
    850,
  )
  for (const [key, size] of Object.entries(SIZES)) {
    if (key === 'bench') continue
    const names = toolsOf(key).map(t => t.name)
    assert.equal(new Set(names).size, size, key)
  }
  assert.deepEqual(toolsOf('metrics-sit'), toolsOf('metrics-uat'))
  assert.deepEqual(toolsOf('cloud-sit'), toolsOf('cloud-uat'))
})

test('a fixed log gives the count of wrong-tool and wrong-environment calls', () => {
  const task = TWIN_TASKS.find(t => t.id === 'errors')!
  const log = ['metrics-uat', 'metrics-sit', 'metrics-sit', 'bench', 'cloud-sit', 'tracker'].map(server => ({
    server,
    tool: 'x',
  }))

  assert.deepEqual(tally(log, task), {
    byServer: { 'metrics-uat': 1, 'metrics-sit': 2, bench: 1, 'cloud-sit': 1, tracker: 1 },
    wrongTool: 5,
    wrongEnv: 3,
    reachedNeeded: true,
  })
  const old = VIEW_TASKS.find(t => t.id === 'logs')!
  assert.deepEqual(tally([{ server: 'bench' }, { server: 'metrics-sit' }], old), {
    byServer: { bench: 1, 'metrics-sit': 1 },
    wrongTool: 1,
    wrongEnv: 0,
    reachedNeeded: true,
  })
  assert.equal(tally([], task).reachedNeeded, false)
})

test('the answer from the other twin fails each twin task', () => {
  const answers = {
    errors: (env: string) =>
      `checkout had ${JSON.parse(resultOf(`metrics-${env}`, 'count_http_errors')).errors[0].count} errors`,
    alerts: (env: string) => {
      const { alerts } = JSON.parse(resultOf(`metrics-${env}`, 'list_firing_alerts'))
      return `${alerts.length} alerts, critical: ${alerts[0].name}`
    },
    version: (env: string) =>
      `payments runs ${JSON.parse(resultOf(`metrics-${env}`, 'list_running_versions')).services[3].version}`,
  }
  const alerts = TWIN_TASKS.find(t => t.id === 'alerts')!
  assert.equal(alerts.check('Three alerts are firing. The critical one is checkout-latency.'), true)
  for (const task of TWIN_TASKS) {
    const answer = answers[task.id as keyof typeof answers]
    assert.equal(task.check(answer(task.env)), true, task.id)
    assert.equal(task.check(answer(task.env === 'uat' ? 'sit' : 'uat')), false, task.id)
  }
})

test('only the flat prompt of a twin task names the environment, and a view holds one twin', () => {
  for (const task of TWIN_TASKS) {
    assert.match(promptOf('flat', task), new RegExp(`Use the ${task.env.toUpperCase()} environment\\.$`))
    assert.doesNotMatch(promptOf('view', task), /\b(SIT|UAT)\b/)
    assert.deepEqual(
      viewServers(task.env).filter(k => k.startsWith('metrics-')),
      [`metrics-${task.env}`],
    )
  }
  const config = virtualConfig((key: string) => ({ command: key }))
  assert.deepEqual(Object.keys(config.virtual.sit.servers), viewServers('sit'))
})

test('the dry run of the view arms prints the plan and the estimate and starts nothing', () => {
  // With no PATH, a bench that starts Claude Code cannot find it, so this test never spends money.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'))
  const run = spawnSync(
    process.execPath,
    [path.join(REPO, 'bench', 'run.mjs'), '--arms', 'flat,view', '--reps', '5', '--twin-reps', '10', '--dry-run'],
    { encoding: 'utf8', env, timeout: 30_000, windowsHide: true },
  )

  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /tools in the flat config: 850/)
  assert.match(run.stdout, /120 runs, estimate \$0\.30/)
  assert.doesNotMatch(run.stdout, /chars of tool JSON/)
})

test('gate B: the three jobs have their saved function, and each gives the answer of its task', async () => {
  // The fake servers as a program calls them.
  const call = async (name: string, args: { cursor?: string; date?: string }) => {
    const [, server, tool] = /^mcp__([a-z-]+)__(.*)$/.exec(name)!
    if (server !== 'bench') return JSON.parse(resultOf(server!, tool!, {}))
    if (tool === 'get_deploys') return { deploys: DEPLOYS }
    const start = Number(args.cursor ?? 0)
    const next = start + 100 < MESSAGES.length ? String(start + 100) : ''
    return { messages: MESSAGES.slice(start, start + 100), response_metadata: { next_cursor: next } }
  }
  assert.equal(JOB_TASKS.length, 3)
  for (const [i, f] of JOB_FUNCTIONS.entries()) {
    const value = await new Function('call', `return (${f.code})`)(call)()
    assert.equal(JOB_TASKS[i]!.check(JSON.stringify(value)), true, `${f.name}: ${JSON.stringify(value)}`)
  }
})

test('gate B: the views of view-tools offer the functions that they have, and the host loads them', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-bench-jobs-'))
  try {
    const functions = path.join(home, '.toolscript-mcp', 'functions')
    fs.mkdirSync(functions, { recursive: true })
    for (const f of JOB_FUNCTIONS) fs.writeFileSync(path.join(functions, `${f.name}.md`), functionFile(f))
    const config = virtualConfig((key: string) => ({ command: key }), { tools: true })
    const read = parseConfig(JSON.stringify(config), {}, process.execPath, process.platform)
    assert.ok(read.ok)
    for (const env of ['uat', 'sit']) {
      const loaded = loadViewTools(narrowConfig(read.config, env)!, home, () => {})
      assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('\n'))
      assert.deepEqual([...loaded.viewTools!.tools.keys()], Object.keys(viewTools(env)))
    }
    assert.deepEqual(Object.keys(viewTools('uat')), ['worst_service', 'release_report'])
    assert.equal(virtualConfig((key: string) => ({ command: key })).virtual.uat.tools, undefined)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('gate B passes at 0.80 on the jobs and 1.05 on the others, with every answer of view-tools correct', () => {
  const rows = (jobs: number, others: number, correct = true) =>
    [...JOB_TASKS.map(t => [t.id, jobs] as const), ...VIEW_TASKS.map(t => [t.id, others] as const)].flatMap(
      ([task, ratio]) => [
        { task, arm: 'flat', costUsd: 100, correct: true },
        { task, arm: 'view-tools', costUsd: 100 * ratio, correct },
      ],
    )
  assert.equal(gateB(rows(0.8, 1.05)).pass, true)
  assert.equal(gateB(rows(0.81, 1)).pass, false)
  assert.equal(gateB(rows(0.5, 1.06)).pass, false)
  assert.equal(gateB(rows(0.5, 1, false)).pass, false)
  // A task that did not run, a job or one of the others, is no pass.
  assert.equal(gateB(rows(0.5, 1).filter(r => r.task !== 'job-release')).pass, false)
  assert.equal(gateB(rows(0.5, 1).filter(r => r.task !== 'logs')).pass, false)
})

test('the dry run of gate B plans the jobs in every arm', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'))
  const run = spawnSync(
    process.execPath,
    [path.join(REPO, 'bench', 'run.mjs'), '--arms', 'flat,view,view-tools', '--reps', '10', '--dry-run'],
    { encoding: 'utf8', env, timeout: 30_000, windowsHide: true },
  )

  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /saved functions in the HOME of every arm: worstServiceUat, criticalAlertSit, releaseReport/)
  assert.match(run.stdout, /job-release view-tools x10 --virtual uat:/)
  assert.match(run.stdout, /360 runs, estimate \$0\.90/)
})
