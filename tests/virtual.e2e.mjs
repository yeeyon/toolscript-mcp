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
const TASK_CHILD = path.join(ROOT, 'tests', 'task-child.mjs')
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

// Slice 3: a view with tool globs and rules. `tracker` lists 201 tools: the hidden ones are those with `secret` in the name,
// one differs from a shown one in its case only, and one shown name looks like a glob.
const SECRETS = [
  'secret_export',
  'secret_delete',
  'Get_secret',
  ...Array.from({ length: 136 }, (_, i) => `secret_${i + 1}`),
]
const EXTRA = ['get_*', ...SECRETS]
const VIRTUAL = {
  narrow: {
    servers: { tracker: { tools: ['get_*', 'list_things'] }, 'grafana-uat': {} },
    policy: [
      { match: 'mcp__tracker__get_thing_2', action: 'ask' },
      { match: 'mcp__tracker__get_thing_3', action: 'deny' },
      { match: 'mcp__tracker__get_thing_60', action: 'ask' },
    ],
  },
  uat: { description: 'Work, UAT', servers: Object.fromEntries(IN_UAT.map(k => [k, {}])) },
  down: { servers: { broken: {}, locked: {}, tracker: {} } },
}

const POLICY = [
  { match: 'mcp__*__get_thing_60', action: 'deny' },
  { match: 'mcp__*__get_new_denied', action: 'deny' },
  { match: 'mcp__*__get_thing_59', action: 'ask' },
  { match: 'mcp__grafana-sit__*', action: 'allow' },
  { match: 'mcp__*', action: 'allow' },
]

const fn = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${body}\n\`\`\`\n`

