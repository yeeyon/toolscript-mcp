// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md) on the built host (dist/host/main.js), with the raw client of C0 and no
// SDK. Run `npm run build` first.
//
//   node tests/virtual.e2e.mjs [--old <folder of a built older version>]...
//
// Every case runs on a `legacy` connection and on a 2026-07-28 one. The config has 14 fake servers of 61 tools each (two twins among
// them), one server that cannot start and one HTTP server with no login. With `--old` (a built 1.1.6, or the npm package of 1.1.5):
// each older version exits non-zero on a config with a view and on `--virtual`, and the 1.1.6 one gives the same bytes as this build
// without a view. Every process has a temp HOME, USERPROFILE, APPDATA and TMP. Every wait ends at an event or a deadline.

import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const SERVER = path.join(ROOT, 'tests', 'virtual-server.mjs')
const OLD = process.argv.flatMap((a, i) => (a === '--old' ? [path.resolve(process.argv[i + 1])] : []))

const folders = []
const children = new Set()
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-virtual-${name}-`)))
  folders.push(dir)
  return dir
}

// The HTTP server that wants a login that nobody did.
const locked = http.createServer((req, res) => {
  res.writeHead(401, { 'WWW-Authenticate': 'Bearer' })
  res.end()
})
await new Promise(resolve => locked.listen(0, '127.0.0.1', resolve))
const LOCKED_URL = `http://127.0.0.1:${locked.address().port}/mcp`

const MANY = [
  'grafana-sit',
  'grafana-uat',
  'github-work',
  'github-personal',
  'tracker',
  ...Array.from({ length: 9 }, (_, i) => `extra-${i + 1}`),
]
const IN_UAT = ['grafana-uat', 'tracker']
const HIDDEN = [...MANY.filter(k => !IN_UAT.includes(k)), 'broken', 'locked']
/** A hidden server key as a whole word: `grafana-sit` is not in `grafana-uat`, and `extra-1` is not in `extra-10`. */
const HIDDEN_WORD = new RegExp(`(?<![A-Za-z0-9-])(?:${HIDDEN.join('|')})(?![A-Za-z0-9-])`)

const VIRTUAL = {
  uat: { description: 'Work, UAT', servers: Object.fromEntries(IN_UAT.map(k => [k, {}])) },
  down: { servers: { broken: {}, locked: {}, tracker: {} } },
}

const POLICY = [
  { match: 'mcp__*__get_thing_60', action: 'deny' },
  { match: 'mcp__*__get_thing_59', action: 'ask' },
  { match: 'mcp__grafana-sit__*', action: 'allow' },
  { match: 'mcp__*', action: 'allow' },
]

const fn = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${body}\n\`\`\`\n`

/** A config folder, a HOME with saved functions and hints, and one call log for each fake server. */
const setup = ({ virtual = true } = {}) => {
  const home = tempDir('home')
  const logs = tempDir('logs')
  const tmp = tempDir('tmp')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const mcpServers = Object.fromEntries(
    MANY.map(k => [k, { command: process.execPath, args: [SERVER], env: { BENCH_LOG: path.join(logs, k) } }]),
  )
  mcpServers.broken = { command: process.execPath, args: [path.join(logs, 'no-such-script.mjs')] }
  mcpServers.locked = { type: 'http', url: LOCKED_URL, oauth: {} }
  const file = path.join(tempDir('config'), 'config.json')
  fs.writeFileSync(file, JSON.stringify({ mcpServers, policy: POLICY, ...(virtual && { virtual: VIRTUAL }) }))
  const functions = path.join(home, '.toolscript-mcp', 'functions')
  fs.mkdirSync(functions, { recursive: true })
  fs.writeFileSync(
    path.join(functions, 'seen.md'),
    fn('seenThings', 'List things of UAT.', `async () => await call("mcp__grafana-uat__list_things", {})`),
  )
  fs.writeFileSync(
    path.join(functions, 'sit.md'),
    fn(
      'sitThings',
      'List things of the other environment.',
      `async () => await call("mcp__grafana-sit__list_things", {})`,
    ),
  )
  // Hidden through another function, and through the tools object.
  fs.writeFileSync(
    path.join(functions, 'wrap.md'),
    fn('wrapsIt', 'List things twice.', `async () => await lib.sitThings()`),
  )
  fs.writeFileSync(
    path.join(functions, 'obj.md'),
    fn('byObject', 'List things by object.', `async () => await tools["github-work"].list_things({})`),
  )
  const hints = path.join(home, '.toolscript-mcp', 'hints')
  fs.mkdirSync(hints, { recursive: true })
  fs.writeFileSync(path.join(hints, 'github-work.md'), '---\nservers: [github-work]\n---\n- Work account note.\n')
  fs.writeFileSync(path.join(hints, 'tracker.md'), '---\nservers: [tracker]\n---\n- Tracker note.\n')
  return { home, logs, tmp, file }
}

