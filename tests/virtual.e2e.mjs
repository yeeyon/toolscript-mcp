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
  await refused(c => (c.virtual.down.servers.tracker.as = 'x'), {}, 'virtual.down.servers.tracker.as: unknown')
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

// Slice 5: `from` gives the two Grafana twins the one name `grafana`. The rules and the logs keep the keys.
const TWINS = {
  sit: { servers: { grafana: { from: 'grafana-sit' }, tracker: {} } },
  uat: {
    servers: { grafana: { from: 'grafana-uat' }, tracker: {}, gone: { from: 'broken' } },
    policy: [{ match: 'mcp__grafana-uat__get_thing_6', action: 'deny' }],
  },
}

const twins = ({ policy = POLICY } = {}) => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  for (const key of ['grafana-sit', 'grafana-uat']) config.mcpServers[key].env.BENCH_INSTANCE = key
  fs.writeFileSync(s.file, JSON.stringify({ ...config, policy, virtual: TWINS }))
  const at = (...parts) => path.join(s.home, '.toolscript-mcp', ...parts)
  fs.writeFileSync(
    at('functions', 'grafana.md'),
    fn('grafanaThings', 'List things of Grafana.', `async () => await call("mcp__grafana__list_things", {})`),
  )
  fs.writeFileSync(at('hints', 'grafana.md'), '---\nservers: [grafana]\n---\n- Grafana note by name.\n')
  fs.writeFileSync(at('hints', 'by-tool.md'), '---\nidentify: [list_things]\n---\n- Note by a tool of the server.\n')
  return { ...s, at }
}

