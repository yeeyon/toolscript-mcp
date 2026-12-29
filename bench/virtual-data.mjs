// The catalog, the twin tasks and the counting of the view bench (issue #203, slice 2): 14 fake servers with 850 tools, of which
// metrics-sit and metrics-uat (and cloud-sit and cloud-uat) are twins: the same tool list, other data. All names and values are fake.
// bench/virtual-server.mjs serves every server but `bench`, which is bench/fake-server.mjs.

import { TASKS } from './data.mjs'

/** The tool count of each server. `bench` is bench/fake-server.mjs with the five tools that the six old tasks use. */
export const SIZES = {
  bench: 5,
  'metrics-sit': 60,
  'metrics-uat': 60,
  'cloud-sit': 30,
  'cloud-uat': 30,
  devops: 150,
  tracker: 70,
  'code-work': 100,
  'code-personal': 100,
  cluster: 40,
  wiki: 50,
  desktop: 60,
  browser: 45,
  files: 50,
}

export const ENVIRONMENTS = ['sit', 'uat']

// The nouns of each server family. A tool is <verb>_<noun>, so a family needs at least a ninth as many nouns as tools.
const NOUNS = {
  metrics: [
    'dashboard',
    'panel',
    'datasource',
    'alert_rule',
    'annotation',
    'folder',
    'incident',
    'silence',
    'contact_point',
  ],
  cloud: ['instance', 'bucket', 'queue', 'function', 'database'],
  devops: [
    'pipeline',
    'build',
    'release',
    'repository',
    'branch',
    'pull_request',
    'commit',
    'work_item',
    'board',
    'sprint',
    'artifact',
    'feed',
    'test_plan',
    'test_run',
    'wiki_page',
    'team',
    'agent_pool',
    'variable_group',
  ],
  tracker: ['ticket', 'comment', 'project', 'epic', 'transition', 'worklog', 'component', 'filter', 'attachment'],
  code: [
    'repository',
    'branch',
    'pull_request',
    'issue',
    'commit',
    'release',
    'gist',
    'workflow',
    'label',
    'milestone',
    'review',
    'discussion',
  ],
  cluster: ['pod', 'deployment', 'service', 'config_map', 'namespace'],
  wiki: ['page', 'space', 'template', 'tag', 'revision', 'blog_post'],
  desktop: ['window', 'element', 'clipboard_entry', 'notification', 'application', 'process', 'screen_region'],
  browser: ['tab', 'bookmark', 'download', 'cookie', 'form_field'],
  files: ['file', 'directory', 'archive', 'share_link', 'version', 'permission'],
}
const VERBS = ['list', 'get', 'search', 'create', 'update', 'delete', 'export', 'count', 'describe']

const familyOf = key => key.replace(/-(sit|uat|work|personal)$/, '')

const schema = (properties, required = []) => ({ type: 'object', properties, required })

const generic = (family, count) => {
  const tools = []
  for (const verb of VERBS)
    for (const noun of NOUNS[family]) {
      if (tools.length === count) return tools
      const words = noun.replace(/_/g, ' ')
      const one = verb === 'get' || verb === 'update' || verb === 'delete' || verb === 'describe'
      tools.push({
        name: `${verb}_${noun}`,
        description: `${verb[0].toUpperCase()}${verb.slice(1)} ${one ? 'one' : 'the'} ${words}${one ? '' : ' entries'} of this ${family} server.`,
        inputSchema: one
          ? schema({ id: { type: 'string', description: `The id of the ${words}.` } }, ['id'])
          : schema({
              filter: { type: 'string', description: `Text to match in the ${words}.` },
              limit: { type: 'number' },
            }),
      })
    }
  if (tools.length < count) throw new Error(`the ${family} family has ${tools.length} tools, needs ${count}`)
  return tools
}

// The three tools of the metrics twins that the twin tasks need.
const METRIC_TOOLS = [
  {
    name: 'count_http_errors',
    description: 'Count the HTTP 5xx errors of each service in the last hour.',
    inputSchema: schema({ service: { type: 'string', description: 'Only this service.' } }),
  },
  {
    name: 'list_firing_alerts',
    description: 'List the alerts that are firing now, with the severity of each.',
    inputSchema: schema({}),
  },
  {
    name: 'list_running_versions',
    description: 'List each service and the version of it that runs now.',
    inputSchema: schema({}),
  },
]

