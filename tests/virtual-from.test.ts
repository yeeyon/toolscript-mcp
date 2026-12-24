// `from` in a virtual server (issue #203, slice 5): the model writes one name for a server, and the person's rules, run log and
// commands use the key of `mcpServers`. These are the pure parts and each crossing of the two names. The built server is in
// tests/virtual.e2e.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig, type Config, type ServerKey } from '../src/core/config.ts'
import { functionsOf } from '../src/core/functions.ts'
import { approvalNote, askText, checkCall, decide, planRun, refusedReport } from '../src/core/policy.ts'
import {
  functionsInView,
  modelConfig,
  narrowConfig,
  narrowStates,
  realShapes,
  viewHints,
  viewKey,
  viewShapes,
} from '../src/core/virtual.ts'
import { policyFindings } from '../src/core/doctor.ts'
import { viewWarnings } from '../src/core/virtualcommand.ts'
import { narrowDownstream, type Downstream } from '../src/host/downstream.ts'
import { inlineFor } from '../src/host/inline.ts'

const SERVER = { command: 'node', args: ['server.mjs'] }
const parse = (raw: object, env: Record<string, string> = {}) =>
  parseConfig(JSON.stringify(raw), env, '/usr/bin/node', 'linux')
const config = (raw: object, env?: Record<string, string>): Config => {
  const parsed = parse(raw, env)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n'))
  return parsed.config
}
const BASE = { mcpServers: { 'grafana-sit': SERVER, 'grafana-uat': SERVER, tracker: SERVER } }
const uat = { servers: { grafana: { from: 'grafana-uat' }, tracker: {} } }
const flatOf = (extra: object = {}, env?: Record<string, string>) =>
  config({ ...BASE, virtual: { uat }, ...extra }, env)
const viewConfig = (extra: object = {}, env?: Record<string, string>) => narrowConfig(flatOf(extra, env), 'uat')!

test('two view names for one server, or a view name that is another server, is a config error', () => {
  const errors = (servers: object, extra: object = {}) => {
    const parsed = parse({ ...BASE, ...extra, virtual: { v: { servers } } })
    return parsed.ok ? [] : parsed.errors
  }
  const one = (servers: object, expected: string, extra?: object) => {
    const found = errors(servers, extra)
    assert.equal(found.length, 1, found.join('\n'))
    assert.ok(found[0]!.startsWith(expected), found[0])
  }
  one(
    { grafana: { from: 'grafana-uat' }, other: { from: 'grafana-uat' } },
    'virtual.v.servers.other: "grafana" names this server already',
  )
  one({ grafana: { from: 'grafana-uat' }, 'grafana-uat': {} }, 'virtual.v.servers.grafana-uat: "grafana" names')
  one({ tracker: { from: 'grafana-uat' } }, 'virtual.v.servers.tracker: another server of mcpServers has this name')
  one({ 'grafana-sit': { from: 'grafana-uat' } }, 'virtual.v.servers.grafana-sit: another server')
  one({ grafana: { from: 'nothing' } }, 'virtual.v.servers.grafana.from: mcpServers has no server')
  one({ grafana: { from: 7 } }, 'virtual.v.servers.grafana.from: must be a server key')
  one({ a__b: { from: 'tracker' } }, 'virtual.v.servers["a__b"]: a name is')
  const ws = { workspace: { roots: [{ path: '/work' }] } }
  one({ code: { from: 'workspace' } }, 'virtual.v.servers.code: the built-in Workspace keeps its name', ws)
  one({ workspace: { from: 'tracker' } }, 'virtual.v.servers.workspace: the built-in Workspace keeps its name', ws)
  // A `from` that is the name itself is no rename.
  assert.deepEqual(errors({ tracker: { from: 'tracker' } }), [])
})

test('a rule of a view names the server key: the view name in a rule would match nothing', () => {
  const parsed = parse({
    ...BASE,
    virtual: { uat: { ...uat, policy: [{ match: 'mcp__grafana__delete*', action: 'deny' }] } },
  })
  assert.ok(!parsed.ok)
  assert.deepEqual(parsed.errors, [
    "virtual.uat.policy[0].match: a rule names the server's key in mcpServers, not its name in the view: write mcp__grafana-uat__, or for a word of a tool name start with mcp__*__",
  ])
})

