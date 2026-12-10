// Skills on a 2026-07-28 connection (issue #92, S2, gate G16), on the built host (dist/host/main.js), with the raw client of C0
// and no SDK. Run `npm run build` first.
//
//   node tests/skills-serve.e2e.mjs
//
// With `TOOLSCRIPT_PROTOCOL=auto` and a config that names a Jira-like server, a modern client finds the bundled Jira hint through
// the extension (`skills/list`, `skills/get`) and through `resources/list` and `resources/read`, and the text it reads hashes to
// the digest of the entry. A hint file added to or removed from the temp HOME shows at the next request. With no applying skill,
// with `legacy`, with an `initialize` opening on `auto` and with `TOOLSCRIPT_SKILLS=0`, the instance has no `resources`, no
// extension and answers `skills/list` with -32601. A URI that is not in the list is not found, and no answer holds a path.
// Every process has a temp HOME, USERPROFILE, APPDATA and TMP. Every wait ends at a deadline.

import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport, within } from './modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAIN = process.env.TOOLSCRIPT_E2E_MAIN || path.join(ROOT, 'dist', 'host', 'main.js')
const FAKE = path.join(ROOT, 'bench', 'fake-server.mjs')
const WIN = process.platform === 'win32'
const SKILLS_ID = 'io.modelcontextprotocol/skills'

const children = new Set()
const folders = []
const tempDir = name => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `toolscript-skills-${name}-`)))
  folders.push(dir)
  return dir
}
const killTree = pid => {
  if (WIN) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
}
const sha = text => crypto.createHash('sha256').update(text).digest('hex')

const BENCH = { command: process.execPath, args: [FAKE] }
/** `atlassian` is named by the bundled Jira hint; `fake` by the hint files of the cases. */
const CONFIGS = {
  jira: { mcpServers: { atlassian: BENCH, fake: BENCH }, policy: [{ match: 'mcp__*', action: 'allow' }] },
  plain: { mcpServers: { bench: BENCH }, policy: [{ match: 'mcp__bench__*', action: 'allow' }] },
  asking: {
    mcpServers: { atlassian: BENCH },
    policy: [
      { match: 'mcp__atlassian__get_deploys', action: 'ask' },
      { match: 'mcp__atlassian__*', action: 'allow' },
    ],
  },
}

/** A host of the built server with a raw client. `env`: variables on top of the clean ones. */
const start = (config, { env = {}, capabilities = CLAUDE_CODE_CAPABILITIES, setup, main = MAIN } = {}) => {
  const home = tempDir('home')
  setup?.(home)
  const tmp = tempDir('tmp')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  const file = path.join(tempDir('config'), 'config.json')
  fs.writeFileSync(file, JSON.stringify(config))
  const base = { ...process.env }
  for (const name of Object.keys(base)) if (name.startsWith('TOOLSCRIPT_')) delete base[name]
  const child = spawn(process.execPath, [main, '--config', file], {
    env: {
      ...base,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      TOOLSCRIPT_SHARE: '0',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  let stderr = ''
  child.stderr.on('data', d => (stderr = (stderr + d).slice(-20_000)))
  const transport = streamTransport(child.stdout, child.stdin)
  const client = createClient(transport, { capabilities, timeoutMs: 60_000 })
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)))
  return {
    client,
    child,
    home,
    file,
    exited,
    stderr: () => stderr,
    stdoutLines: () => transport.raw,
    close: async () => {
      client.close()
      await within(exited, 20_000, 'the host exit').catch(() => killTree(child.pid))
      await exited
    },
  }
}

const hintsDirOf = home => path.join(home, '.toolscript-mcp', 'hints')
const hintsDir = host => hintsDirOf(host.home)
const putHintAt = (home, name, text) => {
  fs.mkdirSync(hintsDirOf(home), { recursive: true })
  fs.writeFileSync(path.join(hintsDirOf(home), name), text)
}
const BAD = home => putHintAt(home, 'bad.md', Buffer.from([0xff, 0xfe, 0xfd]))
const ok = reply => {
  assert.ok(reply.error === undefined, JSON.stringify(reply.error))
  return reply.result
}
const onlyJsonRpc = host => {
  for (const line of host.stdoutLines())
    assert.equal(JSON.parse(line).jsonrpc, '2.0', `not JSON-RPC: ${line.slice(0, 80)}`)
}
const skillsOf = async host => ok(await host.client.request('skills/list', {})).skills
const AUTO = { TOOLSCRIPT_PROTOCOL: 'auto' }

