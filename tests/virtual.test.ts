// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md), the pure parts and the two commands that run a program with no
// server. The built server is tests/virtual.e2e.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig, type Config } from '../src/core/config.ts'
import { functionsOf } from '../src/core/functions.ts'
import { parseRunLine, runLine, runRecord } from '../src/core/runlog.ts'
import { describeSkills } from '../src/core/skills.ts'
import { askedVirtual, unknownViewText, functionsInView, narrowConfig } from '../src/core/virtual.ts'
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
    [...virtuals!.values()].map(v => [v.name, [...v.servers]]),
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
  one({ uat: { servers: { a: {} }, policy: [{ match: 'mcp__a__*', action: 'allow' }] } }, 'virtual.uat.policy: unknown')
  one({ uat: { servers: { a: {} }, tools: {} } }, 'virtual.uat.tools: unknown')
  one({ uat: { servers: { a: { tools: ['get_*'] } } } }, 'virtual.uat.servers.a.tools: unknown')
  one({ uat: { servers: { a: { from: 'a' } } } }, 'virtual.uat.servers.a.from: unknown')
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
  ({ name: 'one', servers: new Set(servers), hidden: new Set(hidden) }) as never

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