test('the model config names the servers, bridges and aliases by the view names, and the rules stay on the keys', () => {
  const real = viewConfig(
    {
      mcpServers: { ...BASE.mcpServers, 'claude-code': SERVER },
      virtual: { uat: { servers: { grafana: { from: 'grafana-uat' }, cc: { from: 'claude-code' } } } },
    },
    { TOOLSCRIPT_SEARCH_ALIASES: '{"mine":"mcp__grafana-uat__x","theirs":"mcp__grafana-sit__x"}' },
  )
  assert.deepEqual([...real.servers.keys()], ['grafana-uat', 'claude-code'])
  const seen = modelConfig(real)
  assert.deepEqual([...seen.servers.keys()], ['grafana', 'cc'])
  assert.deepEqual([...seen.bridges], ['cc'])
  assert.deepEqual([...seen.guards.bridges], ['claude-code'])
  assert.deepEqual([...seen.searchAliases!], [['mine', { server: 'grafana', tool: 'mcp__grafana__x' }]])
  assert.equal(viewKey(seen.virtual, 'grafana-uat'), 'grafana')
  assert.equal(viewKey(seen.virtual, 'other'), 'other')
  // A view with no rename, and no view, are the same config.
  const plain = narrowConfig(config({ ...BASE, virtual: { p: { servers: { tracker: {} } } } }), 'p')!
  assert.equal(modelConfig(plain), plain)
  // The bridge needs its named rule by its key, also when the model writes the view name.
  assert.equal(decide([{ match: 'mcp__*', action: 'allow', index: 0 }], seen.guards, 'mcp__cc__Bash').action, 'ask')
  assert.equal(
    decide([{ match: 'mcp__claude-code__*', action: 'allow', index: 0 }], seen.guards, 'mcp__cc__Bash').action,
    'allow',
  )
})

test('a rule decides a view name by the server key, and each text for the person names the key', () => {
  const seen = modelConfig(
    viewConfig({
      virtual: { uat: { ...uat, policy: [{ match: 'mcp__grafana-uat__add', action: 'ask' }] } },
    }),
  )
  const policy = [
    { match: 'mcp__grafana-sit__*', action: 'deny' as const, index: 0 },
    { match: 'mcp__grafana-uat__get', action: 'allow' as const, index: 1 },
  ]
  assert.equal(decide(policy, seen.guards, 'mcp__grafana__get').action, 'allow')
  assert.equal(decide(policy, seen.guards, 'mcp__grafana__add').action, 'ask')
  // The sets of a run hold the names that the program writes.
  const plan = planRun(policy, seen.guards, [{ tool: 'mcp__grafana__add', line: 1 }], new Set())
  assert.deepEqual(plan, { kind: 'run', ask: ['mcp__grafana__add'], interactive: [] })
  assert.ok(checkCall(policy, seen.guards, new Set(['mcp__grafana__add']), 'mcp__grafana__add', new Set()).ok)
  const refused = checkCall(policy, seen.guards, new Set(), 'mcp__grafana__write', new Set())
  assert.ok(!refused.ok)
  assert.match(refused.error, /was not asked about mcp__grafana__write/)
  const note = approvalNote(['mcp__grafana__write'], true, false, seen.guards)
  assert.match(note, /No policy rule allows mcp__grafana__write\./)
  assert.match(note, /\{"match": "mcp__grafana-uat__write", "action": "allow"\}/)
  const report = refusedReport({ ask: ['mcp__grafana__write'], interactive: [] }, 'decline', seen.guards)
  assert.match(report, /mcp__grafana-uat__write/)
  // The prompt is for the person: the real names.
  const prompt = askText({ ask: ['mcp__grafana__add'], interactive: [] }, 'return 1', seen.guards)
  assert.match(prompt, /- mcp__grafana-uat__add/)
  assert.match(prompt, /asks the person for mcp__grafana-uat__add/)
  assert.doesNotMatch(prompt, /mcp__grafana__add/)
})