const cases = []
const test = (name, fn) => cases.push([name, fn])

// Each case runs with the variable `auto` and with no variable (the default is `auto`, 048).
for (const env of [AUTO, {}])
  test(`a modern client finds the bundled Jira hint through the extension and through resources, with equal bytes${env === AUTO ? '' : ', with no variable'}`, async () => {
    const host = start(CONFIGS.jira, { env })
    try {
      const found = ok(await host.client.discover())
      assert.deepEqual(Object.keys(found.capabilities).sort(), ['extensions', 'resources', 'tools'])
      assert.deepEqual(found.capabilities.extensions, { [SKILLS_ID]: {} })
      const listed = ok(await host.client.request('skills/list', {}))
      assert.equal(listed.ttlMs, 0)
      assert.equal(listed.cacheScope, 'private')
      const jira = listed.skills.find(s => s.frontmatter.name.includes('jira'))
      assert.ok(jira, JSON.stringify(listed.skills.map(s => s.frontmatter.name)))
      assert.match(jira.uri, /^skill:\/\/toolscript\/[a-z0-9-]+\/SKILL\.md$/)
      assert.deepEqual(
        jira.resources.map(r => r.uri),
        [jira.uri],
        'one file for each skill',
      )
      const got = ok(await host.client.request('skills/get', { uri: jira.uri }))
      assert.deepEqual(got.skill, jira)
      const resources = ok(await host.client.request('resources/list', {})).resources
      assert.deepEqual(
        resources.map(r => [r.uri, r.name, r.description]),
        listed.skills.map(s => [s.uri, s.frontmatter.name, s.frontmatter.description]),
        'resources/list holds the same URIs, names and descriptions and nothing else',
      )
      const read = ok(await host.client.request('resources/read', { uri: jira.uri })).contents
      assert.equal(read.length, 1)
      assert.equal(read[0].uri, jira.uri)
      const text = read[0].text
      assert.equal(
        jira.resources[0].digest.replace(/^sha256:/, ''),
        sha(text),
        'the digest is of the bytes that are read',
      )
      assert.equal(jira.resources[0].size, Buffer.byteLength(text))
      assert.ok(text.includes('cloudId'), 'the text is the hint')
      // The cap of S1: names and descriptions together.
      const chars = listed.skills.reduce((n, s) => n + s.frontmatter.name.length + s.frontmatter.description.length, 0)
      assert.ok(chars <= 1000, `${chars} characters of names and descriptions`)
      assert.ok(!listed.skills.some(s => 'allowed-tools' in s.frontmatter), 'no allowed-tools')
      // No path or home folder in any answer. A modern connection of a process with Skills on lists add_hint as a third tool.
      const everything = JSON.stringify([found, listed, resources, read])
      assert.ok(!everything.includes(host.home) && !/[A-Za-z]:\\|\/Users\//.test(everything), 'no path in an answer')
      const tools = ok(await host.client.request('tools/list', {})).tools
      assert.deepEqual(
        tools.map(t => t.name),
        ['run_code', 'search_tools', 'add_hint'],
      )
      onlyJsonRpc(host)
    } finally {
      await host.close()
    }
  })

test('raising the count lists 12 skills when the default character budget fits them', async () => {
  const host = start(CONFIGS.plain, {
    env: { TOOLSCRIPT_SKILLS_MAX: '20' },
    setup: home => {
      for (let i = 0; i < 8; i++)
        putFunctionAt(home, `f${i}`, 'Returns the identifier for the case.', 'async ({ id }) => { return id }')
      for (let i = 0; i < 4; i++) putHintAt(home, `ref-${i}.md`, `---\nservers: [bench]\n---\n- Note ${i}\n`)
    },
  })
  try {
    ok(await host.client.discover())
    const skills = await skillsOf(host)
    const names = skills.map(s => s.frontmatter.name)
    assert.deepEqual(names, [
      'f0',
      'f1',
      'f2',
      'f3',
      'f4',
      'f5',
      'f6',
      'f7',
      'ref-0-hints',
      'ref-1-hints',
      'ref-2-hints',
      'ref-3-hints',
    ])
    const resources = ok(await host.client.request('resources/list', {})).resources
    assert.deepEqual(
      resources.map(r => r.name),
      names,
    )
  } finally {
    await host.close()
  }
})

test('the character cap merges before the count cap, while off hints remain search-only', async () => {
  const host = start(CONFIGS.plain, {
    env: { TOOLSCRIPT_SKILLS_MAX: '20', TOOLSCRIPT_SKILLS_CHARS: '200' },
    setup: home => {
      for (let i = 0; i < 4; i++) putHintAt(home, `ref-${i}.md`, `---\nservers: [bench]\n---\n- Note ${i}\n`)
      putHintAt(home, 'disabled.md', '---\nservers: [bench]\nskill: off\n---\n- Search-only note.\n')
      putHintAt(home, 'invalid.md', '---\nservers: [bench]\nskill: FAKE-PRIVATE-VALUE\n---\n- Invalid hint note.\n')
    },
  })
  try {
    ok(await host.client.discover())
    const skills = await skillsOf(host)
    assert.ok(skills.length < 4)
    assert.ok(skills.reduce((n, s) => n + s.frontmatter.name.length + s.frontmatter.description.length, 0) <= 200)
    const more = skills.at(-1)
    assert.equal(more.frontmatter.name, 'more-hints')
    const body = ok(await host.client.request('resources/read', { uri: more.uri })).contents[0].text
    assert.match(body, /## ref-3-hints/)
    assert.doesNotMatch(body, /Search-only note|Invalid hint note|disabled-hints|invalid-hints/)
    const result = ok(await host.client.request('tools/call', { name: 'search_tools', arguments: { query: 'bench' } }))
    const found = result.content[0].text
    assert.match(found, /Search-only note/)
    assert.doesNotMatch(found, /Invalid hint note/)
    assert.match(host.stderr(), /skills: skipped "invalid\.md": skill must be off, or leave the line out/)
    assert.doesNotMatch(host.stderr(), /FAKE-PRIVATE-VALUE/)
  } finally {
    await host.close()
  }
})

test('a hint file in the temp HOME shows at the next skills/list, and is gone when it is removed', async () => {
  const host = start(CONFIGS.jira, { env: AUTO })
  try {
    ok(await host.client.discover())
    const before = (await skillsOf(host)).map(s => s.uri)
    putHintAt(host.home, 'extra-notes.md', '---\nservers: [fake]\n---\n- fake notes for the case\n')
    const during = await skillsOf(host)
    const added = during.filter(s => !before.includes(s.uri))
    assert.equal(added.length, 1, JSON.stringify(during.map(s => s.uri)))
    const read = ok(await host.client.request('resources/read', { uri: added[0].uri })).contents[0].text
    assert.ok(read.includes('fake notes for the case'))
    fs.rmSync(path.join(hintsDir(host), 'extra-notes.md'))
    assert.deepEqual(
      (await skillsOf(host)).map(s => s.uri),
      before,
    )
    const gone = await host.client.request('resources/read', { uri: added[0].uri })
    assert.ok(gone.error !== undefined, 'a skill that S1 no longer gives is not found')
  } finally {
    await host.close()
  }
})

test('a file in pending/, a project hint folder or a link is never in an answer', async () => {
  const host = start(CONFIGS.jira, { env: AUTO })
  try {
    ok(await host.client.discover())
    const baseline = JSON.stringify(await skillsOf(host))
    fs.mkdirSync(path.join(hintsDir(host), 'pending'), { recursive: true })
    fs.writeFileSync(path.join(hintsDir(host), 'pending', 'queued.md'), '---\nservers: [fake]\n---\n- PENDING-TEXT\n')
    const project = path.join(host.home, 'project', '.toolscript-mcp', 'hints')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'proj.md'), '---\nservers: [fake]\n---\n- PROJECT-TEXT\n')
    const outside = path.join(tempDir('outside'), 'outside.md')
    fs.writeFileSync(outside, '---\nservers: [fake]\n---\n- LINKED-TEXT\n')
    try {
      fs.symlinkSync(outside, path.join(hintsDir(host), 'linked.md'))
    } catch {
      // A link needs a privilege on some systems: the case then has no link, and says nothing about it.
    }
    const after = await skillsOf(host)
    assert.equal(JSON.stringify(after), baseline, 'the list did not change')
    const resources = JSON.stringify(ok(await host.client.request('resources/list', {})))
    for (const word of ['PENDING-TEXT', 'PROJECT-TEXT', 'LINKED-TEXT'])
      assert.ok(!resources.includes(word) && !JSON.stringify(after).includes(word), word)
  } finally {
    await host.close()
  }
})

