// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md), the pure parts and the two commands that run a program with no
// server. The built server is tests/virtual.e2e.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig, type Config, type ServerKey } from '../src/core/config.ts'
import { approvalNote, askText, checkCall, decide, interactiveNote, refusedReport } from '../src/core/policy.ts'
import { narrowDownstream, type Downstream } from '../src/host/downstream.ts'
import { functionsOf } from '../src/core/functions.ts'
import { markView, parseRunLine, runLine, runRecord, runsReport } from '../src/core/runlog.ts'
import { describeSkills } from '../src/core/skills.ts'
import {
  askedVirtual,
  unknownViewText,
  functionsInView,
  inViewTool,
  missingName,
  narrowConfig,
  narrowStates,
  viewHints,
  HINTED_TOOLS,
  workspaceShows,
  type Virtual,
} from '../src/core/virtual.ts'
import { policyFindings } from '../src/core/doctor.ts'
import { NAMING, WORKSPACE_TOOLS, viewText } from '../src/core/workspace.ts'
import type { ServerState } from '../src/core/catalog.ts'
import { runLogin } from '../src/host/login.ts'
import { servers, startFake } from './fake-oauth.ts'
import { oldPin, pinState } from '../src/core/onboardtasks.ts'
import { clientLaunches } from '../src/host/onboardtasks.ts'
import { runVirtual } from '../src/host/virtualcommand.ts'
import { installedCopies, selectedView, viewWarnings, VIRTUAL_SINCE } from '../src/core/virtualcommand.ts'
import { runFunctions } from '../src/host/functionstry.ts'
import { runRun } from '../src/host/runcommand.ts'
import { skillsServing, someSkillApplies } from '../src/host/skills.ts'

const SERVER = { command: 'node', args: ['server.mjs'] }
const parse = (raw: object, env: Record<string, string> = {}) =>
  parseConfig(JSON.stringify(raw), env, '/usr/bin/node', 'linux')
const config = (raw: object, env?: Record<string, string>): Config => {
  const parsed = parse(raw, env)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n'))
  return parsed.config
}
const errorsOf = (raw: object): string[] => {
  const parsed = parse(raw)
  return parsed.ok ? [] : parsed.errors
}

test('a config names views of its servers, the built-in Workspace among them', () => {
  const { virtuals } = config({
    mcpServers: { a: SERVER, b: SERVER },
    workspace: { roots: [{ path: '/work' }] },
    virtual: { uat: { description: 'UAT', servers: { a: {}, workspace: {} } }, 'x-1': { servers: { b: {} } } },
  })
  assert.deepEqual(
    [...virtuals!.values()].map(v => [v.name, [...v.servers.keys()]]),
    [
      ['uat', ['a', 'workspace']],
      ['x-1', ['b']],
    ],
  )
})

test('each fault of a view is one error that names its place', () => {
  const view = (virtual: unknown) => errorsOf({ mcpServers: { a: SERVER }, virtual })
  const one = (virtual: unknown, expected: string) => {
    const errors = view(virtual)
    assert.equal(errors.length, 1, errors.join('\n'))
    assert.ok(errors[0]!.startsWith(expected), errors[0])
  }
  one([], 'virtual: must be an object')
  one({ UAT: { servers: { a: {} } } }, 'virtual.UAT: a name is 1 to 32')
  one({ ['n'.repeat(33)]: { servers: { a: {} } } }, `virtual.${'n'.repeat(33)}: a name is`)
  one({ uat: null }, 'virtual.uat: must be an object')
  one({ uat: {} }, 'virtual.uat.servers: must be an object with one server or more')
  one({ uat: { servers: {} } }, 'virtual.uat.servers: must be an object with one server or more')
  one({ uat: { servers: { a: {} }, description: 1 } }, 'virtual.uat.description: must be a string')
  one({ uat: { servers: { b: {} } } }, 'virtual.uat.servers.b: mcpServers has no server')
  one({ uat: { servers: { workspace: {} } } }, 'virtual.uat.servers.workspace: the config has no "workspace" section')
  one({ uat: { servers: { a: true } } }, 'virtual.uat.servers.a: must be an object')
  // The keys of later slices are unknown keys today, so a view that needs them never runs wider than its text.
  one({ uat: { servers: { a: {} }, toolz: {} } }, 'virtual.uat.toolz: unknown')
  one({ uat: { servers: { a: { as: 'b' } } } }, 'virtual.uat.servers.a.as: unknown')
})

test('a narrowed config holds the servers, bridges, aliases and Workspace of the view only', () => {
  const flat = config(
    {
      mcpServers: { a: SERVER, 'claude-code': SERVER },
      workspace: { roots: [{ path: '/work' }] },
      virtual: { one: { servers: { a: {} } }, all: { servers: { a: {}, 'claude-code': {}, workspace: {} } } },
    },
    { TOOLSCRIPT_SEARCH_ALIASES: '{"mine":"mcp__a__x","theirs":"mcp__claude-code__Read"}' },
  )
  const one = narrowConfig(flat, 'one')!
  assert.deepEqual([...one.servers.keys()], ['a'])
  assert.deepEqual([...one.bridges], [])
  assert.deepEqual(one.guards, { bridges: new Set(), workspace: false })
  assert.equal(one.workspace, undefined)
  assert.deepEqual([...one.searchAliases!.keys()], ['mine'])
  assert.equal(one.virtual!.name, 'one')
  assert.equal(one.policy, flat.policy)
  const all = narrowConfig(flat, 'all')!
  assert.deepEqual([...all.servers.keys()], ['a', 'claude-code', 'workspace'])
  assert.equal(all.workspace, flat.workspace)
  assert.equal(all.guards.workspace, true)
  assert.equal(narrowConfig(flat, 'none'), undefined)
  assert.equal(flat.virtual, undefined)
})