const fn = (name: string, code: string) => ({
  file: `${name}.md`,
  text: `---\nname: ${name}\ndescription: A function.\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`,
})

test('a function that writes the view name is in the view, one that writes the server key is not', () => {
  const view = viewConfig().virtual
  const dropped: string[][] = []
  const kept = functionsInView(
    functionsOf([
      fn('byView', `async () => call("mcp__grafana__x", {})`),
      fn('byKey', `async () => call("mcp__grafana-uat__x", {})`),
      fn('twin', `async () => call("mcp__grafana-sit__x", {})`),
    ]),
    view,
    (name, key, _holder, shownAs) => dropped.push([name, key, shownAs ?? '']),
  )
  assert.deepEqual(
    kept.map(f => f.name),
    ['byView'],
  )
  assert.deepEqual(dropped.sort(), [
    ['byKey', 'grafana-uat', 'grafana'],
    ['twin', 'grafana-sit', ''],
  ])
})

test('learned shapes are kept under the server key, so twins never share one', () => {
  const view = viewConfig().virtual
  const shape = { shape: 's', schema: 'h' }
  const stored = {
    'mcp__grafana-uat__a': shape,
    'mcp__grafana-sit__a': shape,
    mcp__tracker__a: shape,
    mcp__grafana__a: shape,
  }
  assert.deepEqual(Object.keys(viewShapes(stored, view)), ['mcp__grafana__a', 'mcp__tracker__a'])
  assert.deepEqual([...realShapes(new Map([['mcp__grafana__b', shape]]), view).keys()], ['mcp__grafana-uat__b'])
  assert.equal(viewShapes(stored, undefined), stored)
})

test('the downstream of a view answers to the view name only, and asks the server by its key', async () => {
  const asked: string[] = []
  const tool = { name: 'x', inputSchema: { type: 'object' } }
  const states = [
    { key: 'grafana-uat' as ServerKey, status: 'connected' as const, tools: [tool] },
    { key: 'tracker' as ServerKey, status: 'failed' as const, reason: 'down' },
  ]
  const fake = {
    settled: Promise.resolve(),
    settledFor: async (keys: readonly ServerKey[]) => void asked.push(`settledFor ${keys}`),
    states: () => states,
    retry: async (keys?: readonly ServerKey[]) => void asked.push(`retry ${keys}`),
    client: async (key: ServerKey) => (asked.push(`client ${key}`), { ok: false, reason: 'no' }),
    relist: async (key: ServerKey) => void asked.push(`relist ${key}`),
    untrusted: (key: ServerKey) => (asked.push(`untrusted ${key}`), true),
    distrust: (key: ServerKey) => void asked.push(`distrust ${key}`),
    close: async () => {},
  } as unknown as Downstream
  const view = narrowDownstream(fake, viewConfig().virtual)
  const k = (key: string) => key as ServerKey
  assert.deepEqual(
    view.states().map(s => s.key),
    ['grafana', 'tracker'],
  )
  await view.client(k('grafana'))
  await view.relist(k('grafana'))
  await view.settledFor([k('grafana'), k('tracker')])
  await view.retry([k('grafana')])
  await view.retry()
  assert.equal(view.untrusted(k('grafana')), true)
  view.distrust(k('grafana'))
  assert.deepEqual(asked, [
    'client grafana-uat',
    'relist grafana-uat',
    'settledFor grafana-uat,tracker',
    'retry grafana-uat',
    'retry undefined',
    'untrusted grafana-uat',
    'distrust grafana-uat',
  ])
  asked.length = 0
  // The server key is no name of the view: nothing reaches the real link.
  const hidden = await view.client(k('grafana-uat'))
  assert.deepEqual(hidden, { ok: false, reason: 'no MCP server "grafana-uat" is connected' })
  await view.relist(k('grafana-uat'))
  await view.retry([k('grafana-uat')])
  view.distrust(k('grafana-uat'))
  assert.equal(view.untrusted(k('grafana-uat')), false)
  assert.deepEqual(asked, ['retry '])
})