test('a bundled copy with a wrong hash and a badly named hint file are never in an answer', async () => {
  // A package folder of its own: the host reads its bundled hints from `../../hints` beside the built file.
  const pkg = tempDir('package')
  fs.mkdirSync(path.join(pkg, 'dist', 'host'), { recursive: true })
  fs.mkdirSync(path.join(pkg, 'hints'))
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(pkg, 'package.json'))
  fs.copyFileSync(MAIN, path.join(pkg, 'dist', 'host', 'main.js'))
  for (const name of ['jira.md', 'datadog.md', 'sha256.json'])
    fs.copyFileSync(path.join(ROOT, 'hints', name), path.join(pkg, 'hints', name))
  fs.appendFileSync(path.join(pkg, 'hints', 'jira.md'), '- TAMPERED-TEXT\n')
  const host = start(CONFIGS.jira, {
    env: AUTO,
    main: path.join(pkg, 'dist', 'host', 'main.js'),
    setup: home => {
      // `___` leaves no letter or digit for a name: no skill. The good file keeps Skills on, since the bundled hint is refused.
      putHintAt(home, '___.md', '---\nservers: [fake]\n---\n- BADNAME-TEXT\n')
      putHintAt(home, 'extra-notes.md', '---\nservers: [fake]\n---\n- fake notes for the case\n')
    },
  })
  try {
    ok(await host.client.discover())
    const listed = await skillsOf(host)
    assert.deepEqual(
      listed.map(s => s.frontmatter.name),
      ['extra-notes-hints'],
      'no skill from the tampered copy or from the bad name',
    )
    const resources = ok(await host.client.request('resources/list', {})).resources
    assert.deepEqual(
      resources.map(r => r.name),
      ['extra-notes-hints'],
    )
    const read = JSON.stringify(ok(await host.client.request('resources/read', { uri: listed[0].uri })))
    for (const word of ['TAMPERED-TEXT', 'BADNAME-TEXT'])
      assert.ok(!read.includes(word) && !host.stderr().includes(word), word)
    const lines = host.stderr().split('\n')
    assert.equal(
      lines.filter(l => l.includes('skills: skipped "jira.md": its hash is not the one in the list')).length,
      1,
      host.stderr().slice(0, 400),
    )
  } finally {
    await host.close()
  }
})