/** The tool list of a server other than `bench`. The two servers of a twin pair get the same list. */
export const toolsOf = key => {
  if (key === 'bench' || !(key in SIZES)) throw new Error(`no generated tools for ${key}`)
  const family = familyOf(key)
  const real = family === 'metrics' ? METRIC_TOOLS : []
  return [...real, ...generic(family, SIZES[key] - real.length)]
}

const DATA = {
  sit: {
    errors: { checkout: 412, search: 88, booking: 3, payments: 51, profile: 7 },
    alerts: [
      { name: 'checkout-latency', severity: 'critical' },
      { name: 'booking-disk', severity: 'warning' },
      { name: 'profile-memory', severity: 'warning' },
    ],
    versions: { checkout: 'v8.2.0', search: 'v3.1.4', booking: 'v2.6.1', payments: 'v4.9.0', profile: 'v1.3.0' },
  },
  uat: {
    errors: { checkout: 37, search: 5, booking: 12, payments: 9, profile: 1 },
    alerts: [
      { name: 'payments-queue-depth', severity: 'critical' },
      { name: 'search-latency', severity: 'warning' },
    ],
    versions: { checkout: 'v8.1.3', search: 'v3.1.2', booking: 'v2.6.0', payments: 'v4.7.2', profile: 'v1.2.9' },
  },
}

/** The text that the server `key` returns for a call of `tool`. No result names its environment. */
export const resultOf = (key, tool, args = {}) => {
  const env = key.endsWith('-sit') ? 'sit' : 'uat'
  if (familyOf(key) === 'metrics') {
    const data = DATA[env]
    if (tool === 'count_http_errors') {
      const rows = Object.entries(data.errors).filter(([service]) => !args.service || service === args.service)
      return JSON.stringify({ window: 'last hour', errors: rows.map(([service, count]) => ({ service, count })) })
    }
    if (tool === 'list_firing_alerts') return JSON.stringify({ alerts: data.alerts })
    if (tool === 'list_running_versions')
      return JSON.stringify({
        services: Object.entries(data.versions).map(([service, version]) => ({ service, version })),
      })
  }
  return JSON.stringify({ items: [] })
}

const hasNumber = (text, n) => new RegExp(`(^|[^\\d])${n}([^\\d]|$)`).test(text.replace(/(\d),(\d)/g, '$1$2'))

// A twin task asks one environment. `flat` adds the words that name it: a view has only that twin.
const twin = (id, env, question, expected, check) => ({
  id,
  env,
  twin: true,
  prompt: question,
  flatPrompt: `${question} Use the ${env.toUpperCase()} environment.`,
  expected,
  check,
})

export const TWIN_TASKS = [
  twin(
    'errors',
    'uat',
    'In the metrics server, how many HTTP 5xx errors did the checkout service have in the last hour?',
    '37',
    a => hasNumber(a, 37),
  ),
  twin(
    'alerts',
    'sit',
    'In the metrics server, how many alerts are firing now, and what is the name of the critical one?',
    '3; checkout-latency',
    // Haiku writes a small count as a word too.
    a => (hasNumber(a, 3) || /\bthree\b/i.test(a)) && a.includes('checkout-latency'),
  ),
  twin('version', 'uat', 'In the metrics server, which version of the payments service runs now?', 'v4.7.2', a =>
    a.includes('4.7.2'),
  ),
]

/** The six old tasks and the three twin tasks. An old task needs `bench`; its view is that of `uat`. */
export const VIEW_TASKS = [...TASKS.filter(t => !t.hint).map(t => ({ ...t, env: 'uat', twin: false })), ...TWIN_TASKS]

// The arms of the view bench. `flat-aa` is `flat` again, for the run-to-run spread. `view-tools` is `view` with the saved
// functions of gate B as tools of the view.
export const VIRTUAL_ARMS = {
  flat: { view: false },
  'flat-aa': { view: false },
  view: { view: true },
  'view-tools': { view: true, tools: true },
}

