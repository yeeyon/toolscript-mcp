// A virtual server (issue #203, docs/adr/0203-virtual-mcp.md) on the built host (dist/host/main.js), with the raw client of C0 and no
// SDK. Run `npm run build` first.
//
//   node tests/virtual.e2e.mjs [--old <folder of a built older version>]...
//
// Every case runs on a `legacy` connection and on a 2026-07-28 one. The config has 14 fake servers of 61 tools each (two twins among
// them), one server that cannot start and one HTTP server with no login. With `--old` (a built 1.1.6, or its npm package):
// an older version exits non-zero on a config with a view and on `--virtual`, and 1.1.6 gives the same bytes as this build
// without a view, apart from the one line of `run --fn`. Every process has a temp HOME, USERPROFILE, APPDATA and TMP. Every wait ends at an event or a deadline.

import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
// The version of `--old` that a config with no view is compared with byte for byte.
const PINNED = '1.1.6'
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
  for (const name of Object.keys(env)) if (/^(TOOLSCRIPT_|CLAUDE|XDG_CONFIG_HOME$)/.test(name)) delete env[name]
  return {
    ...env,
    CODEX_HOME: path.join(s.home, '.codex'),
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
    env: envOf(s, env),
    ...(cwd !== undefined && { cwd }),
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

/** The one line that a `search_tools` result with saved functions has and that 1.1.6 does not (changes/recommend-run-fn.md). */
const RUN_FN_LINE =
  'If the person wants to repeat one outside a session (a shell, a git hook, CI, a schedule), tell them this command, which uses no model: npx -y toolscript-mcp run --fn <name> [--args <json file>]. Add --config <path> if the config is not at the default path.\n'

/** What the model reads of a session without a view. */
const transcript = async (s, era, options) => {
  const host = await open(s, era, options)
  try {
    const out = [
      JSON.stringify(host.opening).replace(/"version":"[^"]*"/, '"version":"<v>"'),
      JSON.stringify((await host.ask('tools/list')).tools),
    ]
    // A server that a search still waits for is in the answer of one host and not of the other, so the answer that
    // counts is the first with no such server. The searches start the connects again, 3 times at most.
    const search = async query => {
      const end = Date.now() + 60_000
      let text = await host.search(query)
      while (text.includes('still connecting') && Date.now() < end) {
        await new Promise(r => setTimeout(r, 200))
        text = await host.search(query)
      }
      return text
    }
    for (const query of ['', 'grafana-sit', 'list things', 'nosuchword']) out.push(await search(query))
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
  const from = Math.max(0, j - 120)
  return `item ${i} at ${j}: ${a[i].slice(from, j + 160)} <=> ${b[i]?.slice(from, j + 160)}`
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

for (const era of ['legacy', 'auto']) {
  test(`(a) ${era}: a config with views and no flag gives the bytes of the same config without them`, async () => {
    const plain = await transcript(setup({ virtual: false }), era)
    const viewed = await transcript(setup(), era)
    assert.equal(firstDiff(viewed, plain), '')
    assert.deepEqual(viewed, plain)
    for (const dir of OLD.filter(d => versionOf(d) === PINNED)) {
      const base = await transcript(setup({ virtual: false }), era, { main: path.join(dir, 'dist', 'host', 'main.js') })
      const known = plain.map(t => t.replace(RUN_FN_LINE, ''))
      assert.equal(firstDiff(known, base), '', 'this build and 1.1.6 differ without a view')
      assert.deepEqual(known, base)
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
    // The client files that `virtual list` reads are those of the temp HOME and of this folder.
    cwd: s.tmp,
    env: envOf(s, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  let text = ''
  let stdout = ''
  child.stdout.on('data', d => ((text += d), (stdout += d)))
  child.stderr.on('data', d => (text += d))
  const code = await within(new Promise(resolve => child.once('close', resolve)), 90_000, args[0])
  return { code, text, stdout }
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

// The view in a shell: `run`, `functions try`, `virtual list`, `virtual check` and `tools`.

/** The value that `run` printed on stdout. */
const stdoutOf = got => {
  assert.equal(got.code, 0, got.text)
  return JSON.parse(got.stdout)
}

test('(4a) run --virtual gives the value that the function gives through run_code in that view', async () => {
  const s = setup()
  const host = await open(s, 'legacy', { args: ['--virtual', 'uat'] })
  let session
  try {
    session = await host.run(`return await lib.seenThings()`)
  } finally {
    await host.close()
  }
  const program = path.join(s.tmp, 'program.js')
  fs.writeFileSync(program, 'return await lib.seenThings()\n')
  const byFlag = stdoutOf(await cli(s, ['run', '--fn', 'seenThings', '--virtual', 'uat']))
  // The result of a session is a text: the value as JSON, then the footer.
  assert.ok(session.startsWith(JSON.stringify(byFlag, null, 2)) || session.startsWith(JSON.stringify(byFlag)), session)
  assert.deepEqual(stdoutOf(await cli(s, ['run', program], { TOOLSCRIPT_VIRTUAL: 'uat' })), byFlag)
  // The flag wins over the variable.
  assert.deepEqual(stdoutOf(await cli(s, ['run', program, '--virtual', 'uat'], { TOOLSCRIPT_VIRTUAL: 'down' })), byFlag)
  const lines = fs
    .readFileSync(path.join(s.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
  assert.deepEqual([...new Set(lines.map(line => JSON.parse(line).virtual))], ['uat'])
})

test('(4b) a program that names a server outside the view exits 1 and connects no server', async () => {
  const s = setup()
  const file = path.join(s.tmp, 'program.js')
  const call = key => `await call("mcp__${key}__list_things", {})\n`
  fs.writeFileSync(file, call('grafana-uat') + call('grafana-sit'))
  const unknown = path.join(s.tmp, 'unknown.js')
  fs.writeFileSync(unknown, call('grafana-uat') + call('grafana-nix'))
  const view = ['--virtual', 'uat']
  const hidden = await cli(s, ['run', file, ...view])
  assert.equal(hidden.code, 1, hidden.text)
  assert.equal(hidden.stdout, '')
  const none = await cli(s, ['run', unknown, ...view])
  const plain = text => text.replace(/grafana-(sit|nix)/g, '<s>').replace(/ \(did you mean [^)]*\)/g, '')
  assert.equal(plain(hidden.text), plain(none.text))
  assert.match(hidden.text, /no server grafana-sit in /)
  const fn = await cli(s, ['run', '--fn', 'sitThings', ...view])
  assert.equal(fn.code, 1, fn.text)
  assert.match(fn.text, /lib\.sitThings is left out of the virtual server uat: it names the server grafana-sit/)
  const draft = path.join(s.tmp, 'draft.md')
  fs.writeFileSync(
    draft,
    '---\nname: draftSit\ndescription: Lists.\n---\n\n```js\nasync () => {\n' +
      `  await call("mcp__grafana-uat__list_things", {})\n  return ${call('grafana-sit')}}\n` +
      '```\n',
  )
  const tried = await cli(s, ['functions', 'try', draft], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.equal(tried.code, 1, tried.text)
  assert.match(tried.text, /no server grafana-sit in /)
  assert.deepEqual(started(s), [], 'a server started')
  for (const key of MANY) assert.ok(!called(s, key), `${key} got a call`)
})

test('(4b) functions try runs a draft in the view of TOOLSCRIPT_VIRTUAL', async () => {
  const s = setup()
  const draft = path.join(s.tmp, 'draft.md')
  fs.writeFileSync(draft, fn('draftUat', 'Lists.', `async () => await call("mcp__grafana-uat__list_things", {})`))
  const tried = await cli(s, ['functions', 'try', draft], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.equal(tried.code, 0, tried.text)
  assert.deepEqual(started(s), ['grafana-uat'])
})

/** Client entries in the temp HOME that start toolscript-mcp with this config. */
const clients = (s, entries) => {
  const mcpServers = Object.fromEntries(
    Object.entries(entries).map(([name, { words = [], pin = '', env }]) => [
      name,
      { command: 'npx', args: ['-y', `toolscript-mcp${pin}`, '--config', s.file, ...words], ...(env && { env }) },
    ]),
  )
  mcpServers.other = { command: 'node', args: ['server.mjs', '--virtual', 'uat'], env: { TOKEN: 'secret-value' } }
  fs.writeFileSync(path.join(s.home, '.claude.json'), JSON.stringify({ mcpServers }))
}

/** Each file below `dir` with its text. */
const snapshot = dir =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => [path.join(e.parentPath, e.name), fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')])
    .sort()

test('(4c) virtual list prints each view with counts and the client entries that select it, and starts no server', async () => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  for (const key of IN_UAT) config.mcpServers[key].lazy = true
  fs.writeFileSync(s.file, JSON.stringify(config))
  clients(s, {
    'ts-uat': { words: ['--virtual', 'uat'] },
    'ts-down': { env: { TOOLSCRIPT_VIRTUAL: 'down' } },
    'ts-flag-wins': { words: ['--virtual=uat'], env: { TOOLSCRIPT_VIRTUAL: 'down' } },
    'ts-flat': {},
  })
  const before = await cli(s, ['virtual', 'list'])
  assert.equal(before.code, 0, before.text)
  assert.match(before.text, /^uat {2}2 servers {2}tools not counted {2}Work, UAT$/m)
  assert.deepEqual(started(s), [], 'a server started')
  // One session stores the tool lists of the lazy servers.
  const host = await open(s, 'legacy', { args: ['--virtual', 'uat'] })
  try {
    await host.run(IN_UAT.map(k => `await call("mcp__${k}__list_things", {})`).join('\n'))
  } finally {
    await host.close()
  }
  for (const key of MANY) fs.rmSync(path.join(s.logs, `${key}.first`), { force: true })
  const listed = await cli(s, ['virtual', 'list'], { TOOLSCRIPT_VIRTUAL: 'down' })
  assert.equal(listed.code, 0, listed.text)
  const [uat, down] = listed.text.split(/^(?=down )/m)
  assert.match(uat, /^uat {2}2 servers {2}122 tools {2}Work, UAT$/m)
  assert.match(down, /^down {2}3 servers {2}61 tools, 2 servers not counted$/m)
  assert.match(uat, /the entry "ts-uat" of claude-code \(user scope\)/)
  assert.match(uat, /"ts-flag-wins"/)
  assert.doesNotMatch(uat, /ts-down|ts-flat|"other"/)
  assert.match(down, /"ts-down"/)
  assert.doesNotMatch(down, /ts-uat|ts-flag-wins|ts-flat|"other"/)
  assert.doesNotMatch(listed.text, /secret-value|server\.mjs|https?:/)
  assert.deepEqual(started(s), [], 'a server started')
})

test('(4d) virtual check names a client entry that pins a version older than 1.1.7, and writes nothing', async () => {
  const s = setup()
  clients(s, {
    'ts-old': { pin: '@1.1.6', words: ['--virtual', 'uat'] },
    'ts-flat-old': { pin: '@~1.0.0' },
    'ts-new': { pin: '@1.1.7', words: ['--virtual', 'uat'] },
    'ts-latest': { pin: '@latest' },
  })
  const before = snapshot(s.home)
  const got = await cli(s, ['virtual', 'check'])
  assert.equal(got.code, 1, got.text)
  assert.match(got.text, /"ts-old" of claude-code \(user scope\) runs toolscript-mcp@1\.1\.6, .*1\.1\.7 or later/)
  assert.match(got.text, /"ts-flat-old"/)
  assert.doesNotMatch(got.text, /ts-new|ts-latest|secret-value/)
  assert.deepEqual(snapshot(s.home), before)
  assert.deepEqual(started(s), [], 'a server started')
  clients(s, { 'ts-new': { pin: '@1.1.7' } })
  const clean = await cli(s, ['virtual', 'check'])
  assert.equal(clean.code, 0, clean.text)
  assert.match(clean.text, /no problem/)
})

test('virtual check names a fault that a start refuses, and warns of a shell, HTTP or bridge tool in a view', async () => {
  const s = setup()
  const root = tempDir('root')
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.workspace = { roots: [{ path: root, tasks: { hello: { command: process.execPath, args: ['-v'] } } }] }
  config.mcpServers['claude-code'] = { command: 'claude', args: ['mcp', 'serve'] }
  config.virtual.risky = { servers: { workspace: {}, 'claude-code': {} } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  const all = await cli(s, ['virtual', 'check'])
  assert.equal(all.code, 0, all.text)
  assert.match(all.text, /warning: risky: .*run_task/)
  assert.match(all.text, /warning: risky: .*bridge claude-code/)
  assert.doesNotMatch(all.text, /warning: (uat|down)/)
  const one = await cli(s, ['virtual', 'check', 'uat'])
  assert.equal(one.code, 0, one.text)
  assert.doesNotMatch(one.text, /warning/)
  const unknown = await cli(s, ['virtual', 'check', 'prod'])
  assert.equal(unknown.code, 1, unknown.text)
  assert.match(unknown.text, /has no virtual server "prod"/)
  config.virtual.uat.servers.nosuch = {}
  fs.writeFileSync(s.file, JSON.stringify(config))
  const bad = await cli(s, ['virtual', 'check'])
  assert.equal(bad.code, 1, bad.text)
  assert.match(bad.text, /virtual\.uat\.servers\.nosuch: mcpServers has no server/)
  assert.deepEqual(started(s), [], 'a server started')
})

test('tools --virtual lists a server of the view only, the flag over the variable', async () => {
  const s = setup()
  const hidden = await cli(s, ['tools', 'grafana-sit', '--virtual', 'uat'], { TOOLSCRIPT_VIRTUAL: 'down' })
  assert.equal(hidden.code, 1, hidden.text)
  assert.match(hidden.text, /has no server "grafana-sit"/)
  assert.deepEqual(started(s), [])
  const seen = await cli(s, ['tools', 'tracker', '--virtual', 'uat'])
  assert.equal(seen.code, 0, seen.text)
  assert.match(seen.text, /tracker: connected, 61 tools/)
  assert.deepEqual(started(s), ['tracker'])
})

test('doctor without a view names virtual check when the config has views', async () => {
  const s = setup()
  const doctor = await cli(s, ['doctor'])
  assert.match(doctor.text, /3 virtual servers.*virtual check/)
})

/** The client entries of the temp HOME, as they are written. */
const rawClients = (s, mcpServers) =>
  fs.writeFileSync(path.join(s.home, '.claude.json'), JSON.stringify({ mcpServers }))
const starts = (s, ...words) => ({ command: 'npx', args: ['-y', 'toolscript-mcp', '--config', s.file, ...words] })
const edit = (s, change) => {
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  change(config)
  fs.writeFileSync(s.file, JSON.stringify(config))
}

test('virtual check reports a client entry that selects a view that the config does not have', async () => {
  const s = setup()
  rawClients(s, {
    'by-flag': starts(s, '--virtual', 'prod'),
    'by-variable': { ...starts(s), env: { TOOLSCRIPT_VIRTUAL: 'prod' } },
    'by-empty': { ...starts(s), env: { TOOLSCRIPT_VIRTUAL: '' } },
    'by-reference': { ...starts(s), env: { TOOLSCRIPT_VIRTUAL: '${VIEW}' } },
    good: starts(s, '--virtual', 'uat'),
  })
  const got = await cli(s, ['virtual', 'check'])
  assert.equal(got.code, 1, got.text)
  for (const name of ['by-flag', 'by-variable', 'by-empty'])
    assert.match(got.text, new RegExp(`"${name}".*selects a virtual server that the config does not have`))
  assert.match(got.text, /^not checked: .*"by-reference"/m)
  assert.doesNotMatch(got.text, /"good"|prod|\$\{VIEW\}/)
  // With no view at all, an entry that selects one is refused too.
  edit(s, c => delete c.virtual)
  const none = await cli(s, ['virtual', 'check'])
  assert.equal(none.code, 1, none.text)
  assert.match(none.text, /"good"/)
})

test('virtual check names an old version of a range and of an installed copy, and says when it cannot tell', async () => {
  const s = setup()
  const copy = (version, ...folders) => {
    const root = path.join(tempDir('copy'), ...folders, 'toolscript-mcp')
    fs.mkdirSync(path.join(root, 'dist', 'host'), { recursive: true })
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'toolscript-mcp', version }))
    return path.join(root, 'dist', 'host', 'main.js')
  }
  const node = main => ({ command: 'node', args: [main, '--config', s.file] })
  rawClients(s, {
    ranged: { command: 'npx', args: ['--package=toolscript-mcp@>=1.0.0 <1.1.7', 'toolscript-mcp', '--config', s.file] },
    'old-copy': node(copy('1.1.6', 'node_modules')),
    'new-copy': node(copy('1.1.7')),
    'no-copy': node(path.join(tempDir('gone'), 'toolscript-mcp', 'dist', 'host', 'main.js')),
    global: { command: 'toolscript-mcp.cmd', args: ['--config', s.file] },
    tagged: { command: 'npx', args: ['toolscript-mcp@next', '--config', s.file] },
  })
  const got = await cli(s, ['virtual', 'check'])
  assert.equal(got.code, 1, got.text)
  assert.match(got.text, /"ranged".*runs toolscript-mcp@>=1\.0\.0 <1\.1\.7, which refuses/)
  assert.match(got.text, /"old-copy".*runs toolscript-mcp@1\.1\.6, which refuses/)
  for (const name of ['no-copy', 'global', 'tagged'])
    assert.match(got.text, new RegExp(`^not checked: .*"${name}"`, 'm'))
  assert.doesNotMatch(got.text, /new-copy/)
})

test('virtual check says what it did not check', async () => {
  const s = setup()
  fs.writeFileSync(path.join(s.home, '.claude.json'), '{ not json')
  const got = await cli(s, ['virtual', 'check', 'uat'])
  assert.equal(got.code, 0, got.text)
  assert.match(got.text, /^not checked: the client file .*\.claude\.json/m)
  assert.match(got.text, /^not checked: the tools of grafana-uat: no stored tool list$/m)
  assert.match(got.text, /: no problem found, 3 things not checked$/m)
  // A view of which no server can start is refused by a start: it is a problem.
  edit(s, c => (c.mcpServers['grafana-uat'] = { command: 5 }))
  edit(s, c => (c.virtual.broken = { servers: { 'grafana-uat': {} } }))
  const bad = await cli(s, ['virtual', 'check', 'broken'])
  assert.equal(bad.code, 1, bad.text)
  assert.match(bad.text, /^broken: its only server grafana-uat has errors in the config/m)
  assert.doesNotMatch(bad.text, /no problem/)
})

test('the TOOLSCRIPT_CONFIG of the shell is not that of a client entry', async () => {
  const s = setup()
  rawClients(s, { 'usual-config': { command: 'npx', args: ['toolscript-mcp', '--virtual', 'uat'] } })
  const got = await cli(s, ['virtual', 'list'], { TOOLSCRIPT_CONFIG: s.file })
  assert.equal(got.code, 0, got.text)
  assert.doesNotMatch(got.text, /usual-config/)
})

test('--virtual twice is refused by run, tools, the server and virtual check', async () => {
  const s = setup()
  const twice = ['--virtual', 'uat', '--virtual', 'down']
  const program = path.join(s.tmp, 'program.js')
  fs.writeFileSync(program, 'return 1\n')
  for (const command of [['run', program], ['tools', 'tracker'], []]) {
    const got = await cli(s, [...command, ...twice])
    assert.notEqual(got.code, 0, got.text)
    assert.match(got.text, /--virtual is given more than one time/)
  }
  rawClients(s, { doubled: starts(s, ...twice) })
  const got = await cli(s, ['virtual', 'check'])
  assert.equal(got.code, 1, got.text)
  assert.match(got.text, /"doubled".*gives --virtual more than one time/)
  assert.deepEqual(started(s), [], 'a server started')
})

test('functions try in a view refuses a draft that the view would leave out', async () => {
  const s = setup()
  const draft = path.join(s.tmp, 'draft.md')
  const body = `async () => {\n  // like grafana-sit\n  return await call("mcp__grafana-uat__list_things", {})\n}`
  fs.writeFileSync(draft, fn('draftNote', 'Lists.', body))
  const tried = await cli(s, ['functions', 'try', draft], { TOOLSCRIPT_VIRTUAL: 'uat' })
  assert.equal(tried.code, 1, tried.text)
  assert.match(tried.text, /lib\.draftNote is left out of the virtual server uat: it names the server grafana-sit/)
  assert.deepEqual(started(s), [], 'a server started')
  const wrapped = await cli(s, ['run', '--fn', 'wrapsIt', '--virtual', 'uat'])
  assert.match(
    wrapped.text,
    /lib\.wrapsIt is left out .*: lib\.sitThings, which it takes, names the server grafana-sit/,
  )
})

test('a program in a view takes a hidden function as one that nobody saved, and a refused run keeps the view', async () => {
  const s = setup()
  const run = async name => {
    const program = path.join(s.tmp, `${name}.js`)
    fs.writeFileSync(program, `return await lib.${name}()\n`)
    const got = await cli(s, ['run', program, '--virtual', 'uat'])
    assert.equal(got.code, 1, got.text)
    // The lines of stderr for the functions that the view leaves out are for the person.
    return got.text
      .replace(/^toolscript-mcp: .*\n/gm, '')
      .replaceAll(name, '<f>')
      .replace(/\d+ ms/g, '<ms>')
  }
  assert.equal(await run('sitThings'), await run('sitThingsNot'))
  const refused = path.join(s.tmp, 'refused.js')
  fs.writeFileSync(refused, 'return await call("mcp__grafana-sit__list_things", {})\n')
  await cli(s, ['run', refused, '--virtual', 'uat'])
  const last = fs
    .readFileSync(path.join(s.home, '.toolscript-mcp', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .at(-1)
  assert.deepEqual([JSON.parse(last).ending, JSON.parse(last).virtual], ['refused', 'uat'])
})

test('virtual check warns of a stored tool of a view with the name of a shell', async () => {
  const s = setup()
  edit(s, c => {
    c.mcpServers.tracker.lazy = true
    c.mcpServers.tracker.env.EXTRA_TOOL = 'run_command'
  })
  const host = await open(s, 'legacy', { args: ['--virtual', 'uat'] })
  try {
    await host.run(`return await call("mcp__tracker__list_things", {})`)
  } finally {
    await host.close()
  }
  const got = await cli(s, ['virtual', 'check', 'uat'])
  assert.match(got.text, /^warning: uat: tracker has tools .*: run_command$/m)
  assert.match(got.text, /no problem found, 1 thing not checked, 1 warning$/m)
})

test('virtual check says of each entry that it cannot judge, and prints nothing else of it', async () => {
  const s = setup()
  const npx = (...args) => ({ command: 'npx', args: ['-y', 'toolscript-mcp@1.1.6', ...args] })
  const gone = path.join(s.tmp, 'alt.json')
  rawClients(s, {
    'by-reference': npx('--config', '${APPDATA}/toolscript-mcp/config.json'),
    'by-variable': { ...npx(), env: { TOOLSCRIPT_CONFIG: '${APPDATA}/toolscript-mcp/config.json' } },
    'by-relative': npx('--config', 'elsewhere.json'),
    elsewhere: npx('--config', gone),
    token: { command: 'npx', args: ['--package=toolscript-mcp@1.1.6 MYTOKEN', '--config', s.file] },
    ...(process.platform === 'win32' && { 'by-network': npx('--config', '\\\\host.invalid\\s\\c.json') }),
  })
  const got = await cli(s, ['virtual', 'check'])
  assert.equal(got.code, 0, got.text)
  const named = ['by-reference', 'by-variable', 'by-relative', 'token']
  if (process.platform === 'win32') named.push('by-network')
  for (const name of named) assert.match(got.text, new RegExp(`^not checked: .*"${name}"`, 'm'))
  assert.doesNotMatch(got.text, /elsewhere"|MYTOKEN|host\.invalid|APPDATA\}/)
  // A command line of a shell names its config too.
  rawClients(s, { 'shell-line': { command: 'cmd', args: ['/c', `npx -y toolscript-mcp@1.1.6 --config "${gone}"`] } })
  fs.copyFileSync(s.file, gone)
  const theirs = await cli({ ...s, file: gone }, ['virtual', 'check'])
  assert.equal(theirs.code, 1, theirs.text)
  assert.match(theirs.text, /"shell-line".*runs toolscript-mcp@1\.1\.6,/)
  const usual = await cli(s, ['virtual', 'check'])
  assert.doesNotMatch(usual.text, /shell-line/)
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

test('from: run and functions try give the data of the twin of each view, and refuse the server key', async () => {
  for (const [view, instance, other] of [
    ['sit', 'grafana-sit', 'grafana-uat'],
    ['uat', 'grafana-uat', 'grafana-sit'],
  ]) {
    const s = twins()
    const real = path.join(s.tmp, 'real.js')
    fs.writeFileSync(real, `return await call("mcp__${instance}__list_things", {})\n`)
    const refusedReal = await cli(s, ['run', real, '--virtual', view])
    assert.equal(refusedReal.code, 1, refusedReal.text)
    assert.match(refusedReal.text, new RegExp(`no server ${instance} in `))
    assert.deepEqual(started(s), [], 'a server started')
    assert.equal(stdoutOf(await cli(s, ['run', '--fn', 'grafanaThings', '--virtual', view])).instance, instance)
    const draft = path.join(s.tmp, 'draft.md')
    fs.writeFileSync(draft, fn('draftTwin', 'Lists.', `async () => await call("mcp__grafana__list_things", {})`))
    const tried = await cli(s, ['functions', 'try', draft], { TOOLSCRIPT_VIRTUAL: view })
    assert.equal(tried.code, 0, tried.text)
    assert.match(tried.text, new RegExp(instance))
    assert.ok(!called(s, other), 'the other twin got a call')
    // The refused program, then the run of the function: a trial writes no line.
    assert.deepEqual(
      runLog(s).map(l => l.calls.map(c => c.tool)),
      [[`mcp__${instance}__list_things`], [`mcp__${instance}__list_things`]],
    )
  }
})

test('from: run records and advises a stopped tool by the server key', async () => {
  const s = twins({ policy: [{ match: 'mcp__tracker__*', action: 'allow' }] })
  const program = path.join(s.tmp, 'program.js')
  fs.writeFileSync(
    program,
    'return await call("mcp__grafana__get_thing_6", {})\nawait call("mcp__grafana__list_things", {})\n',
  )
  const got = await cli(s, ['run', program, '--virtual', 'uat'])
  assert.equal(got.code, 1, got.text)
  assert.match(got.text, /- mcp__grafana__get_thing_6: deny/)
  assert.match(got.text, /- mcp__grafana__list_things: ask/)
  assert.match(got.text, /allow .*mcp__grafana-uat__list_things/)
  assert.doesNotMatch(got.text, /allow [^\n]*mcp__grafana__/)
  assert.deepEqual(
    runLog(s).flatMap(l => l.calls.map(c => c.tool)),
    ['mcp__grafana-uat__get_thing_6', 'mcp__grafana-uat__list_things'],
  )
  assert.deepEqual(started(s), [], 'a server started')
})

/** The server instructions and the run_code description as a client of the name `name` reads them. */
const upFront = async (s, era, name, view) => {
  const host = spawnHost(s, { args: ['--virtual', view], env: { TOOLSCRIPT_PROTOCOL: era } })
  const client = createClient(streamTransport(host.child.stdout, host.child.stdin), { timeoutMs: 60_000 })
  const clientInfo = { name, version: '1' }
  const meta = { 'io.modelcontextprotocol/clientInfo': clientInfo }
  const ask = async (method, params = {}) => {
    const reply = await (era === 'legacy'
      ? client.legacyRequest(method, params)
      : client.request(method, params, { meta }))
    assert.ok(reply.error === undefined, `${method}: ${JSON.stringify(reply.error)}`)
    return reply.result
  }
  try {
    let opening
    if (era === 'legacy') {
      opening = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo })
      client.notify('notifications/initialized')
    } else opening = await ask('server/discover')
    const { tools } = await ask('tools/list')
    return `${opening.instructions}\n${tools.find(t => t.name === 'run_code').description}`
  } finally {
    client.close()
    await within(host.exited, 30_000, 'the host exit')
  }
}

const WORKSPACE = [
  'list',
  'search',
  'read',
  'read_image',
  'stat',
  'diff',
  'edit',
  'write',
  'run_task',
  'start_task',
  'read_task',
]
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
  read: ['{path: "nope"}', '{path: "../a"}', '{path: "a.png"}'],
  read_image: ['{path: "a.txt"}'],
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
  fs.writeFileSync(path.join(project, 'a.png'), Buffer.from('89504e470d0a1a0a00', 'hex'))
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
  test(`from ${era}: the tools shown up front have the view names only, and count what the rules leave`, async () => {
    const s = twins()
    const first = await open(s, era, { args: ['--virtual', 'uat'] })
    try {
      await first.run('return await call("mcp__grafana__list_things", {})')
    } finally {
      await first.close()
    }
    for (const name of ['claude-code', 'codex-mcp-client']) {
      const text = await upFront(s, era, name, 'uat')
      assert.match(text, /mcp__grafana__list_things\b/)
      assert.match(text, /returned earlier: /)
      // 61 tools of each twin and tracker, without get_thing_60 of each and the one that a rule of the view denies.
      assert.match(text, /\b119\b/)
      assert.match(text, /Grafana note by name/)
      assert.doesNotMatch(text, /grafana-sit|grafana-uat/)
    }
    const doctor = await cli(s, ['doctor'], { TOOLSCRIPT_VIRTUAL: 'uat' })
    assert.match(doctor.text, /inline[^\n]*claude-code: 1 tool, /)
    // A rule that names the key hides the tool from doctor's count as from the session.
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    config.virtual.uat.policy.push({ match: 'mcp__grafana-uat__list_things', action: 'deny' })
    fs.writeFileSync(s.file, JSON.stringify(config))
    const denied = await cli(s, ['doctor'], { TOOLSCRIPT_VIRTUAL: 'uat' })
    assert.match(denied.text, /inline[^\n]*claude-code: nothing, /)
  })

test('from: virtual list counts, and virtual check reads, the stored tools of a renamed server', async () => {
  const s = twins()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  for (const key of ['grafana-uat', 'tracker']) config.mcpServers[key].lazy = true
  config.mcpServers['grafana-uat'].env.EXTRA_TOOL = 'run_command'
  config.virtual = {
    all: { servers: { grafana: { from: 'grafana-uat' }, tracker: {} } },
    some: { servers: { grafana: { from: 'grafana-uat', tools: ['get_thing_1'] } } },
  }
  fs.writeFileSync(s.file, JSON.stringify(config))
  const host = await open(s, 'legacy', { args: ['--virtual', 'all'] })
  try {
    await host.run('await call("mcp__grafana__list_things", {}); return await call("mcp__tracker__list_things", {})')
  } finally {
    await host.close()
  }
  const listed = await cli(s, ['virtual', 'list'])
  assert.match(listed.text, /^all {2}2 servers {2}123 tools$/m)
  assert.match(listed.text, /^some {2}1 server {2}1 tool$/m)
  const checked = await cli(s, ['virtual', 'check'])
  assert.equal(checked.code, 0, checked.text)
  assert.match(checked.text, /warning: all: grafana-uat has tools .*: run_command/)
  assert.doesNotMatch(checked.text, /warning: some|not checked: the tools of/)
})

for (const era of ['legacy', 'auto'])
  test(`from ${era}: a glob and an ask of the view hold for a renamed server in run_code, run and the up-front text`, async () => {
    const s = twins({ policy: [{ match: 'mcp__*', action: 'allow' }] })
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    config.virtual.uat = {
      servers: { grafana: { from: 'grafana-uat', tools: ['list_things', 'get_thing_1'] } },
      policy: [{ match: 'mcp__grafana-uat__get_thing_1', action: 'ask' }],
    }
    fs.writeFileSync(s.file, JSON.stringify(config))
    // A client that cannot ask a person.
    const host = await openWith(s, era, { args: ['--virtual', 'uat'] }, {})
    try {
      assert.match(await host.run('return await call("mcp__grafana__list_things", {})'), /grafana-uat/)
      const asked = await host.run('return await call("mcp__grafana__get_thing_1", {})')
      assert.match(asked, /mcp__grafana__get_thing_1/)
      assert.match(asked, /mcp__grafana-uat__get_thing_1/)
      const hidden = await host.run('return await call("mcp__grafana__get_thing_2", {})')
      assert.doesNotMatch(hidden, /"instance"|denied|asks the person/)
      assert.doesNotMatch(await host.search('grafana'), /get_thing_2\b/)
    } finally {
      await host.close()
    }
    assert.deepEqual(callsOf(s, 'grafana-uat'), ['list_things'])
    // The log names the server key, with the mark of the view rule on the asked call.
    const marked = runLog(s)
      .flatMap(l => l.calls)
      .filter(c => c.tool === 'mcp__grafana-uat__get_thing_1')
    assert.deepEqual(
      marked.map(c => c.view),
      [true],
    )
    const program = path.join(s.tmp, 'program.js')
    fs.writeFileSync(program, 'return await call("mcp__grafana__get_thing_1", {})\n')
    const ran = await cli(s, ['run', program, '--virtual', 'uat'])
    assert.equal(ran.code, 1, ran.text)
    assert.match(ran.text, /- mcp__grafana__get_thing_1: ask/)
    assert.doesNotMatch(ran.text, /toolscript-mcp allow|main\.js allow/)
    assert.equal(stdoutOf(await cli(s, ['run', '--fn', 'grafanaThings', '--virtual', 'uat'])).instance, 'grafana-uat')
    const text = await upFront(s, era, 'claude-code', 'uat')
    assert.match(text, /mcp__grafana__list_things\b/)
    assert.doesNotMatch(text, /get_thing_2\b|grafana-uat|grafana-sit/)
  })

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
    assert.match(control, /For an image, call mcp__workspace__read_image/)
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

// The tools of a view that are saved functions. `native` holds two servers and a tool for each case.
const SERVICE = { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] }
const NATIVE_TOOLS = {
  seen: 'seenThings',
  echo_args: { function: 'echoArgs', input: SERVICE },
  ask_thing: 'askThing',
  deny_thing: 'denyThing',
  any_things: 'anyThings',
}
const ASKING = { ...CLAUDE_CODE_CAPABILITIES, elicitation: { form: {} } }

/** `setup` with the view `native` and the functions of its tools. `tools` replaces the map of the view. */
const setupNative = (tools = NATIVE_TOOLS) => {
  const s = setup()
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.virtual.native = { servers: Object.fromEntries(IN_UAT.map(k => [k, {}])), ...(tools && { tools }) }
  fs.writeFileSync(s.file, JSON.stringify(config))
  const functions = path.join(s.home, '.toolscript-mcp', 'functions')
  for (const [name, description, body] of [
    ['echoArgs', 'Gives the arguments back.', 'async args => args'],
    ['askThing', 'Reads a thing that needs approval.', 'async () => await call("mcp__tracker__get_thing_59", {})'],
    ['denyThing', 'Reads a denied thing.', 'async () => await call("mcp__tracker__get_thing_60", {})'],
    [
      'anyThings',
      'Reads from one server.',
      'async ({ k, tool = "list_things" }) => await call("mcp__" + k + "__" + tool, {})',
    ],
  ])
    fs.writeFileSync(path.join(functions, `${name}.md`), fn(name, description, body))
  return s
}

const runLines = s => {
  const file = path.join(s.home, '.toolscript-mcp', 'runs.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
}
const calledTools = (s, key) => (called(s, key) ? fs.readFileSync(path.join(s.logs, key), 'utf8') : '')

/**
 * A session of the view `native` whose client can be asked. `call(name, args, retry)` gives the raw result; `prompts` holds the
 * messages that asked. On `legacy` the client answers each prompt with `action` at once.
 */
const openNative = async (s, era, action = 'accept', { capabilities = ASKING, cwd } = {}) => {
  const host = spawnHost(s, { args: ['--virtual', 'native'], env: { TOOLSCRIPT_PROTOCOL: era }, cwd })
  const transport = streamTransport(host.child.stdout, host.child.stdin)
  const client = createClient(transport, { capabilities, timeoutMs: 60_000 })
  const prompts = []
  const inner = transport.onMessage
  transport.onMessage = message => {
    if (message.method === 'elicitation/create') {
      prompts.push(message.params.message)
      transport.send({ jsonrpc: '2.0', id: message.id, result: { action, content: {} } })
    }
    inner(message)
  }
  const request = (method, params) =>
    era === 'legacy' ? client.legacyRequest(method, params) : client.request(method, params)
  if (era === 'legacy') {
    const opened = await client.legacyRequest('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'raw-client', version: '0.0.1' },
    })
    assert.ok(!opened.error, JSON.stringify(opened))
    client.notify('notifications/initialized')
  } else await client.discover()
  return {
    ...host,
    prompts,
    list: async () => (await request('tools/list', {})).result.tools,
    progress: () => client.notifications(m => m.method === 'notifications/progress'),
    call: (name, args, retry = {}) => request('tools/call', { name, arguments: args, ...retry }),
    close: async () => {
      client.close()
      await within(host.exited, 30_000, 'the host exit')
    },
  }
}
const said = reply => reply.result.content[0].text
const accept = first => ({
  inputResponses: { approve: { action: 'accept', content: {} } },
  requestState: first.result.requestState,
})

for (const era of ['legacy', 'auto']) {
  test(`(f) ${era}: the list of a view holds its tools, and without the flag the map changes nothing`, async () => {
    const plain = await transcript(setupNative(null), era)
    assert.equal(firstDiff(await transcript(setupNative(), era), plain), '')
    const s = setupNative()
    const host = await openNative(s, era)
    try {
      const tools = await host.list()
      const own = tools.filter(t => Object.hasOwn(NATIVE_TOOLS, t.name))
      assert.deepEqual(
        own.map(t => t.name),
        Object.keys(NATIVE_TOOLS),
      )
      assert.deepEqual(own[0], {
        name: 'seen',
        description: 'List things of UAT.\nParameters of the arguments object: ()',
        inputSchema: { type: 'object' },
        _meta: { 'anthropic/alwaysLoad': true },
      })
      assert.deepEqual(own[1].inputSchema, SERVICE)
      assert.equal(own[1].description, 'Gives the arguments back.')
      assert.equal(tools.length - own.length, era === 'auto' ? 3 : 2)
      assert.doesNotMatch(JSON.stringify(tools), HIDDEN_WORD)
    } finally {
      await host.close()
    }
  })

  test(`(g) ${era}: a call runs the function as run_code does, with the code of the start, and one run-log line`, async () => {
    const s = setupNative()
    const host = await openNative(s, era)
    try {
      await host.list()
      const same = await host.call('run_code', { code: 'return await lib.seenThings()' })
      // The file changes after the start: the tool keeps the code that was read.
      fs.writeFileSync(
        path.join(s.home, '.toolscript-mcp', 'functions', 'seen.md'),
        fn('seenThings', 'Changed.', 'async () => "changed"'),
      )
      const reply = await host.call('seen', {})
      assert.ok(!reply.result.isError, said(reply))
      assert.match(said(reply), /list_things/)
      assert.doesNotMatch(said(reply), /changed/)
      // The footer is the footer of run_code.
      // It also says that the same call came before, as a second run_code does.
      assert.equal(masked(s, said(reply)).replace(', the same call as #<n>', ''), masked(s, said(same)))
      assert.equal(runLines(s).length, 2)
      const [, line] = runLines(s)
      assert.equal(line.virtual, 'native')
      assert.deepEqual(line.functions, ['seenThings'])
      assert.match(said(await host.call('echo_args', { service: 'a"b) // c' })), /a\\"b\) \/\/ c/)
    } finally {
      await host.close()
    }
    assert.equal(calledTools(s, 'grafana-uat'), '{"tool":"list_things"}\n'.repeat(2))
  })

  test(`(h) ${era}: arguments that do not fit the input are refused, and the function does not run`, async () => {
    const s = setupNative({ seen: { function: 'seenThings', input: SERVICE } })
    const host = await openNative(s, era)
    try {
      await host.list()
      for (const args of [{}, { service: 7 }]) {
        const reply = await host.call('seen', args)
        assert.equal(reply.result.isError, true)
        assert.match(said(reply), /^not run: the arguments do not fit the input of seen: .*did not run\.$/)
      }
    } finally {
      await host.close()
    }
    assert.ok(!called(s, 'grafana-uat'))
    assert.deepEqual(runLines(s), [])
  })

  test(`(i) ${era}: a tool has the rights of the view: a denied tool and a hidden server stay refused`, async () => {
    const s = setupNative()
    const host = await openNative(s, era)
    try {
      await host.list()
      const denied = await host.call('deny_thing', {})
      assert.equal(denied.result.isError, true)
      assert.match(said(denied), /get_thing_60/)
      for (const k of ['grafana-sit', 'github-work'])
        assert.equal((await host.call('any_things', { k })).result.isError, true)
      // A name built at call time has no approval, even inside a saved function.
      for (const tool of ['get_thing_59', 'get_thing_60'])
        assert.equal((await host.call('any_things', { k: 'tracker', tool })).result.isError, true)
      assert.ok(!(await host.call('any_things', { k: 'grafana-uat' })).result.isError)
    } finally {
      await host.close()
    }
    assert.ok(!called(s, 'grafana-sit') && !called(s, 'github-work') && !called(s, 'tracker'))
    assert.equal(host.prompts.length, 0)
  })
}

test('(j) legacy: an ask tool inside the function asks the person, and a decline runs nothing', async () => {
  for (const action of ['accept', 'decline']) {
    const s = setupNative()
    const host = await openNative(s, 'legacy', action)
    try {
      const reply = await host.call('ask_thing', {})
      assert.equal(host.prompts.length, 1)
      assert.match(host.prompts[0], /get_thing_59/)
      assert.match(host.prompts[0], /lib\.askThing/)
      assert.equal(reply.result.isError === true, action === 'decline', said(reply))
      assert.equal(called(s, 'tracker'), action === 'accept')
    } finally {
      await host.close()
    }
  }
})

test('(j) auto: an ask tool gives input_required, and its state is for this tool with these arguments only', async () => {
  const s = setupNative({ ...NATIVE_TOOLS, ask_too: 'askThing' })
  const host = await openNative(s, 'auto')
  try {
    const ask = async (name, args) => {
      const reply = await host.call(name, args)
      assert.equal(reply.result?.resultType, 'input_required', JSON.stringify(reply).slice(0, 400))
      return reply
    }
    for (const [name, args] of [
      ['ask_too', {}],
      ['ask_thing', { n: 2 }],
      ['run_code', { code: 'return await lib.askThing({})' }],
    ]) {
      const first = await ask('ask_thing', {})
      const other = await host.call(name, args, accept(first))
      assert.equal(other.error?.code, -32602, `${name}: ${JSON.stringify(other).slice(0, 300)}`)
    }
    assert.ok(!called(s, 'tracker'))
    const first = await ask('ask_thing', {})
    assert.match(first.result.inputRequests.approve.params.message, /get_thing_59/)
    const done = await host.call('ask_thing', {}, accept(first))
    assert.ok(!done.result.isError, JSON.stringify(done).slice(0, 300))
    assert.equal(calledTools(s, 'tracker'), '{"tool":"get_thing_59"}\n')
  } finally {
    await host.close()
  }
})

test('(j) auto: a new deny rule takes effect while a view tool waits for approval', async () => {
  const s = setupNative()
  const host = await openNative(s, 'auto')
  try {
    const first = await host.call('ask_thing', {})
    assert.ok(first.result.inputRequests.approve)
    assert.deepEqual(runLines(s), [])
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    config.policy.unshift({ match: 'mcp__tracker__get_thing_59', action: 'deny' })
    fs.writeFileSync(s.file, JSON.stringify(config))
    const denied = await host.call('ask_thing', {}, accept(first))
    assert.equal(denied.result.isError, true)
    assert.match(said(denied), /mcp__tracker__get_thing_59 is denied/)
    assert.ok(!called(s, 'tracker'))
  } finally {
    await host.close()
  }
})

test('(k) a tool that cannot be served stops the start, with its place', async () => {
  for (const [tools, place] of [
    [{ t: 'gone' }, /virtual\.native\.tools\.t: no saved function gone/],
    [{ t: 'sitThings' }, /virtual\.native\.tools\.t: lib\.sitThings is left out/],
    [{ run_code: 'seenThings' }, /virtual\.native\.tools\.run_code: toolscript-mcp has a tool/],
    [Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t${i}`, 'seenThings'])), /at most 8 tools/],
    [{ t: { function: 'seenThings', input: { properties: { a: { type: 'nope' } } } } }, /not a JSON schema/],
    [{ t: { function: 'seenThings', input: { properties: { a: 'string' } } } }, /input\/properties\/a must be/],
  ]) {
    const s = setupNative(tools)
    const host = spawnHost(s, { args: ['--virtual', 'native'] })
    assert.equal(await within(host.exited, 30_000, 'the exit'), 1, host.stderr())
    assert.match(host.stderr(), place)
    assert.deepEqual(started(s), [])
  }
})

test('(l) virtual check and doctor name a tool that cannot be served, and check starts no server', async () => {
  const s = setupNative({ t: 'gone', u: 'sitThings' })
  const places = [/virtual\.native\.tools\.t: no saved function gone/, /virtual\.native\.tools\.u: lib\.sitThings/]
  const checked = await cli(s, ['virtual', 'check'])
  assert.equal(checked.code, 1, checked.text)
  for (const place of places) assert.match(checked.text, place)
  assert.deepEqual(started(s), [])
  for (const env of [{}, { TOOLSCRIPT_VIRTUAL: 'native' }]) {
    const doctor = await cli(s, ['doctor'], env)
    assert.equal(doctor.code, 1, doctor.text)
    for (const place of places) assert.match(doctor.text, place)
  }
})

for (const era of ['legacy', 'auto'])
  test(`(m) ${era}: a tool call reports the progress of its nested calls`, async () => {
    const s = setupNative()
    const host = await openNative(s, era)
    try {
      const plain = await host.call('seen', {})
      assert.ok(!plain.result.isError, said(plain))
      assert.deepEqual(host.progress(), [])
      const reply = await host.call('seen', {}, { _meta: { progressToken: 'p1' } })
      assert.ok(!reply.result.isError, said(reply))
      assert.deepEqual(
        host.progress().map(m => m.params),
        [{ progressToken: 'p1', progress: 1, message: 'Nested call 1 reported 1 of 2' }],
      )
    } finally {
      await host.close()
    }
  })

test('(n) auto: a view tool waits for roots and runs once inside the narrower client root', async () => {
  const s = setupNative({ files: 'listsProject' })
  const project = tempDir('project')
  const sub = path.join(project, 'client folder')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(project, 'outside.txt'), 'outside')
  fs.writeFileSync(path.join(sub, 'readme.txt'), 'hello')
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.workspace = { roots: [{ path: project }] }
  config.virtual.native.servers.workspace = {}
  fs.writeFileSync(s.file, JSON.stringify(config))
  fs.writeFileSync(
    path.join(s.home, '.toolscript-mcp', 'functions', 'lists.md'),
    fn('listsProject', 'Lists the project.', 'async () => await call("mcp__workspace__list", {})'),
  )
  const capabilities = { ...ASKING, roots: { listChanged: true } }
  const host = await openNative(s, 'auto', 'accept', { capabilities, cwd: project })
  try {
    const first = await host.call('files', {})
    assert.equal(first.result?.resultType, 'input_required', JSON.stringify(first).slice(0, 400))
    assert.deepEqual(Object.keys(first.result.inputRequests), ['roots'])
    assert.deepEqual(runLines(s), [])
    const retry = {
      inputResponses: { roots: { roots: [{ uri: pathToFileURL(sub).href }] } },
      requestState: first.result.requestState,
    }
    const done = await host.call('files', {}, retry)
    assert.ok(!done.result?.isError, JSON.stringify(done).slice(0, 400))
    assert.match(said(done), /readme\.txt/)
    assert.doesNotMatch(said(done), /outside\.txt/)
    assert.equal((await host.call('files', {}, retry)).error?.code, -32602)
    assert.equal(runLines(s).length, 1)
  } finally {
    await host.close()
  }
})

for (const era of ['legacy', 'auto'])
  test(`from ${era}: a saved tool asks for the real server and cannot call outside its view`, async () => {
    const s = setupNative({ ask_thing: 'askThing', any_things: 'anyThings' })
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    // The function writes tracker, which is now the view name of grafana-uat.
    delete config.mcpServers.tracker
    config.virtual = {
      native: {
        tools: config.virtual.native.tools,
        servers: { tracker: { from: 'grafana-uat', tools: ['get_thing_5*'] } },
        policy: [
          { match: 'mcp__grafana-uat__get_thing_59', action: 'ask' },
          { match: 'mcp__grafana-uat__get_thing_58', action: 'deny' },
        ],
      },
    }
    config.policy = [{ match: 'mcp__*', action: 'allow' }]
    fs.writeFileSync(s.file, JSON.stringify(config))
    const host = await openNative(s, era)
    try {
      for (const [k, tool] of [
        ['tracker', 'get_thing_1'],
        ['tracker', 'get_thing_58'],
        ['tracker', 'get_thing_59'],
        ['grafana-uat', 'get_thing_50'],
      ]) {
        const refused = await host.call('any_things', { k, tool })
        assert.equal(refused.result.isError, true, JSON.stringify(refused))
      }
      assert.deepEqual(callsOf(s, 'grafana-uat'), [])
      const first = await host.call('ask_thing', {})
      if (era === 'auto') assert.deepEqual(callsOf(s, 'grafana-uat'), [])
      const prompt = era === 'auto' ? first.result.inputRequests.approve.params.message : host.prompts[0]
      assert.match(prompt, /mcp__grafana-uat__get_thing_59/)
      const done = era === 'auto' ? await host.call('ask_thing', {}, accept(first)) : first
      assert.ok(!done.result.isError, said(done))
      assert.deepEqual(callsOf(s, 'grafana-uat'), ['get_thing_59'])
      assert.equal(runLines(s).at(-1).calls[0].tool, 'mcp__grafana-uat__get_thing_59')
    } finally {
      await host.close()
    }
  })

// A refusal by a rule of the view is marked in the run log of `run`, so `runs` gives no advice about an allow rule.
test('run --virtual marks a call that a rule of the view refused', async () => {
  const s = setup()
  const file = path.join(s.tmp, 'ask.js')
  fs.writeFileSync(file, 'return await call("mcp__tracker__get_thing_2", {})')
  const { code, text } = await cli(s, ['run', file, '--virtual', 'narrow'])
  assert.equal(code, 1, text)
  const [refusedCall] = runLines(s).at(-1).calls
  assert.equal(refusedCall.decision, 'unapproved')
  assert.equal(refusedCall.view, true)
})

test('run --fn says whether a view hides a server or a tool, and the name that it gives a server', async () => {
  const s = setup({ extra: true })
  const why = async (name, view) => {
    const { code, text } = await cli(s, ['run', '--fn', name, '--virtual', view])
    assert.equal(code, 1, text)
    return text
  }
  assert.match(
    await why('sitThings', 'uat'),
    /lib\.sitThings is left out .*: it names the server grafana-sit, outside it/,
  )
  assert.match(await why('exportsIt', 'narrow'), /it names the tool mcp__tracker__secret_export, outside it/)
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  // The name of the view is free: the server that the config calls so is gone.
  delete config.mcpServers.tracker
  config.virtual = { renamed: { servers: { tracker: { from: 'grafana-uat' } } } }
  fs.writeFileSync(s.file, JSON.stringify(config))
  assert.match(await why('seenThings', 'renamed'), /it names the server grafana-uat, which the view calls tracker/)
})

for (const era of ['legacy', 'auto'])
  test(`${era}: the arguments of a view tool are data, never code that the check reads`, async () => {
    const s = setupNative({ echo: 'echoArgs', codes: 'codesOf', ask_thing: 'askThing', deny_thing: 'denyThing' })
    // The line reader of the raw client also splits at U+2028, so this function answers with code points.
    fs.writeFileSync(
      path.join(s.home, '.toolscript-mcp', 'functions', 'codes.md'),
      fn('codesOf', 'Gives the code points.', 'async ({ text }) => [...text].map(c => c.codePointAt(0))'),
    )
    const host = await openNative(s, era)
    try {
      await host.list()
      for (const args of [
        { text: "call('mcp__tracker__get_thing_60', {})" },
        { text: 'call("mcp__tracker__get_thing_59", {})' },
        { text: 'mcp__tracker__get_thing_59' },
        { text: 'use lib.askThing and lib.denyThing, or tools.tracker' },
        { quotes: 'a\'b"c`${1}`\\', proto: '{"__proto__": 1}', long: 'x'.repeat(10_000) },
      ]) {
        const reply = await host.call('echo', args)
        assert.ok(reply.result?.content !== undefined && !reply.result.isError, JSON.stringify(reply).slice(0, 600))
        assert.deepEqual(JSON.parse(said(reply).split('\n\n---')[0]), args)
      }
      const codes = await host.call('codes', { text: 'a\u2028\u2029' })
      assert.deepEqual(JSON.parse(said(codes).split('\n\n---')[0]), [97, 0x2028, 0x2029])
      assert.deepEqual(host.prompts, [])
    } finally {
      await host.close()
    }
  })

for (const era of ['legacy', 'auto'])
  test(`${era}: a view tool that fails says that a change of its file needs a restart of the client`, async () => {
    const s = setupNative({ breaks: 'breaksNow' })
    fs.writeFileSync(
      path.join(s.home, '.toolscript-mcp', 'functions', 'breaks.md'),
      fn('breaksNow', 'Throws.', 'async () => { throw new Error("old code") }'),
    )
    const host = await openNative(s, era)
    try {
      await host.list()
      assert.match(said(await host.call('breaks', {})), /A saved function failed[\s\S]*restarts the client/)
      const direct = said(await host.call('run_code', { code: 'return await lib.breaksNow()' }))
      assert.match(direct, /A saved function failed/)
      assert.doesNotMatch(direct, /restart/)
    } finally {
      await host.close()
    }
  })

test('auto: add_hint in a view refuses a full tool name that the view does not have', async () => {
  const s = setup({ extra: true })
  const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  config.mcpServers.tracker.env.BENCH_EXTRA = JSON.stringify([...EXTRA, 'list_things-raw'])
  fs.writeFileSync(s.file, JSON.stringify(config))
  const host = spawnHost(s, { args: ['--virtual', 'narrow'], env: { TOOLSCRIPT_PROTOCOL: 'auto' } })
  const transport = streamTransport(host.child.stdout, host.child.stdin)
  const client = createClient(transport, { capabilities: ASKING, timeoutMs: 60_000 })
  await client.discover()
  const call = async (name, args) => (await client.request('tools/call', { name, arguments: args })).result
  const add = (text, tools = []) => call('add_hint', { server: 'tracker', text, why: 'seen in a run', tools })
  try {
    await call('search_tools', { query: 'tracker' })
    for (const [text, tools, name] of [
      ['Use mcp__tracker__secret_export for a report.', [], 'mcp__tracker__secret_export'],
      ['Use mcp__tracker__get_nonsense first.', [], 'mcp__tracker__get_nonsense'],
      ['Use mcp__grafana-sit__list_things first.', [], 'mcp__grafana-sit__list_things'],
      ['One call is enough.', ['mcp__tracker__secret_delete'], 'mcp__tracker__secret_delete'],
      ['**Never call mcp__tracker__secret_export**', [], 'mcp__tracker__secret_export'],
    ]) {
      const refused = await add(text, tools)
      assert.equal(refused.isError, true, JSON.stringify(refused))
      assert.ok(refused.content[0].text.includes(name), refused.content[0].text)
    }
    const taken = await add('Call mcp__tracker__get_thing_1.items or mcp__tracker__get_* first.', ['get_thing_1'])
    assert.ok(!taken.isError, JSON.stringify(taken))
    // The view has `list_things`. The server has `list_things-raw`, which the view hides, and no `list_things-foo`: one answer.
    for (const tool of ['list_things-raw', 'list_things-foo']) {
      const same = await add(`Use mcp__tracker__${tool} first.`)
      assert.ok(!same.isError, JSON.stringify(same))
    }
  } finally {
    client.close()
    await within(host.exited, 30_000, 'the host exit')
  }
})

// The policy is read again after the person answers a prompt of a legacy connection.
const TICKET_59 = 'return await call("mcp__tracker__get_thing_59", {})'

/**
 * One `run_code` call of a legacy client. `edit(policy)` changes the config before the call (`before`) or while a prompt is
 * open (`during(n, policy)`, n from 1). A function that gives a text writes it as the whole config. `answers` are the
 * answers of the prompts in order.
 */
const legacyRun = async ({ before, during = () => undefined, answers }) => {
  const s = setup({ virtual: false })
  const host = spawnHost(s, { env: { TOOLSCRIPT_PROTOCOL: 'legacy' } })
  const transport = streamTransport(host.child.stdout, host.child.stdin)
  const client = createClient(transport, { capabilities: ASKING, timeoutMs: 60_000 })
  const edit = change => {
    if (change === undefined) return
    if (typeof change === 'string') return fs.writeFileSync(s.file, change)
    const config = JSON.parse(fs.readFileSync(s.file, 'utf8'))
    config.policy = change
    fs.writeFileSync(s.file, JSON.stringify(config))
  }
  const policyNow = () => JSON.parse(fs.readFileSync(s.file, 'utf8')).policy
  const prompts = []
  const inner = transport.onMessage
  transport.onMessage = message => {
    if (message.method === 'elicitation/create') {
      prompts.push(message.params.message)
      edit(during(prompts.length, policyNow()))
      const action = answers[prompts.length - 1] ?? 'decline'
      transport.send({ jsonrpc: '2.0', id: message.id, result: { action, content: {} } })
    }
    inner(message)
  }
  await client.legacyRequest('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: ASKING,
    clientInfo: { name: 'raw-client', version: '0.0.1' },
  })
  client.notify('notifications/initialized')
  try {
    // The first request waits for the start of the server, so an edit before the call is a change after the start.
    await client.legacyRequest('tools/list', {})
    edit(before?.(policyNow()))
    const reply = await client.legacyRequest('tools/call', { name: 'run_code', arguments: { code: TICKET_59 } })
    return { reply, prompts, calls: calledTools(s, 'tracker') }
  } finally {
    client.close()
    await within(host.exited, 30_000, 'the host exit')
  }
}
const RAN = '{"tool":"get_thing_59"}\n'
const loosened = policy => policy.filter(r => r.action !== 'ask')
const denying = n => policy => [{ match: `mcp__tracker__get_thing_${n}`, action: 'deny' }, ...policy]

test('legacy: the policy that stands when the person answers counts for the run', async () => {
  const denied = await legacyRun({ during: (n, p) => (n === 1 ? denying(59)(p) : undefined), answers: ['accept'] })
  assert.equal(denied.reply.result.isError, true, said(denied.reply))
  assert.match(said(denied.reply), /is denied by/)
  assert.equal(denied.prompts.length, 1)
  assert.equal(denied.calls, '')

  // Stricter for another tool: the person is asked again under the new policy.
  const again = await legacyRun({
    during: (n, p) => (n === 1 ? denying(2)(p) : undefined),
    answers: ['accept', 'accept'],
  })
  assert.ok(!again.reply.result.isError, said(again.reply))
  assert.equal(again.prompts.length, 2)
  assert.match(said(again.reply), /The policy changed/)
  assert.equal(again.calls, RAN)

  // Looser: the change asks for its own approval, and a decline keeps the policy in force. The result says so.
  const looser = await legacyRun({
    during: (n, p) => (n === 1 ? loosened(p) : undefined),
    answers: ['accept', 'decline'],
  })
  assert.ok(!looser.reply.result.isError, said(looser.reply))
  assert.equal(looser.prompts.length, 2)
  assert.match(looser.prompts[1], /Apply the new policy\?/)
  assert.match(said(looser.reply), /The person did not approve it/)
  assert.equal(looser.calls, RAN)
})

test('legacy: a policy prompt with no answer is not asked a second time in the same run', async () => {
  const run = await legacyRun({ before: loosened, answers: ['cancel', 'accept', 'accept'] })
  assert.ok(!run.reply.result.isError, said(run.reply))
  assert.equal(run.prompts.length, 2, run.prompts.join('\n----\n'))
  assert.match(run.prompts[0], /Apply the new policy\?/)
  assert.equal(said(run.reply).match(/The person did not approve it/g)?.length, 1, said(run.reply))
  assert.equal(run.calls, RAN)

  // A policy that changed since the prompt with no answer is asked.
  const changed = await legacyRun({
    before: loosened,
    during: (n, p) => (n === 2 ? [{ match: 'mcp__*', action: 'allow' }] : undefined),
    answers: ['cancel', 'accept', 'decline'],
  })
  assert.equal(changed.prompts.length, 3, changed.prompts.join('\n----\n'))
  assert.match(changed.prompts[2], /Apply the new policy\?/)
  assert.equal(changed.calls, RAN)
})

test('legacy: a config that does not read while the prompt is open: the result says that the last policy ran', async () => {
  for (const broken of ['{"policy": [', undefined]) {
    const run = await legacyRun({ during: () => broken ?? '', answers: ['accept'] })
    assert.ok(!run.reply.result.isError, said(run.reply))
    assert.match(said(run.reply), /## Policy not reloaded/)
    assert.equal(run.calls, RAN)
  }
})

test('legacy: a policy that changes after each approval ends the run with that reason', async () => {
  const run = await legacyRun({ during: (n, p) => denying(n)(p), answers: ['accept', 'accept', 'accept', 'accept'] })
  assert.equal(run.reply.result.isError, true, said(run.reply))
  assert.match(said(run.reply), /the policy changed after each approval/)
  assert.doesNotMatch(said(run.reply), /did not approve/)
  assert.equal(run.prompts.length, 4)
  assert.equal(run.calls, '')
})

for (const era of ['legacy', 'auto'])
  test(`${era}: a view tool that is refused a tool gives no advice to write the name in call()`, async () => {
    const s = setupNative()
    const host = await openNative(s, era)
    try {
      await host.list()
      const args = { k: 'tracker', tool: 'get_thing_59' }
      const refused = await host.call('any_things', args)
      assert.match(said(refused), /No policy rule allows mcp__tracker__get_thing_59/)
      assert.doesNotMatch(said(refused), /run again|call\("/)
      // The caller of run_code wrote the program, so it keeps the advice.
      const own = said(await host.call('run_code', { code: `return await lib.anyThings(${JSON.stringify(args)})` }))
      assert.match(own, /run again/)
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
// CI packs the pinned version, so there a compare that did not run is a failure.
else if (!OLD.some(d => versionOf(d) === PINNED)) {
  console.log(`the byte compare with ${PINNED} did not run: --old is ${OLD.map(versionOf).join(', ')}`)
  if (process.env.CI) failed++
}
console.log(`${cases.length - failed} of ${cases.length} passed`)
process.exit(failed === 0 ? 0 : 1)