test('a URI that is not in the list is not found: dots, an encoded dot, a file: URI, a very long one', async () => {
  const host = start(CONFIGS.jira, { env: AUTO })
  try {
    ok(await host.client.discover())
    const [skill] = await skillsOf(host)
    const bad = [
      'skill://toolscript/../x',
      'skill://toolscript/%2e%2e/x/SKILL.md',
      `${skill.uri}/../../etc/passwd`,
      'skill://toolscript/jira/SKILL.md/../../..',
      'file:///etc/passwd',
      `file:///${host.home.replace(/\\/g, '/')}/.toolscript-mcp/hints/x.md`,
      `skill://toolscript/${'a'.repeat(10_000)}/SKILL.md`,
      '',
      'not a uri',
    ]
    for (const uri of bad)
      for (const method of ['resources/read', 'skills/get']) {
        const reply = await host.client.request(method, { uri })
        assert.ok(reply.error !== undefined, `${method} ${uri.slice(0, 40)}`)
        const text = JSON.stringify(reply.error)
        assert.ok(text.length < 1500, `the answer is short (${text.length})`)
        // The error may echo the URI that the request sent, cut at 200 characters, but never a path the request did not hold.
        if (!uri.includes(host.home.replace(/\\/g, '/')))
          assert.ok(!text.includes(host.home), 'no home folder in the error')
      }
    const wrongType = await host.client.request('skills/get', { uri: 42 })
    assert.ok(wrongType.error !== undefined)
    // resources/directory/read is not served.
    const directory = await host.client.request('resources/directory/read', {
      uri: skill.uri.replace(/SKILL\.md$/, ''),
    })
    assert.equal(directory.error?.code, -32601)
    onlyJsonRpc(host)
  } finally {
    await host.close()
  }
})

