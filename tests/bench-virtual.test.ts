// The view bench of issue #203 (bench/virtual-data.mjs) with no model: the catalog, the count of wrong calls from a fixed log, the
// twin answers and the dry run.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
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
  assert.match(run.stdout, /120 runs, estimate \$0\.60/)
  assert.doesNotMatch(run.stdout, /chars of tool JSON/)
})