test('the flag wins over the variable, and an empty variable asks for no view', () => {
  assert.deepEqual(askedVirtual('a', { TOOLSCRIPT_VIRTUAL: 'b' }), { name: 'a', from: '--virtual' })
  assert.deepEqual(askedVirtual('', {}), { name: '', from: '--virtual' })
  assert.deepEqual(askedVirtual(undefined, { TOOLSCRIPT_VIRTUAL: 'b' }), { name: 'b', from: 'TOOLSCRIPT_VIRTUAL' })
  // Set but empty is asked for too, so the start refuses it: it never means the whole config.
  assert.deepEqual(askedVirtual(undefined, { TOOLSCRIPT_VIRTUAL: '' }), { name: '', from: 'TOOLSCRIPT_VIRTUAL' })
  assert.equal(askedVirtual(undefined, {}), undefined)
})

const file = (name: string, code: string, description = 'A function.') => ({
  file: `${name}.md`,
  text: `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`,
})
const FILES = [
  file('mine', `async () => call("mcp__a__x", {})`),
  file('byTools', `async () => tools.b.x({})`),
  file('byKey', `async () => tools["b"].x({})`),
  file('through', `async () => lib.byTools()`),
  file('quoted', `async () => call("mcp__a__x", { q: "mcp__b__x" })`),
  file('described', `async () => 1`, 'Reads what mcp__b__x gave.'),
  file('built', `async ({ k }) => call("mcp__" + k + "__x", {})`),
]

const viewOf = (servers: string[], hidden: string[]) =>
  ({
    name: 'one',
    servers: new Map(servers.map(k => [k, { from: k, tools: undefined }])),
    hidden: new Set(hidden),
    policy: [],
  }) as never

const named = (code: string, hidden = ['grafana-sit', 'workspace']) => {
  const dropped: string[] = []
  const kept = functionsInView(functionsOf([file('f', code)]), viewOf(['a'], hidden), name => dropped.push(name))
  assert.equal(dropped.length, 1 - kept.length)
  return kept.length === 0
}

test('a hidden key joined to mcp__ or __ hides a function too', () => {
  for (const code of [
    'async () => { const P = "mcp__grafana-sit"; return call(P + "__list_things", {}) }',
    'async () => { const P = "x"; return call(`${P}__list_things` + "grafana-sit__list_things") }',
    'async () => ["grafana-sit__list_things"].map(n => call("mcp__" + n, {}))',
    'async () => call("mcp" + "__grafana-sit__list_things", {})',
    'async () => "grafana-sit__"',
  ])
    assert.ok(named(code), code)
  // Only the server part of a name: a tool may be called as a hidden key is.
  assert.ok(!named('async () => call("mcp__a__search", {})', ['search']))
})

test('a dropped function comes with the key that hid it and the function that holds it', () => {
  const why: string[][] = []
  functionsInView(
    functionsOf([file('sit', 'async () => "grafana-sit"'), file('wrap', 'async () => lib.sit()')]),
    viewOf(['a'], ['grafana-sit']),
    (name, key, holder) => why.push([name, key, holder]),
  )
  assert.deepEqual(why.sort(), [
    ['sit', 'grafana-sit', 'sit'],
    ['wrap', 'grafana-sit', 'sit'],
  ])
})

test('a function whose code holds the key of a hidden server as a word is not in the view', () => {
  for (const code of [
    `async () => { const g = tools["grafana-sit"]; return await g.list_things({}) }`,
    `async () => tools?.["grafana-sit"].x()`,
    'async ({ server = "grafana-sit" }) => call(`mcp__${server}__list_things`)',
    `async () => call("mcp__grafana-sit__x", {})`,
    `async () => {\n  // as grafana-sit does it\n  return 1\n}`,
    `async () => 1 /* grafana-sit */`,
    `async () => call("mcp__workspace__read", {})`,
  ])
    assert.ok(named(code), code)
  for (const code of [
    `async () => { const tools = { items: [1] }; return tools.items.length }`,
    `async () => "grafana-sit2 my-grafana-sit grafana-sit_x workspaces"`,
    `async () => call("mcp__a__x", {})`,
  ])
    assert.ok(!named(code), code)
})

test('the text of an unknown view lists at most 10 names', () => {
  const names = Array.from({ length: 12 }, (_, i) => `v${i}`)
  const text = unknownViewText({ name: 'no', from: '--virtual' }, 'c.json', names)
  assert.match(text, /v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, and 2 more$/)
  assert.match(unknownViewText({ name: 'no', from: '--virtual' }, 'c.json', []), /It has none$/)
})

test('each fault text of a view names what to do', () => {
  const [error] = errorsOf({ mcpServers: { a: SERVER }, virtual: { uat: { servers: { workspace: {} } } } })
  assert.equal(error, 'virtual.uat.servers.workspace: the config has no "workspace" section')
})