const NO_SKILLS = (label, make, opening) =>
  test(label, async () => {
    const host = make()
    try {
      let capabilities
      if (opening === 'initialize') {
        const init = ok(await host.client.legacyOpen())
        capabilities = init.capabilities
      } else capabilities = ok(await host.client.discover()).capabilities
      assert.ok(!('resources' in capabilities), 'no resources')
      assert.ok(!('extensions' in capabilities), 'no extensions')
      for (const method of ['skills/list', 'skills/get', 'resources/list', 'resources/read']) {
        const reply =
          opening === 'initialize'
            ? await host.client.legacyRequest(
                method,
                method.startsWith('skills') ? { uri: 'skill://x/y/SKILL.md' } : {},
              )
            : await host.client.request(method, { uri: 'skill://x/y/SKILL.md' })
        assert.ok(reply.error !== undefined, `${method} has an error`)
        if (method === 'skills/list') assert.equal(reply.error.code, -32601, JSON.stringify(reply.error))
      }
      onlyJsonRpc(host)
    } finally {
      await host.close()
    }
  })

NO_SKILLS(
  'zero applying skills: no resources, no extension, -32601',
  () => start(CONFIGS.plain, { env: AUTO }),
  'discover',
)
NO_SKILLS(
  'TOOLSCRIPT_SKILLS=0 on a modern connection: no skills',
  () => start(CONFIGS.jira, { env: { ...AUTO, TOOLSCRIPT_SKILLS: '0' } }),
  'discover',
)
NO_SKILLS(
  'an initialize opening on auto: the bytes of 1.0.5, no skills',
  () => start(CONFIGS.jira, { env: AUTO }),
  'initialize',
)
NO_SKILLS(
  'TOOLSCRIPT_PROTOCOL=legacy: no skills',
  () => start(CONFIGS.jira, { env: { TOOLSCRIPT_PROTOCOL: 'legacy' } }),
  'initialize',
)

test('on legacy and with TOOLSCRIPT_SKILLS=0 no skill file is read', async () => {
  // A hint file that cannot be read as UTF-8 would make S1 log a line: none is logged, so none was opened.
  for (const env of [{ TOOLSCRIPT_PROTOCOL: 'legacy' }, { ...AUTO, TOOLSCRIPT_SKILLS: '0' }]) {
    const host = start(CONFIGS.jira, { env, setup: BAD })
    try {
      if (env.TOOLSCRIPT_PROTOCOL === 'auto') ok(await host.client.discover())
      else ok(await host.client.legacyOpen())
      await within(host.client.legacyRequest('tools/list'), 15_000, 'tools/list')
      assert.ok(!/skills:/.test(host.stderr()), `a skills line in the log: ${host.stderr().slice(0, 300)}`)
    } finally {
      await host.close()
    }
  }
})

test('the positive control: on auto with Skills on, the same unreadable file is read and skipped with a fixed line', async () => {
  const host = start(CONFIGS.jira, { env: AUTO, setup: BAD })
  try {
    ok(await host.client.discover())
    // The start read only the bundled hints (one applies); the person's files are read at a request.
    await skillsOf(host)
    const skipped = () =>
      host
        .stderr()
        .split('\n')
        .filter(l => /skills: skipped "bad\.md"/.test(l))
    const [line] = skipped()
    assert.ok(line, host.stderr().slice(0, 300))
    assert.ok(!line.includes('�'), 'no file content in the line')
    // Each request reads the folder again, and the same file with the same reason is named one time for the process.
    await skillsOf(host)
    ok(await host.client.request('resources/list', {}))
    await skillsOf(host)
    assert.equal(skipped().length, 1, host.stderr().slice(0, 600))
  } finally {
    await host.close()
  }
})

test('TOOLSCRIPT_SKILLS with another value is a config error that does not repeat the value', async () => {
  const host = start(CONFIGS.jira, { env: { ...AUTO, TOOLSCRIPT_SKILLS: 'SECRETVALUE' } })
  const code = await within(host.exited, 20_000, 'the exit')
  assert.equal(code, 1)
  assert.match(host.stderr(), /TOOLSCRIPT_SKILLS: must be 0 or 1/)
  assert.ok(!host.stderr().includes('SECRETVALUE'))
  await host.close()
})