const runLog = s =>
  fs
    .readFileSync(s.at('runs.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map(line => JSON.parse(line))

for (const era of ['legacy', 'auto']) {
  test(`from (a) ${era}: one saved function and one hint file serve SIT in one view and UAT in the other`, async () => {
    for (const [view, instance, other] of [
      ['sit', 'grafana-sit', 'grafana-uat'],
      ['uat', 'grafana-uat', 'grafana-sit'],
    ]) {
      const s = twins()
      const host = await open(s, era, { args: ['--virtual', view] })
      try {
        const ran = await host.run('return await lib.grafanaThings()')
        assert.match(ran, new RegExp(`"instance": ?"${instance}"`))
        const found = await host.search('grafana')
        assert.match(found, /mcp__grafana__: get_thing_1,/)
        assert.match(found, /Grafana note by name/)
        assert.match(found, /lib\.grafanaThings/)
        assert.match(await host.search('list things'), /Note by a tool of the server/)
        const overview = await host.search('')
        assert.doesNotMatch(overview, /grafana-sit|grafana-uat/)
        assert.doesNotMatch(JSON.stringify(host.opening), /grafana-sit|grafana-uat/)
        // A server that cannot start has its view name in the list of failures.
        if (view === 'uat') assert.match(overview, /gone/)
        if (era === 'auto') {
          const { skills } = await host.ask('skills/list')
          assert.match(JSON.stringify(skills), /grafana-hints/)
          await host.ask('tools/call', {
            name: 'add_hint',
            arguments: { server: 'grafana', text: 'Ask for one day.', why: 'seen', tools: ['list_things'] },
          })
          assert.match(fs.readdirSync(s.at('hints', 'pending')).join(), /^grafana--/)
        }
      } finally {
        await host.close()
      }
      assert.ok(called(s, instance))
      assert.ok(!called(s, other), 'the other twin got a call')
      const [line] = runLog(s)
      assert.equal(line.virtual, view)
      assert.deepEqual(
        line.calls.map(c => c.tool),
        [`mcp__${instance}__list_things`],
      )
      // The learned shapes are kept by the server key: the twins never share one.
      const shapes = fs.readFileSync(s.at('learned', 'shapes.json'), 'utf8')
      assert.match(shapes, new RegExp(`mcp__${instance}__list_things`))
      assert.doesNotMatch(shapes, /mcp__grafana__/)
    }
  })

  test(`from (b) ${era}: the server key is refused inside the view, and no server gets the call`, async () => {
    const s = twins()
    const host = await open(s, era, { args: ['--virtual', 'uat'] })
    try {
      for (const key of ['grafana-uat', 'grafana-sit']) {
        for (const program of [
          `return await call("mcp__${key}__list_things", {})`,
          `const k = ["graf", "${key.slice(4)}"].join(""); return await call("mcp__" + k + "__list_things", {})`,
          `return await tools["${key}"].list_things({})`,
        ])
          assert.doesNotMatch(await host.run(program), /"instance"/)
        assert.doesNotMatch(await host.search(key), /mcp__grafana-/)
      }
    } finally {
      await host.close()
    }
    assert.ok(!called(s, 'grafana-uat'))
    assert.ok(!called(s, 'grafana-sit'))
    assert.deepEqual(started(s), ['grafana-uat', 'tracker'])
  })

  test(`from (c) ${era}: rules, the run log and the allow line name the server key`, async () => {
    const s = twins({ policy: [{ match: 'mcp__tracker__*', action: 'allow' }] })
    const host = await open(s, era, { args: ['--virtual', 'uat'] })
    try {
      const denied = await host.run('return await call("mcp__grafana__get_thing_6", {})')
      assert.match(denied, /mcp__grafana__get_thing_6 is denied by .*"mcp__grafana-uat__get_thing_6"/)
      const built = await host.run('const n = 1; return await call("mcp__grafana__get_thing_" + n, {})')
      assert.match(built, /No policy rule allows mcp__grafana__get_thing_1/)
      assert.match(built, /\{"match": "mcp__grafana-uat__get_thing_1", "action": "allow"\}/)
    } finally {
      await host.close()
    }
    assert.ok(!called(s, 'grafana-uat'))
    assert.deepEqual(
      runLog(s).flatMap(l => l.calls.map(c => c.tool)),
      ['mcp__grafana-uat__get_thing_6', 'mcp__grafana-uat__get_thing_1'],
    )
    const { text } = await cli(s, ['runs'], {})
    assert.match(text, /mcp__grafana-uat__get_thing_1/)
    assert.doesNotMatch(text, /mcp__grafana__/)
  })
}

test('from (d) two names for one server, and a name that is another server, stop the start', async () => {
  await refused(
    c => (c.virtual.uat.servers = { a: { from: 'tracker' }, b: { from: 'tracker' } }),
    {},
    'virtual.uat.servers.b: "a" names this server already',
  )
  await refused(
    c => (c.virtual.uat.servers = { 'grafana-sit': { from: 'grafana-uat' } }),
    {},
    'virtual.uat.servers.grafana-sit: another server of mcpServers has this name',
  )
})

test('from: doctor and tools keep the server keys in a view that renames them', async () => {
  const s = twins()
  const shown = await cli(s, ['tools', 'grafana-uat'], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.match(shown.text, /mcp__grafana-uat__list_things/)
  assert.doesNotMatch(shown.text, /mcp__grafana__/)
})

// The task variables take the server key, and a form that a server asks names the key, as the approval prompt does.
const TASKS_ID = 'io.modelcontextprotocol/tasks'
const TASK_CAPABILITIES = { extensions: { [TASKS_ID]: {} }, elicitation: { form: {} } }

/** A view that renames the one server `bench`, with a task fixture as that server. */
const taskTwin = (name, args) => {
  const s = setup()
  const fixture = args(s)
  fs.writeFileSync(
    s.file,
    JSON.stringify({
      mcpServers: { bench: { command: process.execPath, args: fixture } },
      policy: [{ match: 'mcp__bench__*', action: 'allow' }],
      virtual: { v: { servers: { [name]: { from: 'bench' } } } },
    }),
  )
  return s
}

const until = async (host, taskId, status) => {
  const end = Date.now() + 60_000
  while (Date.now() < end) {
    const task = await host.ask('tasks/get', { taskId })
    if (task.status === status) return task
    assert.equal(task.status, 'working', JSON.stringify(task))
    await new Promise(resolve => setTimeout(resolve, task.pollIntervalMs))
  }
  assert.fail(`no ${status} task`)
}

test('from: a form of a downstream server names the server key, also when the variable and the view differ', async () => {
  const s = taskTwin('forms', s => [path.join(ROOT, 'bench', 'task-input-server.mjs'), path.join(s.logs, 'calls')])
  const host = await openWith(
    s,
    'auto',
    { args: ['--virtual', 'v'], env: { TOOLSCRIPT_TASKS: '1', TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench' } },
    TASK_CAPABILITIES,
  )
  try {
    const code =
      'const p = await call("mcp__forms__prepare", {}); return await call("mcp__forms__finish", {receipt: p.receipt})'
    const handle = await host.ask('tools/call', { name: 'run_code', arguments: { code } })
    assert.equal(handle.resultType, 'task', JSON.stringify(handle))
    const task = await until(host, handle.taskId, 'input_required')
    const [[key, request]] = Object.entries(task.inputRequests)
    assert.match(request.params.message, /^Request from bench \(/)
    await host.ask('tasks/update', { taskId: handle.taskId, inputResponses: { [key]: { action: 'decline' } } })
  } finally {
    await host.close()
  }
})

test('from: the background server variable takes the key, and its command becomes a task under the view name', async () => {
  const s = taskTwin('jobs', s => [path.join(ROOT, 'bench', 'background-command-server.mjs'), s.home, '{"jobMs": 500}'])
  const host = await openWith(
    s,
    'auto',
    {
      args: ['--virtual', 'v'],
      env: {
        TOOLSCRIPT_TASKS: 'auto',
        TOOLSCRIPT_BACKGROUND_SERVER: 'bench',
        TOOLSCRIPT_BACKGROUND_PROMOTE_MS: '100',
      },
    },
    TASK_CAPABILITIES,
  )
  try {
    const code = 'await call("mcp__jobs__start_command", {exitCode: 23})'
    const handle = await host.ask('tools/call', { name: 'run_code', arguments: { code } })
    assert.equal(handle.resultType, 'task', JSON.stringify(handle))
    await until(host, handle.taskId, 'completed')
  } finally {
    await host.close()
  }
})

test('from: a session reads the shapes that an earlier one learned by the server key', async () => {
  const s = twins()
  const first = await open(s, 'legacy', { args: ['--virtual', 'uat'] })
  try {
    await first.run('return await call("mcp__grafana__list_things", {})')
  } finally {
    await first.close()
  }
  const second = await open(s, 'legacy', { args: ['--virtual', 'uat'] })
  try {
    assert.match(await second.search('mcp__grafana__list_things'), /instance/)
  } finally {
    await second.close()
  }
})

test('from: doctor names the skills that the session of the view serves', async () => {
  const s = twins()
  const { text } = await cli(s, ['doctor'], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.match(text, /skills +on.*grafana-hints/)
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