test('the start gate of Skills sees the view: hidden functions alone attach no Skills', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-virtual-gate-'))
  try {
    const dir = path.join(home, '.toolscript-mcp', 'functions')
    fs.mkdirSync(dir, { recursive: true })
    // One hidden function, and one of no server that only takes it from lib.
    for (const f of [file('sit', 'async () => call("mcp__b__x", {})'), file('wrap', 'async () => lib.sit()')])
      fs.writeFileSync(path.join(dir, f.file), f.text)
    const sources = { home, bundledDir: path.join(home, 'none'), log: () => {} }
    const view = viewOf(['a'], ['b'])
    assert.notEqual(await someSkillApplies(sources, [{ serverKey: 'a' }]), false)
    assert.equal(await someSkillApplies(sources, [{ serverKey: 'a' }], undefined, view), false)
    const serving = skillsServing({
      config: {
        servers: new Map([['a', {}]]) as never,
        protocol: { value: 'auto', source: 'env', legacy: new Set(), unknown: { keys: [], more: 0 } },
        virtual: view,
      },
      sources,
      tools: () => new Map(),
    })
    assert.equal(await serving, undefined)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('a view has the functions that write its tools only, also through another function', () => {
  const view = viewOf(['a'], ['b'])
  assert.deepEqual(
    functionsInView(functionsOf(FILES), view).map(f => f.name),
    ['built', 'mine'],
  )
  assert.equal(functionsInView(functionsOf(FILES), undefined).length, FILES.length)
  const skills = describeSkills({ hints: [], functions: FILES, targets: [{ serverKey: 'a' }], view })
  assert.deepEqual(
    skills.functions.map(f => f.name),
    ['built', 'mine'],
  )
})

test('a run-log line keeps the name of the view', () => {
  const input = {
    now: new Date(0),
    id: '1',
    ms: 1,
    ending: 'done' as const,
    chars: 1,
    calls: [],
    known: new Set<string>(),
  }
  const read = parseRunLine(runLine(runRecord({ ...input, virtual: 'uat' })).trim())
  assert.ok(typeof read === 'object')
  assert.equal(read.virtual, 'uat')
  assert.equal(runRecord(input).virtual, undefined)
})

test('run and functions try never fall back to the whole config for a view that cannot be had', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-virtual-home-'))
  const config = path.join(home, 'config.json')
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { a: SERVER }, virtual: { uat: { servers: { a: {} } } } }))
  const printed: string[] = []
  const io = {
    env: { TOOLSCRIPT_VIRTUAL: 'prod' },
    platform: process.platform,
    home,
    version: '0.0.0',
    launch: { kind: 'npx' as const },
    print: (line: string) => printed.push(line),
    write: async () => true,
  }
  const draft = path.join(import.meta.dirname, 'fixtures', 'virtual-draft.md')
  const commands = [
    () => runRun(['--fn', 'x', '--config', config], io),
    () => runFunctions(['try', draft, '--config', config], io),
  ]
  try {
    for (const run of commands) {
      printed.length = 0
      assert.equal(await run(), 1)
      assert.match(printed.join('\n'), /has no virtual server "prod"/)
      printed.length = 0
      io.env = { TOOLSCRIPT_VIRTUAL: '' }
      assert.equal(await run(), 1)
      assert.match(printed.join('\n'), /TOOLSCRIPT_VIRTUAL is set but empty/)
      io.env = { TOOLSCRIPT_VIRTUAL: 'prod' }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('a client entry selects a view only when it starts toolscript-mcp, by its flag or else its variable', () => {
  const of = (command: string, args: string[], env: Record<string, string> = {}) => selectedView({ command, args, env })
  assert.deepEqual(of('cmd', ['/c', 'npx -y toolscript-mcp@1.1.7 --virtual "uat"']), { view: 'uat' })
  assert.deepEqual(of('node', ['C:\\src\\toolscript-mcp\\dist\\host\\main.js', '--virtual=uat']), { view: 'uat' })
  assert.deepEqual(of('toolscript-mcp', [], { TOOLSCRIPT_VIRTUAL: 'down' }), { view: 'down' })
  assert.deepEqual(of('npx', ['toolscript-mcp']), { view: undefined })
  assert.equal(of('npx', ['my-toolscript-mcp', '--virtual', 'uat']), undefined)
})

test('a view is warned of a tool by its whole name, and a pin is old when no version of it reaches the views', () => {
  const parsed = config({ mcpServers: { a: SERVER }, virtual: { uat: { servers: { a: {} } } } })
  const view = parsed.virtuals!.get('uat')!
  assert.deepEqual(
    viewWarnings(view, parsed, () => ['fetch_issue', 'execution_log', 'list_shells']),
    [],
  )
  const [warning] = viewWarnings(view, parsed, () => ['run_command', 'Fetch', 'get_thing'])
  assert.match(warning!, /: run_command, Fetch$/)
  const pinned = (spec: string) => oldPin('npx', [`toolscript-mcp@${spec}`], VIRTUAL_SINCE)
  for (const spec of ['1.1.6', '~1.0.0', '1.0', '0.9.0']) assert.equal(pinned(spec), spec)
  for (const spec of ['1.1.7', '^1.1.0', '~1.1.0', '1', 'latest']) assert.equal(pinned(spec), undefined, spec)
})

test('the config of a client entry never touches a network path, and another program is not looked at', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-virtual-unc-'))
  const file = path.join(home, 'config.json')
  const UNC = '\\\\host.invalid\\s\\c.json'
  const entry = (...args: string[]) => ({ command: 'npx', args })
  const mcpServers = {
    other: entry('x', '--config', path.join(home, 'other.json')),
    // The network paths are those of Windows: elsewhere a look at them contacts no host.
    ...(process.platform === 'win32' && {
      slashes: entry('toolscript-mcp', '--config', '//host.invalid/s/c.json'),
      env: { ...entry('toolscript-mcp'), env: { TOOLSCRIPT_CONFIG: UNC } },
    }),
    mine: entry('toolscript-mcp', '--config', file),
  }
  try {
    fs.writeFileSync(path.join(home, '.mcp.json'), JSON.stringify({ mcpServers }))
    const touched: string[] = []
    const { launches } = await clientLaunches(
      { root: home, file, home, platform: process.platform, env: { CODEX_HOME: path.join(home, '.codex') } },
      p => {
        touched.push(p)
        return p
      },
    )
    assert.deepEqual(
      launches.map(l => l.launch.name),
      ['mine'],
    )
    assert.ok(touched.includes(file))
    assert.deepEqual(
      touched.filter(p => p !== file),
      [],
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('a client entry of toolscript-mcp is known by its cmd form, and two --virtual flags are no view', () => {
  const of = (command: string, args: string[]) => selectedView({ command, args, env: {} })
  for (const command of ['toolscript-mcp.cmd', 'C:\\npm\\toolscript-mcp.ps1', '/usr/bin/toolscript-mcp.exe'])
    assert.deepEqual(of(command, ['--virtual', 'uat']), { view: 'uat' })
  assert.deepEqual(of('npx', ['--package=toolscript-mcp@1.1.7', 'x', '--virtual=uat']), { view: 'uat' })
  assert.deepEqual(of('toolscript-mcp', ['--virtual=uat', '--virtual', 'down']), { twice: true })
})

test('a pin is old when no version of its range reaches the views, and a form that is not understood is not checked', () => {
  const pin = (...args: string[]) => pinState('npx', args, VIRTUAL_SINCE)
  const old = ['<1.1.7', '<=1.1.6', '>=1.0.0 <1.1.7', '>= 1.0.0 < 1.1.7', '1.0.0 - 1.1.6', '1.1.6 || <1.0', '<1.1']
  for (const spec of old) {
    assert.deepEqual(pin(`toolscript-mcp@${spec}`), { old: spec }, spec)
    assert.deepEqual(pin(`--package=toolscript-mcp@${spec}`), { old: spec }, spec)
  }
  assert.deepEqual(pinState('cmd', ['/c', 'npx -y "toolscript-mcp@<1.1.7" --virtual uat'], VIRTUAL_SINCE), {
    old: '<1.1.7',
  })
  assert.deepEqual(pin('toolscript-mcp@1.1.5 '), { old: '1.1.5' })
  for (const spec of ['<=1.1.7', '<1.2', '>=1.0.0', '1.1.6 || 1.1.7', '>=1.1.0 <2', 'latest', '*'])
    assert.equal(pin(`toolscript-mcp@${spec}`), undefined, spec)
  for (const spec of ['next', 'file:../x', '${VERSION}', '1.1.7-rc.1', 'github:a/b'])
    assert.equal(pin(`toolscript-mcp@${spec}`), 'unknown', spec)
})

test(
  'the package.json of an installed copy is not read through a link to another computer',
  {
    skip: process.platform !== 'win32',
  },
  async t => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-virtual-copy-')))
    const file = path.join(home, 'config.json')
    const before = process.cwd()
    try {
      const outside = path.join(home, 'outside')
      fs.mkdirSync(outside)
      fs.writeFileSync(path.join(outside, 'package.json'), '{"name":"toolscript-mcp","version":"1.1.6"}')
      fs.symlinkSync(outside, path.join(home, 'toolscript-mcp'), 'junction')
      const config = { mcpServers: { s: { command: 'node' } }, virtual: { uat: { servers: { s: {} } } } }
      fs.writeFileSync(file, JSON.stringify(config))
      const main = path.join(home, 'toolscript-mcp', 'dist', 'host', 'main.js')
      const mine = { command: 'node', args: [main, '--config', file] }
      fs.writeFileSync(path.join(home, '.mcp.json'), JSON.stringify({ mcpServers: { mine } }))
      t.mock.method(fs, 'readlinkSync', () => '\\\\host.invalid\\share')
      const opened: string[] = []
      const open = fs.openSync
      t.mock.method(fs, 'openSync', (name: string, ...rest: [number]) => {
        opened.push(name)
        return open(name, ...rest)
      })
      process.chdir(home)
      let out = ''
      const env = { CODEX_HOME: path.join(home, '.codex') }
      const io = { env, platform: process.platform, home, print: (text: string) => void (out += text) }
      assert.equal(await runVirtual(['check', '--config', file], io as never), 0, out)
      assert.match(out, /not checked: the version that the entry "mine"/)
      assert.deepEqual(
        opened.filter(name => name.endsWith('package.json')),
        [],
      )
    } finally {
      process.chdir(before)
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)

test('a command line is read by its words, a path with a space as one', () => {
  const copies = (command: string, ...args: string[]) => installedCopies({ command, args })
  for (const [command, ...args] of [
    ['C:/u/John Smith/npm/toolscript-mcp.cmd'],
    ['cmd', '/c', 'C:/u/John Smith/npm/toolscript-mcp.cmd'],
    ['cmd', '/c', '"C:/u/John Smith/npm/toolscript-mcp.cmd" --virtual uat'],
    ['pwsh', '-File', 'C:/u/John Smith/npm/toolscript-mcp.ps1'],
  ] as const)
    assert.equal(copies(command!, ...args)?.[0], 'C:/u/John Smith/npm/node_modules/toolscript-mcp', command)
  assert.equal(
    copies('node', 'C:/u/John Smith/npm/node_modules/toolscript-mcp/dist/host/main.js')?.[0],
    'C:/u/John Smith/npm/node_modules/toolscript-mcp',
  )
  assert.equal(copies('npx', '-y', 'toolscript-mcp'), undefined)
  assert.equal(copies('cmd', '/c', 'npx -y toolscript-mcp --virtual uat'), undefined)
  // What runs cannot be told: it is not checked.
  assert.deepEqual(copies('node', 'C:/u/toolscript-mcp/cli.js'), [])
  assert.deepEqual(copies('wrapper', 'toolscript-mcp'), [])
})

test('only a version or a range is printed as a pin', () => {
  const pin = (spec: string) => pinState('npx', [`--package=toolscript-mcp@${spec}`], VIRTUAL_SINCE)
  for (const spec of ['1.1.6 MYTOKEN', '1.1.6 \u001b[2JSPOOF', '1.1.6 ||\nC: no problem found'])
    assert.equal(pin(spec), 'unknown', JSON.stringify(spec))
  assert.deepEqual(pin('1.0.0 ||\n 1.1.6'), { old: '1.0.0 || 1.1.6' })
})

const narrow = (view: object, flat: object = {}): Config =>
  narrowConfig(config({ mcpServers: { a: SERVER, b: SERVER }, ...flat, virtual: { one: view } }), 'one')!

test('tool globs and rules of a view parse, and each fault names its place', () => {
  const view = narrow({
    servers: { a: { tools: ['get_*', 'list'] }, b: {} },
    policy: [{ match: 'mcp__a__*', action: 'ask' }],
  }).virtual!
  assert.deepEqual(
    [...view.servers],
    [
      ['a', { from: 'a', tools: ['get_*', 'list'] }],
      ['b', { from: 'b', tools: undefined }],
    ],
  )
  assert.deepEqual(view.policy, [{ match: 'mcp__a__*', action: 'ask', index: 0, from: 'virtual.one.policy' }])
  const one = (extra: object, expected: string) => {
    const errors = errorsOf({ mcpServers: { a: SERVER }, virtual: { uat: { servers: { a: {} }, ...extra } } })
    assert.equal(errors.length, 1, errors.join('\n'))
    assert.ok(errors[0]!.startsWith(expected), errors[0])
  }
  const tools = (value: unknown) => ({ servers: { a: { tools: value } } })
  for (const value of ['get_*', [], [''], [1], ['mcp__a__get_*']])
    one(tools(value), 'virtual.uat.servers.a.tools: must be a list')
  one({ policy: {} }, 'virtual.uat.policy: must be an array')
  one({ policy: [{ match: 'mcp__a__x', action: 'allow' }] }, 'virtual.uat.policy[0].action: must be "deny" or "ask"')
  one({ policy: [{ match: 'x', action: 'deny' }] }, 'virtual.uat.policy[0].match: must be')
  one({ policy: [{ match: 'mcp__a__x', action: 'deny', why: 1 }] }, 'virtual.uat.policy[0]: 1 unknown key')
})

test('a view holds the tools that a glob of their server matches, by their exact case', () => {
  const view = narrow({ servers: { a: { tools: ['get_*', 'a?b'] } } }).virtual
  for (const name of ['get_x', 'get_', 'get_*', 'a?b']) assert.ok(inViewTool(view, 'a', name), name)
  for (const name of ['Get_x', 'GET_X', 'xget_x', 'axb']) assert.ok(!inViewTool(view, 'a', name), name)
  assert.ok(!inViewTool(view, 'b', 'get_x'))
  assert.ok(inViewTool(undefined, 'b', 'get_x'))
})

test('the stricter of the global rule and the view rules wins, and a view never allows', () => {
  const actions = ['allow', 'ask', 'deny'] as const
  const order = { allow: 0, ask: 1, deny: 2 }
  for (const global of actions)
    for (const own of ['ask', 'deny'] as const) {
      const c = narrow(
        { servers: { a: {} }, policy: [{ match: 'mcp__a__x', action: own }] },
        { policy: [{ match: 'mcp__a__*', action: global }] },
      )
      const got = decide(c.policy, c.guards, 'mcp__a__x').action
      assert.equal(got, order[global] > order[own] ? global : own, `${global} and ${own}`)
      assert.equal(decide(c.policy, c.guards, 'mcp__a__y').action, global)
    }
  // Order does not matter between the rules of a view: the strictest that matches counts.
  const both = narrow({
    servers: { a: {} },
    policy: [
      { match: 'mcp__a__*', action: 'ask' },
      { match: 'mcp__a__x', action: 'deny' },
    ],
  })
  assert.equal(decide(both.policy, both.guards, 'mcp__a__x').action, 'deny')
})

test('a refusal by a view names the rule of the view, and never offers an allow rule for its ask', () => {
  const c = narrow(
    {
      servers: { a: {} },
      policy: [
        { match: 'mcp__a__x', action: 'ask' },
        { match: 'mcp__a__y', action: 'deny' },
      ],
    },
    { policy: [{ match: 'mcp__*', action: 'allow' }] },
  )
  const check = (tool: string) => checkCall(c.policy, c.guards, new Set(), tool, new Set())
  const asked = check('mcp__a__x') as { ok: false; error: string; needs?: string }
  assert.equal(asked.ok, false)
  assert.match(asked.error, /virtual\.one\.policy\[0\]/)
  assert.doesNotMatch(asked.error, /add |no policy rule/)
  assert.equal(asked.needs, undefined)
  assert.equal(checkCall(c.policy, c.guards, new Set(['mcp__a__x']), 'mcp__a__x', new Set()).ok, true)
  assert.match((check('mcp__a__y') as { error: string }).error, /^denied by virtual\.one\.policy\[1\] /)
  const report = refusedReport({ ask: ['mcp__a__x'], interactive: [] }, 'unsupported', c.guards)
  assert.match(report, /virtual\.one\.policy\[0\]/)
  assert.doesNotMatch(report, /No policy rule allows|add \{/)
  const prompt = askText({ ask: ['mcp__a__x'], interactive: [] }, 'code', c.guards)
  assert.doesNotMatch(prompt, /no policy rule allows/)
  assert.match(prompt, /virtual\.one\.policy\[0\]/)
})

test('a function that writes a hidden tool is not in the view, however it writes it', () => {
  const view = narrow({ servers: { a: { tools: ['get_*'] } } }).virtual
  const files = [
    file('byCall', `async () => call("mcp__a__secret", {})`),
    file('byTools', `async () => tools.a.secret({})`),
    file('byKey', `async () => tools["a"]["secret"]({})`),
    file('word', `async () => ["secret", "mcp__a__get_x"]`, 'Searches for a secret.'),
    file('through', `async () => lib.byCall()`),
    file('described', `async () => 1`, 'Reads what mcp__a__secret gave.'),
    file('allowed', `async () => [call("mcp__a__get_x", {}), tools.a.get_y({})]`, 'Uses mcp__a__get_x.'),
    file('server', `async () => 1`, 'Reads mcp__a__* and nothing else.'),
    file('built', 'async ({ k }) => [call(`mcp__a__${k}`, {}), call("mcp__a__" + k, {})]'),
  ]
  assert.deepEqual(
    functionsInView(functionsOf(files), view).map(f => f.name),
    ['allowed', 'built', 'server', 'word'],
  )
})

test('the servers of a view list its tools only, in every state and in each link', async () => {
  const tool = (name: string) => ({ name, inputSchema: {} })
  const tools = [tool('get_x'), tool('Get_x'), tool('secret')]
  const states = [
    { key: 'a', status: 'connected', tools },
    { key: 'a', status: 'asleep', tools },
    { key: 'a', status: 'failed', reason: 'no' },
  ]
  const downstream = {
    states: () => states,
    client: async (key: string) => (key === 'a' ? { ok: true, tools, client: 1 } : { ok: false, reason: 'no' }),
  } as unknown as Downstream
  const view = narrow({ servers: { a: { tools: ['get_*'] } } }).virtual
  const narrowed = narrowDownstream(downstream, view)
  assert.deepEqual(
    narrowed.states().map(s => ('tools' in s ? s.tools.map(t => t.name) : s.status)),
    [['get_x'], ['get_x'], 'failed'],
  )
  const link = await narrowed.client('a' as ServerKey)
  assert.ok(link.ok)
  assert.deepEqual(
    link.tools.map(t => t.name),
    ['get_x'],
  )
  assert.equal(narrowDownstream(downstream, undefined), downstream)
  assert.equal(narrowDownstream(downstream, narrow({ servers: { a: {} } }).virtual), downstream)
})

test('a dropped function names the hidden tool, or the hidden server, and two names side by side both count', () => {
  const view = narrow({ servers: { a: { tools: ['get_*'] } } }).virtual
  const dropped = (code: string, description?: string) => {
    const got: string[][] = []
    functionsInView(functionsOf([file('f', code, description)]), view, (...args) => got.push(args))
    return got[0]?.[1]
  }
  assert.equal(dropped(`async () => call("mcp__a__secret", {})`), 'mcp__a__secret')
  assert.equal(dropped(`async () => 1`, 'Reads mcp__a__get_x/mcp__a__secret.'), 'mcp__a__secret')
  assert.equal(dropped(`async () => 1`, 'Reads mcp__a__get_x/mcp__b__x.'), 'b')
  assert.equal(dropped(`async () => call("mcp__b__x", {})`), 'b')
  assert.equal(dropped(`async () => call("mcp__a__get_x", {})`, 'Is mcp__a__get_x? Yes.'), undefined)
})

test('runs says that a rule of the view decided a call, and never advises an allow rule for it', () => {
  const c = narrow(
    {
      servers: { a: {} },
      policy: [
        { match: 'mcp__a__x', action: 'ask' },
        { match: 'mcp__a__y', action: 'deny' },
      ],
    },
    { policy: [{ match: 'mcp__a__z', action: 'deny' }] },
  )
  const call = (tool: string, decision: 'unapproved' | 'denied') =>
    markView({ tool, decision, ms: 0, ok: false, error: decision }, c.policy, c.guards)
  const calls = [call('mcp__a__x', 'unapproved'), call('mcp__a__y', 'denied'), call('mcp__a__z', 'denied')]
  assert.deepEqual(
    calls.map(l => l.view),
    [true, true, undefined],
  )
  // A tool that only the config asks for keeps the advice of the config.
  assert.equal(call('mcp__a__w', 'unapproved').view, undefined)
  const now = new Date(1000)
  const lines = (calls_: typeof calls) => {
    const known = new Set(calls_.map(l => l.tool))
    const record = runRecord({ now, id: '1', ms: 1, ending: 'refused', chars: 1, calls: calls_, known, virtual: 'one' })
    const read = parseRunLine(runLine(record).trim())
    return runsReport([read], { last: 1, now }, () => 'tools').lines.join('\n')
  }
  const view = lines(calls.slice(0, 2))
  assert.match(view, /unapproved: an ask rule of the virtual server/)
  assert.match(view, /denied: a deny rule of the virtual server/)
  assert.doesNotMatch(view, /add an allow rule/)
  assert.match(lines([call('mcp__a__w', 'unapproved')]), /add an allow rule/)
})

const globView = (servers: Record<string, string[] | undefined>, policy: Virtual['policy'] = []): Virtual => ({
  name: 'one',
  servers: new Map(
    Object.entries(servers).map(([k, tools]) => [k, { from: k, tools }]),
  ) as unknown as Virtual['servers'],
  hidden: new Set(),
  policy,
})

test('a name in a function: what follows a snake_case name of the view is prose, any other name is checked whole', () => {
  const view = globView({ a: ['get_x', 'repos/*'] })
  const kept = (code: string, description = 'A function.'): boolean =>
    functionsInView(functionsOf([file('f', code, description)]), view).length === 1
  for (const description of [
    'Reads mcp__a__get_x.items now.',
    'An mcp__a__get_x-based report.',
    'Uses mcp__a__get_x/more.',
    'Uses mcp__a__repos/get.',
    'Uses tools.a.get_x.',
  ])
    assert.ok(kept('async () => 1', description), description)
  assert.ok(kept('async () => call("mcp__a__repos/get", {})'))
  assert.ok(kept('async (p) => call("mcp__a__get_" + p, {})'))
  for (const [code, description] of [
    ['async (e) => "mcp__a__secret:" + e', 'A function.'],
    ['async (e) => "mcp__a__secret?" + e', 'A function.'],
    ['async () => 1', 'Reads what tools.a.secret gave.'],
    ['async () => 1', 'Reads mcp__a__secret-based data.'],
  ] as const)
    assert.ok(!kept(code, description), `${code} ${description}`)
  // A tool part of another style is one name: `repos.delete` is not `repos` and prose.
  assert.ok(
    !functionsInView(functionsOf([file('f', 'async () => tools.a["repos.delete"]({})')]), globView({ a: ['repos'] }))
      .length,
  )
})

test('a search alias of a hidden tool of a shown server is not in the view', () => {
  const made = narrowConfig(
    config(
      { mcpServers: { a: SERVER }, virtual: { v: { servers: { a: { tools: ['get_*'] } } } } },
      { TOOLSCRIPT_SEARCH_ALIASES: JSON.stringify({ shown: 'mcp__a__get_x', hidden: 'mcp__a__secret' }) },
    ),
    'v',
  )!
  assert.deepEqual([...made.searchAliases!.keys()], ['shown'])
})

test('a list of a server is filtered one time for a view, and a new list again', () => {
  const view = globView({ a: ['get_*'] })
  const tools = [{ name: 'get_x' }, { name: 'secret' }]
  const state = { key: 'a', status: 'connected', tools } as unknown as ServerState
  const shown = () => narrowStates([state], view)[0] as { tools: unknown }
  assert.deepEqual(shown().tools, [{ name: 'get_x' }])
  assert.equal(shown().tools, shown().tools)
  const next = { ...state, tools: [...tools, { name: 'get_y' }] } as ServerState
  assert.deepEqual((narrowStates([next], view)[0] as { tools: unknown }).tools, [{ name: 'get_x' }, { name: 'get_y' }])
})

test('each clause that names a Workspace tool is in a text of the Workspace, and with no view no text changes', () => {
  const sources = [
    'src/core/workspace.ts',
    'src/core/task.ts',
    'src/host/workspace/provider.ts',
    'src/host/workspace/confined.ts',
    'src/host/workspace/task.ts',
  ]
    .map(f => fs.readFileSync(f, 'utf8'))
    .join('\n')
  const table =
    sources.slice(0, sources.indexOf('export const NAMING')) + sources.slice(sources.indexOf('export const viewText'))
  for (const [tool, named] of NAMING) assert.ok(table.includes(named), `${tool}: ${named}`)
  const all = JSON.stringify(WORKSPACE_TOOLS)
  assert.equal(viewText(all, undefined), all)
  assert.equal(viewText(all, workspaceShows(globView({ workspace: undefined }))), all)
})

test('doctor in a view: a view rule or glob that matches nothing is a warning, and no line names a hidden tool', () => {
  const state = {
    key: 'a',
    status: 'connected',
    tools: [{ name: 'get_x' }, { name: 'secret', _meta: { 'anthropic/requiresUserInteraction': true } }],
  } as unknown as ServerState
  const view = globView({ a: ['get_*', 'Get_*'] }, [
    { match: 'mcp__a__gte_*', action: 'ask', index: 0, from: 'virtual.one.policy' },
    { match: 'mcp__a__get_x', action: 'ask', index: 1, from: 'virtual.one.policy' },
  ])
  const policy = [
    { match: 'mcp__a__*', action: 'allow', index: 0 },
    { match: 'mcp__a__secret', action: 'deny', index: 1 },
  ] as const
  const guards = { bridges: new Set<ServerKey>(), workspace: false, view: view.policy }
  const texts = policyFindings(policy, guards, [state], view).map(f => `${f.status} ${f.detail}`)
  assert.equal(texts.filter(t => t.includes('matches no tool')).length, 2, texts.join('\n'))
  assert.match(texts.join('\n'), /virtual\.one\.policy\[0\].*mcp__a__gte_\*.*matches no tool/)
  assert.match(texts.join('\n'), /virtual\.one\.servers\.a\.tools: "Get_\*" matches no tool/)
  assert.doesNotMatch(texts.join('\n'), /secret/)
})

test('login in a view counts the tools that the view has', async () => {
  const fake = await startFake()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-virtual-login-'))
  try {
    const file = path.join(home, 'config.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { fake: { type: 'http', url: fake.url, oauth: {} } },
        virtual: { v: { servers: { fake: { tools: ['nothing'] } } } },
      }),
    )
    const lines: string[] = []
    const code = await runLogin(['fake', '--config', file], {
      env: { TOOLSCRIPT_VIRTUAL: 'v' },
      platform: process.platform,
      home,
      version: '0',
      print: t => void lines.push(t),
      open: url =>
        void (async () => {
          const answer = await fetch(url, { redirect: 'manual' })
          await fetch(new URL(answer.headers.get('location') ?? ''))
        })(),
    })
    assert.equal(code, 0, lines.join('\n'))
    assert.match(lines.join('\n'), /\b0 tools\b/)
  } finally {
    for (const server of servers) (server.closeAllConnections(), server.close())
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('two servers that share one tool list each get the tools of their own globs', () => {
  const view = globView({ one: ['get_*'], two: ['secret_*'] })
  const tools = [{ name: 'get_a' }, { name: 'secret_b' }]
  const states = ['one', 'two'].map(k => ({ key: k, status: 'asleep', tools }) as unknown as ServerState)
  assert.deepEqual(
    narrowStates(states, view).map(s => (s as { tools: unknown }).tools),
    [[{ name: 'get_a' }], [{ name: 'secret_b' }]],
  )
})

test('a quoted name in the code of a function is read whole, with no prose exception', () => {
  const view = globView({ a: ['get_x'] })
  const kept = (code: string): boolean => functionsInView(functionsOf([file('f', code)]), view).length === 1
  for (const code of [
    'async () => call("mcp__a__get_x.delete", {})',
    "async () => call('mcp__a__get_x-all', {})",
    'async () => call(`mcp__a__get_x/all`, {})',
    'async () => tools.a["get_x.delete"]({})',
  ])
    assert.ok(!kept(code), code)
  assert.ok(kept('async () => call("mcp__a__get_x", {})'))
  assert.ok(kept('async () => (await call("mcp__a__get_x", {})).items // of mcp__a__get_x.items'))
  assert.ok(kept('async () => tools.a.get_x({})'))
})

test('a view drops each bullet of a bundled hint that names a hidden tool, and no line of the person', () => {
  const bundled = {
    scope: 'bundled' as const,
    file: 'jira.md',
    text: '---\nservers: [Jira]\n---\n- Use a cloudId.\n- Read with getJiraIssue.\n  searchJiraIssuesUsingJql lags.\n- Call atlassianUserInfo.\n',
  }
  const own = { ...bundled, scope: 'user' as const }
  const shown = (globs: string[], files = [bundled, own]) => viewHints(files, globView({ jira: globs }))
  assert.equal(viewHints([bundled], undefined)[0], bundled)
  assert.equal(shown(['*'])[0], bundled)
  assert.equal(shown(['getJiraIssue'])[0]!.text, '---\nservers: [Jira]\n---\n- Use a cloudId.\n')
  assert.equal(shown(['getJiraIssue'])[1], own)
  assert.deepEqual(
    shown(['other'], [{ ...bundled, text: '---\nservers: [Jira]\n---\n- Read with getJiraIssue.\n' }]),
    [],
  )
})

test('each tool that a bundled hint names is in the list that a view reads', () => {
  // The words of a bundled hint that look like a tool name and are not one.
  const other = new Set(['cloudId', 'data', 'extra_columns', 'use_log_patterns', 'graphqlErrorCode', 'from', 'to'])
  for (const name of fs.readdirSync('hints').filter(f => f.endsWith('.md'))) {
    const words =
      fs.readFileSync(path.join('hints', name), 'utf8').match(/\b[a-z]+(?:_[a-z]+|[A-Z][a-z0-9]*)+\b/g) ?? []
    for (const word of words) assert.ok(HINTED_TOOLS.includes(word) || other.has(word), `${name}: ${word}`)
  }
})

const HINT_VIEW = globView({ tracker: ['get*', 'notes.search', 'search'] })
const LISTED = ['getJiraIssue', 'get_thing_1', 'get', 'get-secret', 'search', 'notes.search', 'secret_export']
const missingIn = (text: string, listed: readonly string[] | undefined = LISTED) =>
  missingName(HINT_VIEW, text, () => listed)

test('a hint: the marks of Markdown around a full tool name are no pattern', () => {
  for (const [open, close] of [
    ['*', '*'],
    ['**', '**'],
    ['_', '_'],
    ['***', '***'],
    ['_**', '**_'],
  ]) {
    const hidden = `Use ${open}mcp__tracker__secret_export${close} for a report.`
    assert.equal(missingIn(hidden), 'mcp__tracker__secret_export', hidden)
    assert.equal(missingIn(`Use ${open}mcp__tracker__secret_export.${close}`), 'mcp__tracker__secret_export', hidden)
    assert.equal(missingIn(`Use ${open}mcp__tracker__get_thing_1${close}.`), undefined, open)
    assert.equal(missingIn(`Use ${open}mcp__tracker__get_*${close} first.`), undefined, open)
  }
  assert.equal(missingIn('Use mcp__tracker__get_* first.'), undefined)
  // The bold phrase opens before other words and closes after the name.
  for (const text of ['**Never call mcp__tracker__secret_export**', '**Use mcp__tracker__secret_export.** It is fast.'])
    assert.equal(missingIn(text), 'mcp__tracker__secret_export', text)
  assert.equal(missingIn('**Use mcp__tracker__get_***'), undefined)
})

test('a hint: a part of a name that ends before . / or - can be the tool, and a hidden tool gets the answer of none', () => {
  for (const text of [
    'Read mcp__tracker__getJiraIssue.fields.status',
    'Use mcp__tracker__getJiraIssue/searchJira...',
    'A mcp__tracker__search-based query.',
    'Read mcp__tracker__notes.search.items',
  ])
    assert.equal(missingIn(text), undefined, text)
  assert.equal(missingIn('Use mcp__tracker__secret_export.items'), 'mcp__tracker__secret_export.items')
  // The server has get-secret and no get-based. The view hides the first, and the answer does not tell them apart.
  const hidden = globView({ tracker: ['get'] })
  for (const listed of [LISTED, ['get'], undefined])
    for (const text of ['Use mcp__tracker__get-secret.', 'Use mcp__tracker__get-based.'])
      assert.equal(
        missingName(hidden, text, () => listed),
        undefined,
        text,
      )
  // A server that is not listed now is checked by the globs.
  assert.equal(
    missingName(HINT_VIEW, 'mcp__tracker__search-based', () => undefined),
    undefined,
  )
  assert.equal(
    missingName(HINT_VIEW, 'mcp__tracker__secret_export', () => undefined),
    'mcp__tracker__secret_export',
  )
})

test('a run of a tool of a view gets no advice to change the program', () => {
  const written = new Set<string>()
  const notes = [
    approvalNote(['mcp__a__b'], true, false, undefined, true),
    interactiveNote(['mcp__a__b'], { written, fixed: true }),
  ]
  for (const note of notes) {
    assert.match(note, /A name built while the program runs is never asked\./)
    assert.doesNotMatch(note, /call\("|run again/)
  }
  assert.match(interactiveNote(['mcp__a__b'], { written }), /as a string in call\("/)
})