test('invalid skill caps stop startup without logging their values', async () => {
  const host = start(CONFIGS.plain, {
    env: { TOOLSCRIPT_SKILLS_MAX: 'FAKE-PRIVATE-VALUE', TOOLSCRIPT_SKILLS_CHARS: '2.5' },
  })
  try {
    assert.equal(await within(host.exited, 20_000, 'the exit'), 1)
    assert.match(host.stderr(), /TOOLSCRIPT_SKILLS_MAX: must be an integer from 1 to 100/)
    assert.match(host.stderr(), /TOOLSCRIPT_SKILLS_CHARS: must be an integer from 200 to 8000/)
    assert.doesNotMatch(host.stderr(), /FAKE-PRIVATE-VALUE|2\.5/)
  } finally {
    await host.close()
  }
})

test('a skill grants nothing: an ask rule gives the same answer with and without a loaded skill, and the config is not written', async () => {
  const texts = []
  for (const env of [AUTO, { ...AUTO, TOOLSCRIPT_SKILLS: '0' }]) {
    const host = start(CONFIGS.asking, { env })
    try {
      const before = fs.readFileSync(host.file, 'utf8')
      ok(await host.client.discover())
      if (env.TOOLSCRIPT_SKILLS === undefined) {
        const [skill] = await skillsOf(host)
        ok(await host.client.request('resources/read', { uri: skill.uri }))
      }
      const run = ok(
        await host.client.request('tools/call', {
          name: 'run_code',
          arguments: { code: 'return await call("mcp__atlassian__get_deploys", { date: "2026-10-09" })' },
        }),
      )
      texts.push(
        run.content
          .map(b => b.text ?? '')
          .join('')
          .replace(/\d+\.\d+ s/g, '<s>'),
      )
      assert.equal(fs.readFileSync(host.file, 'utf8'), before, 'the config file is byte-equal after the session')
    } finally {
      await host.close()
    }
  }
  assert.equal(texts[0], texts[1])
})

// The folder is named by its parts, so no source text of this test names a guarded folder.
const functionsDirOf = home => path.join(home, '.toolscript-mcp', 'functions')
const putFunctionAt = (home, name, description, code, extra = '') => {
  fs.mkdirSync(functionsDirOf(home), { recursive: true })
  fs.writeFileSync(
    path.join(functionsDirOf(home), `${name}.md`),
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n\`\`\`js\n${code}\n\`\`\`\n`,
  )
}
const OFF = home =>
  putFunctionAt(
    home,
    'quiet',
    'Gives the number that a local skill of the person calls.',
    'async () => 9',
    'skill: off\n',
  )
const TWO = home => {
  putFunctionAt(
    home,
    'releaseTriage',
    'Triage the issues of one release, with the owners of the ones that block the cut.',
    'async ({ release }) => ({ release, open: 3 })',
  )
  putFunctionAt(home, 'answer', 'Gives the number that this test expects from its one call.', 'async () => 7')
}

test('each saved function is one skill with the description of the person, and a call block that runs on the same HOME', async () => {
  const host = start(CONFIGS.plain, { env: AUTO, setup: TWO })
  try {
    ok(await host.client.discover())
    const listed = await skillsOf(host)
    assert.deepEqual(
      listed.map(s => s.frontmatter.name),
      ['answer', 'release-triage'],
    )
    assert.equal(
      listed[1].frontmatter.description,
      'Triage the issues of one release, with the owners of the ones that block the cut.',
    )
    const resources = ok(await host.client.request('resources/list', {})).resources
    assert.deepEqual(
      resources.map(r => [r.uri, r.name, r.description]),
      listed.map(s => [s.uri, s.frontmatter.name, s.frontmatter.description]),
    )
    const chars = listed.reduce((n, s) => n + s.frontmatter.name.length + s.frontmatter.description.length, 0)
    assert.ok(chars <= 1000)
    const text = ok(await host.client.request('resources/read', { uri: listed[0].uri })).contents[0].text
    assert.ok(text.includes('Use it when: Gives the number that this test expects from its one call.'))
    const call = /```js\n(return await lib\.answer\(\)\n)```/.exec(text)?.[1]
    assert.ok(call, text)
    const reply = ok(await host.client.request('tools/call', { name: 'run_code', arguments: { code: call } }))
    assert.ok(!reply.isError, JSON.stringify(reply).slice(0, 300))
    assert.match(reply.content[0].text, /^7\n/)
    // A call block with a parameter: the same text with the value in place of the dots.
    const triage = ok(await host.client.request('resources/read', { uri: listed[1].uri })).contents[0].text
    const block = /```js\n(return await lib\.releaseTriage\([^\n]*\))\n```/.exec(triage)?.[1]
    assert.equal(block, 'return await lib.releaseTriage({ release: … })')
    const run = ok(
      await host.client.request('tools/call', { name: 'run_code', arguments: { code: block.replace('…', '"r1"') } }),
    )
    assert.match(run.content[0].text, /"open": ?3/)
    onlyJsonRpc(host)
  } finally {
    await host.close()
  }
})