const envOf = (s, extra) => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]
  return {
    ...env,
    HOME: s.home,
    USERPROFILE: s.home,
    APPDATA: path.join(s.home, 'AppData', 'Roaming'),
    TMPDIR: s.tmp,
    TEMP: s.tmp,
    TMP: s.tmp,
    TOOLSCRIPT_SHARE: '0',
    ...extra,
  }
}

const spawnHost = (s, { main = MAIN, args = [], env = {} } = {}) => {
  const child = spawn(process.execPath, [main, '--config', s.file, ...args], {
    env: envOf(s, env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  child.stdin.on('error', () => {})
  let stderr = ''
  child.stderr.on('data', d => (stderr = (stderr + d).slice(-20_000)))
  // 'close' and not 'exit': the whole of stderr is read by then.
  const exited = new Promise(resolve => child.once('close', code => resolve(code)))
  return { child, exited, stderr: () => stderr }
}

/** A session of one era. `ask(method, params)` gives the result; `seen` holds every answer as text. */
const open = async (s, era, options = {}) => {
  const host = spawnHost(s, { ...options, env: { TOOLSCRIPT_PROTOCOL: era, ...options.env } })
  const transport = streamTransport(host.child.stdout, host.child.stdin)
  const client = createClient(transport, { capabilities: CLAUDE_CODE_CAPABILITIES, timeoutMs: 60_000 })
  const seen = []
  const ask = async (method, params = {}) => {
    const reply = await (era === 'legacy' ? client.legacyRequest(method, params) : client.request(method, params))
    assert.ok(reply.error === undefined, `${method}: ${JSON.stringify(reply.error)}`)
    seen.push(JSON.stringify(reply.result))
    return reply.result
  }
  const opening = era === 'legacy' ? (await client.legacyOpen()).result : await ask('server/discover')
  if (era === 'legacy') seen.push(JSON.stringify(opening))
  const textOf = async (name, args) => (await ask('tools/call', { name, arguments: args })).content[0].text
  return {
    ...host,
    opening,
    ask,
    seen,
    search: query => textOf('search_tools', { query }),
    run: code => textOf('run_code', { code }),
    close: async () => {
      client.close()
      await within(host.exited, 30_000, 'the host exit')
    },
  }
}

const started = s => MANY.filter(k => fs.existsSync(path.join(s.logs, `${k}.first`)))
const called = (s, key) => fs.existsSync(path.join(s.logs, key))
/** The text of an answer with what differs between two processes masked: kept numbers, times and temp folders. */
const masked = (s, text) =>
  text
    // The login command of a server with no login names the config file.
    .replaceAll(s.file.replaceAll('\\', '/'), '<config>')
    .replaceAll(JSON.stringify(s.home).slice(1, -1), '<home>')
    .replace(/#\d{6,}/g, '#<n>')
    .replace(/recall\(\d{6,}\)/g, 'recall(<n>)')
    .replace(/\d+ ms/g, '<ms> ms')
    // The login command names the build that runs, which differs between this build and an older one.
    .replace(/node \S+\/main\.js/g, 'node <main>')
    // Whether the broken server is in its retry pause, and for how long, goes by the clock.
    .replace(/\.? toolscript-mcp tries again on next use[^\\]*?\d+ s/g, '')

const PROGRAMS = [
  `return await call("mcp__grafana-uat__list_things", {})`,
  `return await Promise.all(["grafana-uat","tracker"].map(k => call("mcp__" + k + "__get_thing_1", {})))`,
  `return await call("mcp__tracker__get_thing_60", {})`,
  `return await call("mcp__tracker__get_thing_59", {})`,
  `return await call("mcp__nosuch__list_things", {})`,
  `return await lib.seenThings()`,
]

/** What the model reads of a session without a view. */
const transcript = async (s, era, options) => {
  const host = await open(s, era, options)
  try {
    const out = [
      JSON.stringify(host.opening).replace(/"version":"[^"]*"/, '"version":"<v>"'),
      JSON.stringify((await host.ask('tools/list')).tools),
    ]
    for (const query of ['', 'grafana-sit', 'list things', 'nosuchword']) out.push(await host.search(query))
    for (const code of PROGRAMS) out.push(await host.run(code))
    return out.map(t => masked(s, t))
  } finally {
    await host.close()
  }
}

const firstDiff = (a, b) => {
  const i = a.findIndex((t, n) => t !== b[n])
  if (i < 0) return ''
  let j = 0
  while (a[i][j] === b[i]?.[j]) j++
  return `item ${i} at ${j}: ${a[i].slice(j - 120, j + 160)} <=> ${b[i]?.slice(j - 120, j + 160)}`
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

for (const era of ['legacy', 'auto']) {
  test(`(a) ${era}: a config with views and no flag gives the bytes of the same config without them`, async () => {
    const plain = await transcript(setup({ virtual: false }), era)
    const viewed = await transcript(setup(), era)
    assert.equal(firstDiff(viewed, plain), '')
    assert.deepEqual(viewed, plain)
    for (const dir of OLD.filter(d => versionOf(d) === '1.1.6')) {
      const base = await transcript(setup({ virtual: false }), era, { main: path.join(dir, 'dist', 'host', 'main.js') })
      assert.equal(firstDiff(plain, base), '', 'this build and 1.1.6 differ without a view')
      assert.deepEqual(plain, base)
    }
  })

  test(`(b) ${era}: only the servers of the view start, and every text names only them`, async () => {
    const s = setup()
    const host = await open(s, era, { args: ['--virtual', 'uat'] })
    let texts
    try {
      await host.ask('tools/list')
      const overview = await host.search('')
      assert.match(overview, /grafana-uat/)
      assert.match(overview, /tracker/)
      for (const query of ['list things', 'note', 'seenThings', 'sitThings', 'other environment'])
        await host.search(query)
      const hinted = await host.search('tracker')
      assert.match(hinted, /Tracker note/)
      assert.doesNotMatch(await host.search('github-work'), /Work account note/)
      const functions = await host.search('things')
      assert.match(functions, /lib\.seenThings/)
      assert.doesNotMatch(functions, /sitThings|wrapsIt|byObject/)
      if (era === 'auto') {
        const { skills } = await host.ask('skills/list')
        const texts = [JSON.stringify(skills)]
        for (const skill of skills) texts.push(JSON.stringify(await host.ask('resources/read', { uri: skill.uri })))
        const all = texts.join('\n')
        assert.match(all, /tracker/)
        assert.match(all, /seenThings/)
        assert.doesNotMatch(all, /sitThings|wrapsIt|byObject|github-work/)
      }
      texts = host.seen.join('\n')
    } finally {
      await host.close()
    }
    assert.deepEqual(started(s), IN_UAT)
    // A query is echoed in an answer about it, and the server that was asked for is not listed.
    assert.doesNotMatch(texts.replaceAll('\\"github-work\\"', ''), HIDDEN_WORD)
  })

  test(`(c) ${era}: a hidden name, literal or built, is a name that no server lists, and reaches no server`, async () => {
    const s = setup()
    const host = await open(s, era, { args: ['--virtual', 'uat'] })
    try {
      await host.search('')
      const pairs = [
        key => `return await call("mcp__${key}__list_things", {})`,
        key =>
          `const k = ["${key.slice(0, 3)}", "${key.slice(3)}"].join(""); return await call("mcp__" + k + "__list_things", {})`,
        key => `try { return await call("mcp__${key}__list_things", {}) } catch (e) { return e.message }`,
        key => `return await tools["${key}"].list_things({})`,
      ]
      // Two hidden servers against two names of the same length that no config holds.
      for (const [hidden, unknown] of [
        ['grafana-sit', 'grafana-nix'],
        ['github-work', 'github-nope'],
      ])
        for (const program of pairs) {
          const got = masked(s, await host.run(program(hidden)))
          const none = masked(s, await host.run(program(unknown)))
          assert.equal(
            got.replaceAll(hidden, '<s>').replaceAll(hidden.slice(3), '<t>'),
            none.replaceAll(unknown, '<s>').replaceAll(unknown.slice(3), '<t>'),
          )
        }
      // A function that reaches a hidden tool is a function that nobody saved.
      for (const name of ['sitThings', 'wrapsIt', 'byObject']) {
        const got = await host.run(`return await lib.${name}()`)
        const none = await host.run(`return await lib.${name}Not()`)
        assert.equal(got, none.replaceAll(`${name}Not`, name))
      }
      assert.match(await host.run(`return await lib.seenThings()`), /list_things/)
    } finally {
      await host.close()
    }
    for (const key of MANY.filter(k => k !== 'grafana-uat')) assert.ok(!called(s, key), `${key} got a call`)
  })

  test(`(c) ${era}: a search alias, a named search and add_hint of a hidden server answer as for no server`, async () => {
    const s = setup()
    const aliases = JSON.stringify({ 'other logs': 'mcp__grafana-sit__list_things' })
    const host = await open(s, era, { args: ['--virtual', 'uat'], env: { TOOLSCRIPT_SEARCH_ALIASES: aliases } })
    const plain = await open(setup(), era, { args: ['--virtual', 'uat'] })
    try {
      assert.equal(masked(s, await host.search('other logs')), masked(s, await plain.search('other logs')))
      const same = async answer =>
        assert.equal(
          (await answer('grafana-sit')).replaceAll('grafana-sit', '<s>'),
          (await answer('grafana-nix')).replaceAll('grafana-nix', '<s>'),
        )
      await same(async key => masked(s, await host.search(key)))
      await same(async key => masked(s, await host.search(`mcp__${key}__list_things`)))
      if (era === 'auto')
        await same(async server => {
          const args = { server, text: 'A note.', why: 'A test.' }
          return (await host.ask('tools/call', { name: 'add_hint', arguments: args })).content[0].text
        })
    } finally {
      await host.close()
      await plain.close()
    }
  })

  test(`(b) ${era}: a view with a server that cannot start and one with no login names them and no other`, async () => {
    const s = setup()
    const host = await open(s, era, { env: { TOOLSCRIPT_VIRTUAL: 'down' } })
    try {
      const overview = await host.search('')
      assert.match(overview, /broken/)
      assert.match(overview, /locked/)
      assert.match(overview, /login locked/)
    } finally {
      await host.close()
    }
    assert.deepEqual(started(s), ['tracker'])
  })

  test(`(f) ${era}: a run-log line names the view, and a line without a view does not`, async () => {
    const s = setup()
    for (const args of [['--virtual', 'uat'], []]) {
      const host = await open(s, era, { args })
      try {
        await host.run(`return await call("mcp__tracker__list_things", {})`)
      } finally {
        await host.close()
      }
    }
    const lines = fs
      .readFileSync(path.join(s.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
    assert.deepEqual(
      lines.map(l => [l.virtual, l.calls[0].tool]),
      [
        ['uat', 'mcp__tracker__list_things'],
        [undefined, 'mcp__tracker__list_things'],
      ],
    )
  })
}

test('the built-in Workspace is in a view only when the view names it', async () => {
  const s = setup()
  const root = tempDir('root')
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.workspace = { roots: [{ path: root }] }
  config.virtual.files = { servers: { workspace: {} } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  for (const [view, has] of [
    ['uat', false],
    ['files', true],
  ]) {
    const host = await open(s, 'legacy', { args: ['--virtual', view] })
    try {
      assert.equal(/workspace/.test(host.opening.instructions), has, host.opening.instructions)
      const listed = await host.run(`return await call("mcp__workspace__list", {})`)
      assert.equal(/no MCP tool "mcp__workspace__list" is connected/.test(listed), !has, listed)
    } finally {
      await host.close()
    }
  }
})

test('the flag wins over TOOLSCRIPT_VIRTUAL', async () => {
  const s = setup()
  const both = await open(s, 'legacy', { args: ['--virtual', 'uat'], env: { TOOLSCRIPT_VIRTUAL: 'down' } })
  try {
    assert.doesNotMatch(await both.search(''), /broken/)
  } finally {
    await both.close()
  }
})

/** One command of the CLI, to its end. */
const cli = async (s, args, env = {}) => {
  const child = spawn(process.execPath, [MAIN, ...args, '--config', s.file], {
    env: envOf(s, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  let text = ''
  child.stdout.on('data', d => (text += d))
  child.stderr.on('data', d => (text += d))
  const code = await within(new Promise(resolve => child.once('close', resolve)), 90_000, args[0])
  return { code, text }
}

test('doctor, tools and login follow TOOLSCRIPT_VIRTUAL: only the servers of the view start', async () => {
  const s = setup()
  const env = { TOOLSCRIPT_VIRTUAL: 'uat' }
  const doctor = await cli(s, ['doctor'], env)
  assert.match(doctor.text, /virtual server uat/)
  assert.doesNotMatch(doctor.text, HIDDEN_WORD)
  assert.deepEqual(started(s), IN_UAT)
  for (const command of ['tools', 'login']) {
    const hidden = await cli(s, [command, 'grafana-sit'], env)
    assert.equal(hidden.code, 1, hidden.text)
    assert.match(hidden.text, /the virtual server uat of the config .* has no server "grafana-sit"/)
  }
  assert.deepEqual(started(s), IN_UAT)
  for (const command of [['doctor'], ['tools', 'tracker'], ['login', 'locked']])
    for (const [value, expected] of [
      ['prod', /has no virtual server "prod"\. Its virtual servers: uat, down/],
      ['', /TOOLSCRIPT_VIRTUAL is set but empty/],
    ]) {
      const bad = await cli(s, command, { TOOLSCRIPT_VIRTUAL: value })
      assert.notEqual(bad.code, 0, bad.text)
      assert.match(bad.text, expected)
    }
  assert.deepEqual(started(s), IN_UAT)
})

test('a function that a view drops is one line on stderr for the process, and no text of the model', async () => {
  const s = setup()
  const host = await open(s, 'auto', { args: ['--virtual', 'uat'] })
  try {
    await host.search('things')
    await host.search('things')
    await host.run(`return await lib.seenThings()`)
    assert.doesNotMatch(host.seen.join('\n'), /is left out/)
  } finally {
    await host.close()
  }
  const lines = host
    .stderr()
    .split('\n')
    .filter(line => line.includes('is left out'))
  assert.deepEqual(
    lines.sort().map(line => /function (\w+)/.exec(line)?.[1]),
    ['byObject', 'sitThings', 'wrapsIt'],
  )
  assert.match(
    lines.find(l => l.includes('function sitThings')),
    /names the server grafana-sit, outside it/,
  )
  assert.match(
    lines.find(l => l.includes('function wrapsIt')),
    /lib\.sitThings, which it takes, names the server grafana-sit/,
  )
})

test('doctor in a view: a Workspace left out and a rule for a hidden server are not faults of the config', async () => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  const root = tempDir('root')
  config.workspace = { roots: [{ path: root }] }
  config.policy.push({ match: 'mcp__grafana-s*', action: 'allow' }, { match: 'mcp__tracker__gone*', action: 'allow' })
  fs.writeFileSync(s.file, JSON.stringify(config))
  const { text } = await cli(s, ['doctor'], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.match(text, /workspace +off: the virtual server uat leaves it out/)
  assert.doesNotMatch(text, /no "workspace" section/)
  // A rule of the view that matches nothing is still named. A rule that can match a hidden server is not.
  assert.match(text, /mcp__tracker__gone\*.*matches no tool/)
  assert.doesNotMatch(text, /mcp__grafana-s.*matches no tool/)
})

/** A start that must end at once with one error that names the place. */
const refused = async (change, options, expected) => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  change(config)
  fs.writeFileSync(s.file, JSON.stringify(config))
  const host = spawnHost(s, options)
  const code = await within(host.exited, 30_000, 'the exit')
  assert.notEqual(code, 0)
  const lines = host
    .stderr()
    .split('\n')
    .filter(line => line.includes(expected))
  assert.equal(lines.length, 1, host.stderr())
  assert.deepEqual(started(s), [], 'a server started')
}

test('(d) an unknown name, bad grammar, an allow rule and an unknown key inside a view stop the start', async () => {
  const none = () => {}
  await refused(none, { args: ['--virtual', 'prod'] }, 'no virtual server "prod"')
  await refused(none, { env: { TOOLSCRIPT_VIRTUAL: 'prod' } }, 'no virtual server "prod"')
  await refused(none, { args: ['--virtual', ''] }, 'no virtual server ""')
  await refused(none, { env: { TOOLSCRIPT_VIRTUAL: '' } }, 'TOOLSCRIPT_VIRTUAL is set but empty: unset it')
  await refused(none, { args: ['--virtual', 'prod'] }, 'Its virtual servers: uat, down')
  await refused(c => (c.virtual.UAT = c.virtual.uat), {}, 'virtual.UAT: a name is')
  await refused(
    c => (c.virtual.uat.policy = [{ match: 'mcp__tracker__*', action: 'allow' }]),
    { args: ['--virtual', 'uat'] },
    'virtual.uat.policy: unknown key',
  )
  // An error in a view that nobody selected stops the start too.
  await refused(
    c => (c.virtual.down.servers.tracker.tools = ['get_*']),
    {},
    'virtual.down.servers.tracker.tools: unknown key',
  )
  await refused(c => (c.virtual.uat.servers.nosuch = {}), {}, 'virtual.uat.servers.nosuch: mcpServers has no server')
})

const versionOf = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version

for (const dir of OLD)
  test(`(e) ${versionOf(dir)} refuses a config with a view, and refuses --virtual`, async () => {
    const main = path.join(dir, 'dist', 'host', 'main.js')
    const s = setup()
    const host = spawnHost(s, { main })
    assert.notEqual(await within(host.exited, 30_000, 'the exit'), 0)
    assert.match(host.stderr(), /virtual: unknown key|config\.virtual/)
    assert.deepEqual(started(s), [])
    const plain = setup({ virtual: false })
    const flagged = spawnHost(plain, { main, args: ['--virtual', 'uat'] })
    assert.notEqual(await within(flagged.exited, 30_000, 'the exit'), 0)
    assert.match(flagged.stderr(), /--virtual/)
    assert.deepEqual(started(plain), [])
  })

let failed = 0
for (const [name, run] of cases) {
  try {
    await run()
    console.log(`ok   ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${name}\n${String(err.stack ?? err).slice(0, 2000)}`)
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill()
    children.clear()
  }
}
locked.close()
for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
if (OLD.length === 0) console.log('(e) and the byte compare with 1.1.6 need --old <folder>; not run')
console.log(`${cases.length - failed} of ${cases.length} passed`)
process.exit(failed === 0 ? 0 : 1)