test('a rule that can match by the view name and not by the server key is a config error', () => {
  const errors = (match: string) => {
    const parsed = parse({ ...BASE, virtual: { uat: { ...uat, policy: [{ match, action: 'deny' }] } } })
    return parsed.ok ? [] : parsed.errors
  }
  for (const match of [
    '*__grafana__delete*',
    'mcp__grafana_*delete*',
    'mcp__*na__delete*',
    'mcp__grafana__*',
    'mcp__g*a__delete',
  ]) {
    const [error, ...more] = errors(match)
    assert.equal(more.length, 0, match)
    assert.match(error ?? '', /^virtual\.uat\.policy\[0\]\.match: .*mcp__grafana-uat__/, match)
  }
  for (const match of [
    'mcp__*',
    '*delete*',
    '*__delete*',
    'mcp__*__delete*',
    'mcp__grafana*',
    'mcp__grafana-uat__*',
    'mcp__*uat__delete*',
    'mcp__tracker__*',
    'mcp__*grafana*',
    // The way out that the error names for a word of a tool name.
    'mcp__*__*grafana*',
  ])
    assert.deepEqual(errors(match), [], match)
})

test('a view name is compared as the hint files compare it, so no two names read as one server', () => {
  const errors = (servers: object, mcpServers: object = BASE.mcpServers) => {
    const parsed = parse({ mcpServers, virtual: { v: { servers } } })
    return parsed.ok ? [] : parsed.errors
  }
  const one = (found: string[], expected: string) => {
    assert.equal(found.length, 1, found.join('\n'))
    assert.ok(found[0]!.startsWith(expected), found[0])
  }
  one(errors({ 'Grafana-Sit': { from: 'grafana-uat' } }), 'virtual.v.servers.Grafana-Sit: another server')
  one(errors({ grafana_sit: { from: 'grafana-uat' } }), 'virtual.v.servers.grafana_sit: another server')
  one(
    errors({ Grafana: { from: 'grafana-uat' }, grafana: { from: 'grafana-sit' } }),
    'virtual.v.servers.grafana: "Grafana"',
  )
  // Our own name, whose calls no run makes, and the name of the built-in Workspace in any spelling.
  one(
    errors({ toolscript: { from: 'tracker' } }),
    'virtual.v.servers.toolscript: toolscript-mcp keeps this name for itself',
  )
  one(errors({ ToolScript: { from: 'tracker' } }), 'virtual.v.servers.ToolScript: toolscript-mcp keeps this name')
  one(errors({ WorkSpace: { from: 'tracker' } }), 'virtual.v.servers.WorkSpace: the built-in Workspace keeps its name')
  // Another spelling of its own key is no other server, and two keys of the config that read alike stay as they are.
  assert.deepEqual(errors({ 'Grafana-Uat': { from: 'grafana-uat' } }), [])
  assert.deepEqual(errors({ 'a-b': {}, a_b: {} }, { 'a-b': SERVER, a_b: SERVER }), [])
})

test('an ask of the view, and the rule that a bridge needs, hold for a renamed server', () => {
  const seen = modelConfig(
    viewConfig({
      virtual: { uat: { ...uat, policy: [{ match: 'mcp__grafana-uat__add', action: 'ask' }] } },
    }),
  )
  const report = refusedReport({ ask: ['mcp__grafana__add'], interactive: [] }, 'decline', seen.guards)
  assert.match(report, /asks the person for mcp__grafana__add/)
  assert.doesNotMatch(report, /No allow rule/)
  const bridged = modelConfig(
    viewConfig({
      mcpServers: { 'claude-code': SERVER },
      virtual: { uat: { servers: { cc: { from: 'claude-code' } } } },
    }),
  )
  const refused = checkCall([], bridged.guards, new Set(), 'mcp__cc__Bash', new Set())
  assert.ok(!refused.ok)
  assert.match(refused.error, /must start with mcp__claude-code__/)
  assert.match(refused.error, /\{"match": "mcp__claude-code__Bash", "action": "allow"\}/)
})