test('a function with skill: off is in no skill list and still runs, beside two functions with a skill', async () => {
  const host = start(CONFIGS.plain, {
    env: AUTO,
    setup: home => {
      TWO(home)
      OFF(home)
    },
  })
  try {
    ok(await host.client.discover())
    const listed = await skillsOf(host)
    assert.deepEqual(
      listed.map(s => s.frontmatter.name),
      ['answer', 'release-triage'],
    )
    const resources = ok(await host.client.request('resources/list', {})).resources
    assert.deepEqual(
      resources.map(r => r.name),
      ['answer', 'release-triage'],
    )
    for (const s of listed) {
      const text = ok(await host.client.request('resources/read', { uri: s.uri })).contents[0].text
      assert.ok(!text.includes('quiet'), s.uri)
    }
    const reply = ok(
      await host.client.request('tools/call', { name: 'run_code', arguments: { code: 'return await lib.quiet()' } }),
    )
    assert.ok(!reply.isError, JSON.stringify(reply).slice(0, 300))
    assert.match(reply.content[0].text, /^9\n/)
  } finally {
    await host.close()
  }
})

test('a folder of only functions with skill: off turns Skills off: there is no skills/list', async () => {
  const host = start(CONFIGS.plain, { env: AUTO, setup: OFF })
  try {
    ok(await host.client.discover())
    const reply = await host.client.request('skills/list', {})
    assert.equal(reply.error?.code, -32601, JSON.stringify(reply).slice(0, 200))
    const run = ok(
      await host.client.request('tools/call', { name: 'run_code', arguments: { code: 'return await lib.quiet()' } }),
    )
    assert.match(run.content[0].text, /^9\n/)
  } finally {
    await host.close()
  }
})

test('a function file added shows at the next request, as a skill, and a hint-only list has no function skill', async () => {
  const host = start(CONFIGS.jira, { env: AUTO })
  try {
    ok(await host.client.discover())
    const before = (await skillsOf(host)).map(s => s.frontmatter.name)
    assert.ok(before.length > 0 && before.every(n => n.endsWith('-hints')), before.join(','))
    putFunctionAt(host.home, 'answer', 'Gives the number that this test expects from its one call.', 'async () => 7')
    const during = (await skillsOf(host)).map(s => s.frontmatter.name)
    assert.deepEqual(during, ['answer', ...before])
    fs.rmSync(path.join(functionsDirOf(host.home), 'answer.md'))
    assert.deepEqual(
      (await skillsOf(host)).map(s => s.frontmatter.name),
      before,
    )
  } finally {
    await host.close()
  }
})

for (const [label, env, opening] of [
  ['TOOLSCRIPT_SKILLS=0', { ...AUTO, TOOLSCRIPT_SKILLS: '0' }, 'discover'],
  ['an initialize opening on auto', AUTO, 'initialize'],
  ['TOOLSCRIPT_PROTOCOL=legacy', { TOOLSCRIPT_PROTOCOL: 'legacy' }, 'initialize'],
])
  test(`function skills are not served with ${label}`, async () => {
    const host = start(CONFIGS.plain, { env, setup: TWO })
    try {
      if (opening === 'discover') ok(await host.client.discover())
      else ok(await host.client.legacyOpen())
      const reply =
        opening === 'discover'
          ? await host.client.request('skills/list', {})
          : await host.client.legacyRequest('skills/list', {})
      assert.equal(reply.error?.code, -32601, JSON.stringify(reply).slice(0, 200))
    } finally {
      await host.close()
    }
  })

let failed = 0
for (const [name, fn] of cases) {
  const t = Date.now()
  try {
    await fn()
    console.log(`pass  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed++
    console.log(
      `FAIL  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s): ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    for (const child of children) if (child.pid !== undefined && child.exitCode === null) killTree(child.pid)
    children.clear()
    for (const dir of folders.splice(0))
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
process.exit(failed === 0 ? 0 : 1)