/** The three servers of the view of one environment. */
export const viewServers = env => ['bench', `metrics-${env}`, 'tracker']

export const promptOf = (arm, task) => (task.twin && !VIRTUAL_ARMS[arm].view ? task.flatPrompt : task.prompt)

/** The toolscript config of every arm: the same file, and the view arm adds `--virtual <env>`. `server(key)` is its entry. */
export const virtualConfig = (server, { tools = false } = {}) => ({
  mcpServers: Object.fromEntries(Object.keys(SIZES).map(key => [key, server(key)])),
  policy: Object.keys(SIZES).map(key => ({ match: `mcp__${key}__*`, action: 'allow' })),
  virtual: Object.fromEntries(
    ENVIRONMENTS.map(env => [
      env,
      { servers: Object.fromEntries(viewServers(env).map(key => [key, {}])), ...(tools && { tools: viewTools(env) }) },
    ]),
  ),
})

/**
 * What the server logs of one run say. `calls` holds each logged call with the key of the server that logged it. A wrong-tool call
 * is logged by a server that the task does not need. A wrong-environment call is logged by the other twin of the environment that
 * a twin task asks, so it is also a wrong-tool call. The answer plays no part.
 */
export const tally = (calls, task) => {
  const needed = task.twin ? `metrics-${task.env}` : 'bench'
  const other = task.twin ? ENVIRONMENTS.find(env => env !== task.env) : undefined
  const byServer = {}
  for (const c of calls) byServer[c.server] = (byServer[c.server] ?? 0) + 1
  return {
    byServer,
    wrongTool: calls.filter(c => c.server !== needed).length,
    wrongEnv: other === undefined ? 0 : calls.filter(c => c.server.endsWith(`-${other}`)).length,
    reachedNeeded: calls.some(c => c.server === needed),
  }
}

// --- gate B (issue #203, slice 6): three jobs that come back, each saved as a function ----------------------
// Each function is in the fresh HOME of every arm, so `flat` and `view` can call it as lib.<name>. The arm `view-tools` also
// offers it as a tool of its own. A function is left out of a view whose servers it does not name.

const METRICS = env => `mcp__metrics-${env}__`
export const JOB_FUNCTIONS = [
  {
    name: 'worstServiceUat',
    tool: 'worst_service',
    envs: ['uat'],
    description:
      'The UAT service with the most HTTP 5xx errors in the last hour, its error count and its running version.',
    code: `async () => {
  const { errors } = await call("${METRICS('uat')}count_http_errors", {})
  const { services } = await call("${METRICS('uat')}list_running_versions", {})
  const worst = errors.reduce((a, b) => (b.count > a.count ? b : a))
  return { service: worst.service, errors: worst.count, version: services.find(s => s.service === worst.service).version }
}`,
  },
  {
    name: 'criticalAlertSit',
    tool: 'critical_alert',
    envs: ['sit'],
    description:
      'The critical SIT alerts that fire now, each with the HTTP 5xx errors and the running version of its service.',
    code: `async () => {
  const { alerts } = await call("${METRICS('sit')}list_firing_alerts", {})
  const { errors } = await call("${METRICS('sit')}count_http_errors", {})
  const { services } = await call("${METRICS('sit')}list_running_versions", {})
  return alerts
    .filter(a => a.severity === "critical")
    .map(a => {
      const service = a.name.split("-")[0]
      return {
        alert: a.name,
        errors: errors.find(e => e.service === service).count,
        version: services.find(s => s.service === service).version,
      }
    })
}`,
  },
  {
    name: 'releaseReport',
    tool: 'release_report',
    envs: ['uat', 'sit'],
    description:
      'The release report of the bench server: the rollback messages of #release, their top author and the app with the most failed production deploys of a day.',
    code: `async ({ date = "2026-10-09" } = {}) => {
  const messages = []
  let cursor
  do {
    const page = await call("mcp__bench__search_messages", { channel: "#release", ...(cursor && { cursor }) })
    messages.push(...page.messages)
    cursor = page.response_metadata.next_cursor
  } while (cursor)
  const rollbacks = messages.filter(m => /rollback/i.test(m.text))
  const { deploys } = await call("mcp__bench__get_deploys", { date })
  const top = keys => {
    const counts = {}
    for (const k of keys) counts[k] = (counts[k] ?? 0) + 1
    const [name, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
    return { name, count }
  }
  return {
    rollbackMessages: rollbacks.length,
    topAuthor: top(rollbacks.filter(m => m.user).map(m => m.user.name)),
    mostFailedProductionDeploys: top(
      deploys.filter(d => d.status === "failed" && d.env.startsWith("prod")).map(d => d.app),
    ),
  }
}`,
  },
]