test('the Workspace tools that a view hides count in neither the tools shown up front nor the warnings', () => {
  const extra = {
    workspace: { roots: [{ path: '/work', tasks: { hello: { command: '/bin/echo' } } }] },
    virtual: { uat: { servers: { grafana: { from: 'grafana-uat' }, workspace: { tools: ['read'] } } } },
  }
  const seen = modelConfig(viewConfig(extra))
  const made = inlineFor(
    {
      config: seen,
      states: [
        { key: 'grafana' as ServerKey, status: 'connected', tools: [{ name: 'list_things', inputSchema: {} }] },
        { key: 'workspace' as ServerKey, status: 'connecting' },
      ],
      policy: seen.policy,
      learned: new Map(),
      stored: {},
      canAsk: true,
      hints: () => [],
      functions: () => [],
    },
    'instructions',
    '',
  )
  assert.match(made.text, /\b2\b/)
  assert.deepEqual(
    viewWarnings(seen.virtual!, seen, () => []),
    [],
  )
})

test('a view warns of a risky tool of a renamed server only when the view has that tool', () => {
  const of = (tools?: string[]) => {
    const narrowed = narrowConfig(
      config({ ...BASE, virtual: { v: { servers: { grafana: { from: 'grafana-uat', ...(tools && { tools }) } } } } }),
      'v',
    )!
    return viewWarnings(narrowed.virtual!, narrowed, key => (key === 'grafana-uat' ? ['run_command', 'read'] : []))
  }
  assert.deepEqual(of(['read']), [])
  assert.match(of()[0]!, /^grafana-uat has tools .*: run_command$/)
})

test('two renamed servers that share one tool list each get the tools of their own globs', () => {
  const servers = { one: { from: 'grafana-sit', tools: ['get_*'] }, two: { from: 'grafana-uat', tools: ['secret_*'] } }
  const narrowed = narrowConfig(config({ ...BASE, virtual: { v: { servers } } }), 'v')!
  const tools = [{ name: 'get_a' }, { name: 'secret_b' }] as never[]
  const states = ['grafana-sit', 'grafana-uat'].map(key => ({
    key: key as ServerKey,
    status: 'connected' as const,
    tools,
  }))
  assert.deepEqual(
    narrowStates(states, narrowed.virtual).map(s => [s.key, 'tools' in s && s.tools.map(t => t.name)]),
    [
      ['grafana-sit', ['get_a']],
      ['grafana-uat', ['secret_b']],
    ],
  )
})

test('a bundled hint that names the server key is cut by the globs of its view name', () => {
  const text =
    '---\nservers: [atlassian]\nidentify: [getJiraIssue]\n---\n- Use getJiraIssue.\n- Use atlassianUserInfo.\n'
  const view = narrowConfig(
    config({
      mcpServers: { atlassian: SERVER, tracker: SERVER },
      virtual: { v: { servers: { jira: { from: 'atlassian', tools: ['getJira*'] }, tracker: {} } } },
    }),
    'v',
  )!.virtual
  // The server with no globs has every name: only the globs of the server that the hint names decide.
  const [shown] = viewHints([{ file: 'jira.md', scope: 'bundled', text }], view)
  assert.match(shown!.text, /getJiraIssue\./)
  assert.doesNotMatch(shown!.text, /atlassianUserInfo/)
})

test('a function that writes the server key in the tools form of its description is not in the view', () => {
  const view = viewConfig().virtual
  const kept = functionsInView(
    functionsOf([
      {
        file: 'a.md',
        text: '---\nname: a\ndescription: See tools["grafana-uat"].list_things\n---\n\n```js\nasync () => 1\n```\n',
      },
    ]),
    view,
  )
  assert.deepEqual(kept, [])
})

test('doctor names a glob of a renamed server by its view name, and asks its tools by the key', () => {
  const view = viewConfig({
    virtual: { uat: { servers: { grafana: { from: 'grafana-uat', tools: ['list_*', 'no_*'] } } } },
  })
  const states = [
    {
      key: 'grafana-uat' as ServerKey,
      status: 'connected' as const,
      tools: [{ name: 'list_things', inputSchema: {} }],
    },
  ]
  const warnings = policyFindings([], view.guards, states, view.virtual).filter(f => f.status === 'warn')
  assert.equal(warnings.length, 1, JSON.stringify(warnings))
  assert.match(warnings[0]!.detail, /virtual\.uat\.servers\.grafana\.tools: "no_\*"/)
})