/** A config folder, a HOME with saved functions and hints, and one call log for each fake server. */
const setup = ({ virtual = true, extra = false } = {}) => {
  const home = tempDir('home')
  const logs = tempDir('logs')
  const tmp = tempDir('tmp')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const mcpServers = Object.fromEntries(
    MANY.map(k => [k, { command: process.execPath, args: [SERVER], env: { BENCH_LOG: path.join(logs, k) } }]),
  )
  mcpServers.broken = { command: process.execPath, args: [path.join(logs, 'no-such-script.mjs')] }
  mcpServers.locked = { type: 'http', url: LOCKED_URL, oauth: {} }
  if (extra) mcpServers.tracker.env.BENCH_EXTRA = JSON.stringify(EXTRA)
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
  if (extra)
    for (const [file, name, description, body] of [
      ['exports.md', 'exportsIt', 'Export.', `async () => await call("mcp__tracker__secret_export", {})`],
      ['dotted.md', 'deletesIt', 'Delete.', `async () => await tools.tracker.secret_delete({})`],
      ['told.md', 'toldOf', 'Reads what mcp__tracker__secret_1 gave.', `async () => 1`],
      ['reads.md', 'readsIt', 'Read one.', `async () => await call("mcp__tracker__get_thing_1", {})`],
    ])
      fs.writeFileSync(path.join(functions, file), fn(name, description, body))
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

const spawnHost = (s, { main = MAIN, args = [], env = {}, cwd } = {}) => {
  const child = spawn(process.execPath, [main, '--config', s.file, ...args], {
    ...(cwd && { cwd }),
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
const open = (s, era, options = {}) => openWith(s, era, options, CLAUDE_CODE_CAPABILITIES)

const openWith = async (s, era, options, capabilities) => {
  const host = spawnHost(s, { ...options, env: { TOOLSCRIPT_PROTOCOL: era, ...options.env } })
  const transport = streamTransport(host.child.stdout, host.child.stdin)
  const client = createClient(transport, { capabilities, timeoutMs: 60_000 })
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

const NARROW = { args: ['--virtual', 'narrow'] }
const listsOf = (s, key) =>
  fs
    .readFileSync(path.join(s.logs, `${key}.list`), 'utf8')
    .split('\n')
    .filter(Boolean).length
const callsOf = (s, key) =>
  called(s, key)
    ? fs
        .readFileSync(path.join(s.logs, key), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line).tool)
    : []

for (const era of ['legacy', 'auto']) {
  test(`3(a) ${era}: a filtered tool, literal or built, is a name that no server lists, and no request reaches the server`, async () => {
    const s = setup({ extra: true })
    const host = await open(s, era, NARROW)
    try {
      await host.search('')
      const lists = listsOf(s, 'tracker')
      const programs = [
        t => `return await call("mcp__tracker__${t}", {})`,
        t => `const n = ["${t.slice(0, 3)}", "${t.slice(3)}"].join(""); return await call("mcp__tracker__" + n, {})`,
        t => `try { return await call("mcp__tracker__${t}", {}) } catch (e) { return e.message }`,
        t => `return await tools.tracker.${t}({})`,
      ]
      // A hidden name against a name of the same length that the server does not have. The text lists the shown tools.
      for (const [hidden, unknown] of [
        ['secret_export', 'secrex_export'],
        ['Get_secret', 'Get_secrex'],
      ])
        for (const program of programs) {
          const masks = (text, t) => masked(s, text).replaceAll(t, '<t>').replaceAll(t.slice(3), '<e>')
          assert.equal(masks(await host.run(program(hidden)), hidden), masks(await host.run(program(unknown)), unknown))
        }
      // The unknown names list the tools again, once each in the pause of the server: the hidden ones add no request.
      assert.ok(listsOf(s, 'tracker') <= lists + 1, `${listsOf(s, 'tracker')} lists after ${lists}`)
      assert.match(await host.run(`return await call("mcp__tracker__get_*", {})`), /get_\*/)
    } finally {
      await host.close()
    }
    assert.deepEqual(callsOf(s, 'tracker'), ['get_*'])
  })

  test(`3(b) ${era}: a global deny beats the view, a view ask asks a globally allowed tool, a view deny refuses`, async () => {
    const s = setup({ extra: true })
    const host = await open(s, era, NARROW)
    try {
      const built = n => `const n = "get_thing_" + ${n}; return await call("mcp__tracker__" + n, {})`
      const asked = await host.run(built(2))
      assert.match(asked, /virtual\.narrow\.policy\[0\] \{"match": "mcp__tracker__get_thing_2", "action": "ask"\} asks/)
      assert.doesNotMatch(asked, /No allow rule|add \{/)
      assert.match(await host.run(built(3)), /denied by virtual\.narrow\.policy\[1\]/)
      // Global deny, view ask: the deny of the config is the answer.
      assert.match(await host.run(built(60)), /denied by policy\[0\]/)
      assert.match(await host.run(built(4)), /get_thing_4/)
    } finally {
      await host.close()
    }
    // A literal name of a view ask is asked before the run: a client that cannot ask gets no run, and no advice to allow it.
    const quiet = await openWith(s, era, NARROW, {})
    try {
      const report = await quiet.run(`return await call("mcp__tracker__get_thing_2", {})`)
      assert.match(report, /did not run/)
      assert.match(report, /virtual\.narrow\.policy\[0\]/)
      assert.doesNotMatch(report, /No allow rule|add \{/)
    } finally {
      await quiet.close()
    }
    assert.deepEqual(callsOf(s, 'tracker'), ['get_thing_4'])
  })

  test(`3(c) ${era}: a tool that a server adds during a run is in the view when a glob matches, under the global rules`, async () => {
    const s = setup({ extra: true })
    const host = await open(s, era, NARROW)
    try {
      const out = await host.run(`
        await call("mcp__tracker__list_things", { id: "grow" })
        const out = []
        for (const t of ["get_new_ok", "get_new_denied", "secret_new"]) {
          const name = "mcp__tracker__" + t
          try { out.push(await call(name, {})) } catch (e) { out.push(e.message) }
        }
        return out`)
      assert.match(out, /denied by policy\[1\]/)
      assert.match(out, /no tool \\\\?"mcp__tracker__secret_new/)
      const listing = await host.search('mcp__tracker__get_new_ok')
      assert.match(listing, /get_new_ok/)
    } finally {
      await host.close()
    }
    assert.deepEqual(callsOf(s, 'tracker'), ['list_things', 'get_new_ok'])
  })

  test(`3(d) ${era}: no text of the model names a hidden tool`, async () => {
    const s = setup({ extra: true })
    const host = await open(s, era, NARROW)
    // Each text, with the names that the request itself wrote taken out.
    const texts = []
    const keep = (text, ...written) => texts.push(written.reduce((t, w) => t.replaceAll(w, '<written>'), text))
    try {
      keep(JSON.stringify(host.opening))
      keep(JSON.stringify((await host.ask('tools/list')).tools))
      for (const query of ['', 'tracker', 'get thing', 'export', 'delete', 'things', 'read', 'nosuchword'])
        keep(await host.search(query), query)
      const limited = await host.ask('tools/call', { name: 'search_tools', arguments: { query: 'get', limit: 100 } })
      keep(limited.content[0].text)
      // A typing error next to hidden names: the suggestion comes from the shown tools only.
      for (const typo of ['secret_expor', 'secret_delet', 'get_secre', 'get_thing_0'])
        keep(await host.run(`return await call("mcp__tracker__${typo}", {})`), typo)
      for (const name of ['secret_export', 'Get_secret']) {
        keep(await host.search(`mcp__tracker__${name}`), name)
        keep(await host.run(`return await call("mcp__tracker__${name}", { bad: 1 })`), name)
      }
      keep(await host.run(`return await call("mcp__tracker__get_thing_1", { nosuch: 1 })`))
      keep(await host.run(`return Object.keys(tools.tracker ?? {})`))
      keep(await host.run(`const n = "get_thing_"; return await call("mcp__tracker__" + n + "0", {})`))
      for (const name of ['exportsIt', 'deletesIt', 'toldOf', 'readsIt'])
        keep(await host.run(`return await lib.${name}()`), name)
      if (era === 'auto') {
        const { skills } = await host.ask('skills/list')
        keep(JSON.stringify(skills))
        for (const skill of skills) keep(JSON.stringify(await host.ask('resources/read', { uri: skill.uri })))
        const args = { server: 'tracker', text: 'A note.', why: 'A test.' }
        keep(JSON.stringify(await host.ask('tools/call', { name: 'add_hint', arguments: args })))
      }
    } finally {
      await host.close()
    }
    const all = texts.join('\n')
    assert.match(all, /get_thing_1/)
    assert.match(all, /readsIt/)
    assert.doesNotMatch(all, /exportsIt\(|lib\.deletesIt|lib\.toldOf/)
    // Each hidden name, and not the word of fixed texts such as `secrets`.
    const at = all.search(/secret_(?:\d|export|delete|new)|get_secret/i)
    assert.equal(at, -1, all.slice(Math.max(0, at - 200), at + 100))
    assert.deepEqual(callsOf(s, 'tracker'), ['get_thing_1'])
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
      ['prod', /has no virtual server "prod"\. Its virtual servers: narrow, uat, down/],
      ['', /TOOLSCRIPT_VIRTUAL is set but empty/],
    ]) {
      const bad = await cli(s, command, { TOOLSCRIPT_VIRTUAL: value })
      assert.notEqual(bad.code, 0, bad.text)
      assert.match(bad.text, expected)
    }
  assert.deepEqual(started(s), IN_UAT)
})

test('a function that names a hidden tool is left out, with a stderr line that says which tool', async () => {
  const s = setup({ extra: true })
  const host = await open(s, 'legacy', NARROW)
  try {
    await host.search('export')
  } finally {
    await host.close()
  }
  assert.match(
    host.stderr(),
    /saved function exportsIt is left out .*it names the tool mcp__tracker__secret_export, outside/,
  )
})

test('tools and doctor follow the tool globs and the rules of a view, with the stricter decision', async () => {
  const s = setup({ extra: true })
  const env = { TOOLSCRIPT_VIRTUAL: 'narrow' }
  const listed = await cli(s, ['tools', 'tracker'], env)
  assert.equal(listed.code, 0, listed.text)
  assert.doesNotMatch(listed.text, /secret/i)
  assert.match(listed.text, /mcp__tracker__get_thing_1 read-only allow/)
  assert.match(listed.text, /mcp__tracker__get_thing_2 read-only ask/)
  assert.match(listed.text, /mcp__tracker__get_thing_3 read-only deny/)
  assert.match(listed.text, /tracker: connected, 62 tools/)
  // No command loosens a rule of the view.
  assert.match(listed.text, /virtual\.narrow\.policy\[0\] .*no allow rule lifts it/)
  assert.doesNotMatch(listed.text, /allow mcp__tracker__get_thing_2/)
  const doctor = await cli(s, ['doctor'], env)
  assert.match(doctor.text, /tracker: connected, 62 tools/)
  assert.doesNotMatch(doctor.text, /secret_/)
  assert.doesNotMatch(doctor.text, /matches no tool/)
})

test('a lazy server in a view: the stored list shows no hidden tool, and a call of a shown one starts it', async () => {
  const s = setup({ extra: true })
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.mcpServers.tracker.lazy = true
  fs.writeFileSync(s.file, JSON.stringify(config))
  // With no view first: it starts the server and stores its whole tool list.
  const flat = await open(s, 'legacy')
  try {
    assert.match(await flat.search('mcp__tracker__secret_export'), /secret_export/)
  } finally {
    await flat.close()
  }
  const stored = fs.readFileSync(path.join(s.home, '.toolscript-mcp', 'learned', 'tools.json'), 'utf8')
  assert.match(stored, /secret_export/)
  const first = path.join(s.logs, 'tracker.first')
  fs.rmSync(first)
  const host = await open(s, 'legacy', NARROW)
  try {
    const texts = []
    for (const query of ['', 'tracker', 'export', 'get thing']) texts.push(await host.search(query))
    assert.match(texts.join('\n'), /get_thing_1/)
    assert.doesNotMatch(texts.join('\n'), /secret_/)
    assert.ok(!fs.existsSync(first), 'a search started the server')
    assert.match(await host.run(`return await call("mcp__tracker__get_thing_1", {})`), /get_thing_1/)
    assert.ok(fs.existsSync(first), 'the call did not start the server')
    const hidden = await host.run(`const n = "secret_export"; return await call("mcp__tracker__" + n, {})`)
    assert.match(hidden, /no tool \\?"mcp__tracker__secret_export/)
  } finally {
    await host.close()
  }
  assert.deepEqual(callsOf(s, 'tracker'), ['get_thing_1'])
})

/** One run_code of a 2026-07-28 client with Tasks and roots. It answers the roots request with no root. */
const taskRun = async (host, code) => {
  const params = { name: 'run_code', arguments: { code } }
  const first = await host.ask('tools/call', params)
  if (first.resultType !== 'input_required') return first
  return host.ask('tools/call', {
    ...params,
    requestState: first.requestState,
    inputResponses: { roots: { roots: [] } },
  })
}

test('TOOLSCRIPT_TASKS=auto in a view without read_task: the program gets the plain result of start_task, and no task', async () => {
  const s = setup()
  const project = tempDir('project')
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  const build = { command: process.execPath, args: [TASK_CHILD, 'gate', 'build', '23'], background: true }
  config.workspace = { roots: [{ path: project, tasks: { build } }] }
  config.policy = [{ match: 'mcp__workspace__start_task', action: 'allow' }, ...config.policy]
  config.virtual.blind = { servers: { workspace: { tools: ['start_task'] } } }
  config.virtual.sighted = { servers: { workspace: { tools: ['start_task', 'read_task'] } } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  const capabilities = { extensions: { 'io.modelcontextprotocol/tasks': {} }, roots: {} }
  const session = view =>
    openWith(
      s,
      'auto',
      {
        args: ['--virtual', view],
        cwd: project,
        env: { TOOLSCRIPT_TASKS: 'auto', TOOLSCRIPT_BACKGROUND_PROMOTE_MS: '200' },
      },
      capabilities,
    )
  const start = 'return await call("mcp__workspace__start_task", {task: "build"})'
  // The control: with the reader in the view, the host follows the command as a task.
  const sighted = await session('sighted')
  try {
    assert.equal((await taskRun(sighted, start)).resultType, 'task')
  } finally {
    await sighted.close()
  }
  const blind = await session('blind')
  try {
    const result = await taskRun(blind, start)
    assert.equal(result.resultType, 'complete', JSON.stringify(result))
    assert.equal(result.isError, false, result.content[0].text)
    assert.match(result.content[0].text, /"run"/)
    const read = await taskRun(blind, 'return await call("mcp__workspace__read_task", {run: "0"})')
    assert.match(read.content[0].text, /no (MCP )?tool \\?"mcp__workspace__read_task/)
  } finally {
    await blind.close()
  }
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
  await refused(none, { args: ['--virtual', 'prod'] }, 'Its virtual servers: narrow, uat, down')
  await refused(c => (c.virtual.UAT = c.virtual.uat), {}, 'virtual.UAT: a name is')
  await refused(
    c => (c.virtual.uat.policy = [{ match: 'mcp__tracker__*', action: 'allow' }]),
    { args: ['--virtual', 'uat'] },
    'virtual.uat.policy[0].action: must be "deny" or "ask"',
  )
  // An error in a view that nobody selected stops the start too.
  await refused(
    c => (c.virtual.down.servers.tracker.from = 'tracker'),
    {},
    'virtual.down.servers.tracker.from: unknown',
  )
  await refused(c => (c.virtual.down.servers.tracker.tools = []), {}, 'virtual.down.servers.tracker.tools: must be')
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

const WORKSPACE = ['list', 'search', 'read', 'stat', 'diff', 'edit', 'write', 'run_task', 'start_task', 'read_task']
/** What names the tool `name` in a text: its full name, its own word when no sentence has it, or a clause that sends the model to it. */
const namesIt = name => {
  const clauses = {
    list: 'Call list|with list',
    read: 'Read it again|read it and|as read returns|read the file|hash that read|hash from read|with read\\b',
    edit: 'as edit takes',
  }
  const word = name.includes('_') ? `|\\b${name}\\b` : ''
  return new RegExp(`mcp__workspace__${name}\\b${word}${clauses[name] ? `|${clauses[name]}` : ''}`)
}

/** The program that provokes each error text of one Workspace tool, and the text of each answer. */
const PROVOKE = {
  list: ['{path: "nope"}', '{path: "a.txt"}'],
  search: ['{query: "x", path: "nope"}', '{query: "(", regex: true}'],
  read: ['{path: "nope"}', '{path: "../a"}'],
  stat: ['{path: "../a"}'],
  diff: [
    '{path: "a.txt", content: "z"}',
    '{path: "a.txt", expectedHash: "x", content: "z"}',
    '{path: "a.txt", expectedHash: "sha256:" + "0".repeat(64), content: "z"}',
    '{path: "a.txt", edits: [{old: "a", new: "b"}]}',
  ],
  edit: [
    '{path: "a.txt", edits: [{old: "a", new: "b"}]}',
    '{path: "a.txt", expectedHash: "x", edits: [{old: "a", new: "b"}]}',
    '{path: "a.txt", expectedHash: "sha256:" + "0".repeat(64), edits: [{old: "a", new: "b"}]}',
  ],
  write: [
    '{path: "a.txt", content: "z"}',
    '{path: "a.txt", content: "z", expectedHash: "x"}',
    '{path: "a.txt", content: "z", expectedHash: "sha256:" + "0".repeat(64)}',
  ],
  run_task: ['{task: "build"}', '{task: "nope"}'],
  start_task: ['{task: "lint"}', '{task: "nope"}'],
  read_task: ['{run: "nope"}'],
}

const workspaceSetup = () => {
  const s = setup()
  const project = tempDir('project')
  fs.writeFileSync(path.join(project, 'a.txt'), 'a\n')
  const task = (name, more) => ({ command: process.execPath, args: [TASK_CHILD, 'gate', name, '0'], ...more })
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.workspace = {
    roots: [{ path: project, write: true, tasks: { build: task('build', { background: true }), lint: task('lint') } }],
  }
  config.policy = WORKSPACE.map(n => ({ match: `mcp__workspace__${n}`, action: 'allow' }))
  for (const name of WORKSPACE)
    config.virtual[`only-${name.replace('_', '-')}`] = { servers: { workspace: { tools: [name] } } }
  config.virtual.every = { servers: { workspace: {} } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  return { s, project }
}

const answersOf = async (s, project, era, view, tool) => {
  const host = await openWith(s, era, { args: ['--virtual', view], cwd: project }, { roots: {} })
  const run = async code => (await taskRun(host, code)).content[0].text
  try {
    const answers = [await run('return await readFile("nope.txt")'), await host.search('workspace')]
    for (const args of PROVOKE[tool]) answers.push(await run(`return await call("mcp__workspace__${tool}", ${args})`))
    return answers.join('\n')
  } finally {
    await host.close()
  }
}

for (const era of ['legacy', 'auto'])
  test(`${era}: no text of toolscript names a Workspace tool that the view does not have`, async () => {
    const { s, project } = workspaceSetup()
    let control = ''
    for (const tool of WORKSPACE) {
      control += await answersOf(s, project, era, 'every', tool)
      const texts = await answersOf(s, project, era, `only-${tool.replace('_', '-')}`, tool)
      assert.ok(texts.includes(`mcp__workspace__${tool}`), `the view of ${tool} does not show it`)
      for (const other of WORKSPACE)
        if (other !== tool) assert.doesNotMatch(texts, namesIt(other), `in the view of ${tool}`)
    }
    // The control: with every tool in the view the same programs give the texts that name them.
    for (const name of ['list', 'read', 'edit', 'start_task', 'run_task', 'read_task'])
      assert.match(control, namesIt(name), `no answer provokes a text that names ${name}`)
  })

for (const mode of ['1', 'auto'])
  test(`TOOLSCRIPT_TASKS=${mode} on a command server whose reader the view hides: the plain result, and no name of the reader`, async () => {
    const s = setup()
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    config.mcpServers.tracker.env.BENCH_EXTRA = JSON.stringify(['start_command', 'read_command_output'])
    config.virtual.cmd = { servers: { tracker: { tools: ['start_command'] } } }
    fs.writeFileSync(s.file, JSON.stringify(config))
    const host = await openWith(
      s,
      'auto',
      {
        args: ['--virtual', 'cmd'],
        env: {
          TOOLSCRIPT_TASKS: mode,
          TOOLSCRIPT_BACKGROUND_SERVER: 'tracker',
          TOOLSCRIPT_BACKGROUND_PROMOTE_MS: '200',
        },
      },
      { extensions: { 'io.modelcontextprotocol/tasks': {} }, roots: {} },
    )
    try {
      const result = await taskRun(host, 'return await call("mcp__tracker__start_command", {})')
      assert.ok(!result.isError, result.content[0].text)
      assert.match(result.content[0].text, /out\.txt/)
      assert.doesNotMatch(JSON.stringify(result), /read_command_output/)
    } finally {
      await host.close()
    }
  })

test('a hidden name that a global deny matches is "no tool", for a literal and a built name, in the answer and the log', async () => {
  const s = setup({ extra: true })
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.policy = [{ match: 'mcp__tracker__secret_export', action: 'deny' }, ...config.policy]
  fs.writeFileSync(s.file, JSON.stringify(config))
  const host = await open(s, 'legacy', NARROW)
  const lists = () => fs.readFileSync(path.join(s.logs, 'tracker.list'), 'utf8').length
  try {
    await host.run('return await call("mcp__tracker__get_thing_1", {})')
    const before = lists()
    const literal = await host.run('return await call("mcp__tracker__secret_export", {})')
    assert.equal(lists(), before, 'a hidden name listed the tools again')
    const built = await host.run('const n = "secret_export"; return await call("mcp__tracker__" + n, {})')
    for (const text of [literal, built]) {
      assert.match(text, /no (MCP )?tool \\?"mcp__tracker__secret_export/)
      assert.doesNotMatch(text, /denie|policy\[/)
    }
  } finally {
    await host.close()
  }
  const lines = fs
    .readFileSync(path.join(s.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
  // The log has no name that no server lists: it says `unknown`.
  const calls = lines.flatMap(l => JSON.parse(l).calls ?? []).filter(c => c.tool === 'unknown')
  assert.equal(calls.length, 2, lines.join('\n'))
  for (const call of calls) assert.equal(call.decision, 'invalid', JSON.stringify(call))
})

test('a call that a rule of the view stops has the view mark in the run log', async () => {
  const s = setup()
  const host = await open(s, 'legacy', NARROW)
  try {
    await host.run('return await call("mcp__tracker__get_thing_3", {})')
    await host.run('const n = "get_thing_3"; return await call("mcp__tracker__" + n, {})')
  } finally {
    await host.close()
  }
  const lines = fs
    .readFileSync(path.join(s.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
  const calls = lines.flatMap(l => JSON.parse(l).calls ?? []).filter(c => c.tool === 'mcp__tracker__get_thing_3')
  assert.equal(calls.length, 2)
  for (const call of calls) assert.equal(call.view, true, JSON.stringify(call))
})

for (const era of ['legacy', 'auto'])
  test(`${era}: two lazy entries with one launch in a view each show the tools of their own globs, from the second start`, async () => {
    const s = setup()
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    const entry = { ...config.mcpServers.tracker, lazy: true }
    config.mcpServers = { one: entry, two: entry }
    config.virtual = { twins: { servers: { one: { tools: ['get_thing_1'] }, two: { tools: ['list_things'] } } } }
    fs.writeFileSync(s.file, JSON.stringify(config))
    for (const round of [1, 2]) {
      const host = await open(s, era, { args: ['--virtual', 'twins'] })
      try {
        const texts = [await host.search('get_thing_1'), await host.search('list_things')].join('\n')
        assert.match(texts, /mcp__one__get_thing_1\b/, `start ${round}`)
        assert.match(texts, /mcp__two__list_things\b/, `start ${round}`)
        assert.doesNotMatch(texts, /mcp__one__list_things\b|mcp__two__get_thing_1\b/, `start ${round}`)
      } finally {
        await host.close()
      }
    }
  })

test('a bundled hint in a view names no hidden tool, in a search and after a failed call', async () => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  const env = {
    ...config.mcpServers.tracker.env,
    BENCH_EXTRA: JSON.stringify(['getJiraIssue', 'searchJiraIssuesUsingJql']),
  }
  config.mcpServers = { atlassian: { ...config.mcpServers.tracker, env } }
  config.virtual = { one: { servers: { atlassian: { tools: ['getJiraIssue', 'searchJiraIssuesUsingJql'] } } } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  const host = await open(s, 'legacy', { args: ['--virtual', 'one'] })
  try {
    const text = await host.search('getJiraIssue')
    assert.match(text, /## Usage hints/)
    assert.doesNotMatch(text, /getAccessibleAtlassianResources|atlassianUserInfo/)
  } finally {
    await host.close()
  }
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