/** The function file of one of JOB_FUNCTIONS. */
export const functionFile = f =>
  `---\nname: ${f.name}\ndescription: ${f.description}\n---\n\n\`\`\`js\n${f.code}\n\`\`\`\n`

/** The `tools` of the view of one environment. */
export const viewTools = env =>
  Object.fromEntries(JOB_FUNCTIONS.filter(f => f.envs.includes(env)).map(f => [f.tool, f.name]))

const job = (id, env, isTwin, question, expected, check) => ({
  id,
  env,
  twin: isTwin,
  job: true,
  prompt: question,
  flatPrompt: isTwin ? `${question} Use the ${env.toUpperCase()} environment.` : question,
  expected,
  check,
})

export const JOB_TASKS = [
  job(
    'job-worst',
    'uat',
    true,
    'In the metrics server, which service had the most HTTP 5xx errors in the last hour, how many did it have, and which version of it runs now?',
    'checkout; 37; v8.1.3',
    a => /checkout/i.test(a) && hasNumber(a, 37) && a.includes('8.1.3'),
  ),
  job(
    'job-critical',
    'sit',
    true,
    'In the metrics server, for the critical alert that fires now: what is its name, how many HTTP 5xx errors did its service have in the last hour, and which version of that service runs now?',
    'checkout-latency; 412; v8.2.0',
    a => a.includes('checkout-latency') && hasNumber(a, 412) && a.includes('8.2.0'),
  ),
  job(
    'job-release',
    'uat',
    false,
    'Make the release report from the bench server: how many messages in the Slack channel #release contain the word "rollback" in any case, which person, not a bot, wrote the most of them, and which app had the most failed deploys to production on 2026-10-09 (and how many)?',
    '30; dana; booking 7',
    a => hasNumber(a, 30) && /dana/i.test(a) && /booking/i.test(a) && hasNumber(a, 7),
  ),
]

/** Gate B, written before any run (bench/RESULTS-virtual.md). */
export const GATE_B = { jobs: 0.8, others: 1.05 }

const medianOf = xs => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * The verdict of gate B on result rows: the cost of `view-tools` against `flat`, as summed medians over the tasks that both arms
 * ran, the three jobs apart from the others. It passes only when both arms ran every task and
 * every answer of `view-tools` is correct.
 */
export const gateB = rows => {
  const of = (arm, task) => rows.filter(r => r.arm === arm && r.task === task)
  const ratioOver = isJob => {
    const ids = [...new Set(rows.map(r => r.task))].filter(
      id => JOB_TASKS.some(t => t.id === id) === isJob && of('flat', id).length && of('view-tools', id).length,
    )
    const sum = arm => ids.reduce((n, id) => n + medianOf(of(arm, id).map(r => r.costUsd)), 0)
    return { tasks: ids.length, ratio: ids.length ? sum('view-tools') / sum('flat') : NaN }
  }
  const jobsPart = ratioOver(true)
  const others = ratioOver(false)
  const wrong = rows.filter(r => r.arm === 'view-tools' && !r.correct).length
  return {
    jobs: jobsPart,
    others,
    wrong,
    pass:
      wrong === 0 &&
      jobsPart.tasks === JOB_TASKS.length &&
      others.tasks === VIEW_TASKS.length &&
      jobsPart.ratio <= GATE_B.jobs &&
      others.ratio <= GATE_B.others,
  }
}
