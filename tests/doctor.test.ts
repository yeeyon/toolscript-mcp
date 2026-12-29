// `toolscript-mcp doctor`: the pure parts of its checks, then whole runs against the demo server, failing servers, a
// policy with problems, the run log, a stale OAuth store and a missing config. The sandbox check runs the real runner.
// Every HOME and config is in a temp dir.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NPX_LAUNCH, type ServerKey } from '../src/core/config.ts'
import {
  aclFinding,
  brokerFail,
  checkLine,
  functionsFindings,
  hiddenBy,
  nodeFinding,
  policyFindings,
  referenceFindings,
  shareFindings,
  skillsFindings,
  skillsMayServe,
  staleStoreKeys,
  workspaceAclFinding,
} from '../src/core/doctor.ts'
import { parseConfig } from '../src/core/config.ts'
import { appPath, oauthFolder, runLogFile } from '../src/core/paths.ts'
import { NO_GUARDS, type Guards, type Rule } from '../src/core/policy.ts'
import { runLine, type RunRecord } from '../src/core/runlog.ts'
import type { CheckIo } from '../src/host/diagnose.ts'
import { runDoctor } from '../src/host/doctor.ts'
import { storeFile } from '../src/host/oauth.ts'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-doctor-test-'))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))

const DEMO = path.join(import.meta.dirname, '..', 'demo', 'server.mjs')
const SECRET = 'fake-secret-value-0123456789'

const rules = (...pairs: [string, Rule['action']][]): Rule[] =>
  pairs.map(([match, action], index) => ({ match, action, index }))
const key = (k: string) => k as ServerKey
const connected = (server: string, ...tools: { name: string; _meta?: unknown }[]) => ({
  key: key(server),
  status: 'connected' as const,
  tools,
})
const failed = (server: string) => ({ key: key(server), status: 'failed' as const, reason: 'down' })
const texts = (findings: readonly { status: string; detail: string }[]) => findings.map(f => `${f.status} ${f.detail}`)

describe('reference server checks', () => {
  const check = (command: string, ...args: string[]) =>
    texts(referenceFindings(key('example'), { kind: 'stdio', command, args, env: { TOKEN: SECRET } })).join('\n')

  test('checks only the npx package and warns about calendar versions, old pins and floating tags', () => {
    const pkg = '@modelcontextprotocol/server-filesystem'
    for (const suffix of [
      '',
      '@2.3.10',
      '@2.4.2',
      '@2.4.3',
      '@2.4.10',
      '@2.5.0',
      '@2.6.0-rc.1',
      '@2026.8.31',
      '@latest',
      '@' + SECRET,
    ]) {
      const line = check('C:\\tools\\npx.cmd', '-y', pkg + suffix, SECRET)
      assert.match(line, /^warn example: pin Filesystem to 2\.6\.0/)
      assert.match(line, /4 MiB/)
      assert.ok(!line.includes(SECRET))
    }
    for (const suffix of ['@2.6.0', '@2.10.0', '@3.0.0', '-other'])
      assert.equal(check('/bin/npx', '--yes', pkg + suffix), '')
    assert.equal(check('npx', 'another-package', pkg), '')
    assert.equal(check('node', pkg), '')
  })

  test('reads a launch through cmd /c, and uvx with --python or --from', () => {
    const pkg = '@modelcontextprotocol/server-filesystem@2.4.3'
    for (const args of [
      ['/c', 'npx', '-y', pkg],
      ['/d', '/s', '/C', 'npx.cmd', '-y', pkg],
      ['/c', `npx -y ${pkg}`],
    ])
      assert.match(check('cmd', ...args, SECRET), /^warn example: pin Filesystem to 2\.6\.0/)
    const git = 'mcp-server-git==2026.7.10'
    for (const args of [
      ['--python', '3.12', git],
      ['-p', '3.12', git],
      ['--python=3.12', git],
      ['--from', git, 'mcp-server-git'],
      [`--from=${git}`, 'mcp-server-git'],
      ['--python', '3.12', '--from', git, 'mcp-server-git'],
    ]) {
      const line = check('uvx', ...args, '--repository', SECRET)
      assert.match(line, /^warn example: use Git only with trusted repositories/, args.join(' '))
      assert.match(line, /pin Git to 2026\.12\.25/)
      assert.ok(!line.includes(SECRET))
    }
    assert.match(check('cmd.exe', '/c', 'uvx', 'mcp-server-fetch'), /^warn example: pin Fetch/)
    assert.equal(check('cmd', '/c', 'node', 'server.js'), '')
    assert.equal(check('cmd', 'npx', '-y', pkg), '')
    // An option that this check does not know can take the next word, so the launch is left alone.
    assert.equal(check('uvx', '--with', 'mcp-server-git', 'other'), '')
    assert.equal(check('uvx', '--from', 'other', 'mcp-server-git'), '')
  })

  test('checks uvx Fetch pins against the Fetch release date', () => {
    for (const suffix of ['', '@2026.12.5', '==2026.12.10', '@latest'])
      assert.match(check('uvx.exe', 'mcp-server-fetch' + suffix), /^warn example: pin Fetch to 2026\.12\.11/)
    for (const suffix of ['@2026.12.11', '==2027.1.2', '-other'])
      assert.equal(check('uvx', 'mcp-server-fetch' + suffix), '')
  })

  test('Git needs a trusted repository even with the fix for credentials in remote URLs', () => {
    const trust = check('/bin/uvx', 'mcp-server-git@2026.12.25', '--repository', SECRET)
    assert.match(trust, /^warn example: use Git only with trusted repositories[^\n]*$/)
    assert.ok(!trust.includes(SECRET))
    for (const suffix of ['==2026.12.25', '@2027.1.2']) assert.equal(check('uvx', 'mcp-server-git' + suffix), trust)
    for (const suffix of [
      '',
      '@2026.12.11',
      '==2026.12.18',
      '@2026.12.24',
      '>=2026.12.25',
      '@2026.13.1',
      '@latest',
      '@' + SECRET,
    ]) {
      const line = check('uvx.exe', 'mcp-server-git' + suffix, '--repository', SECRET)
      assert.ok(line.startsWith(trust + '\n'))
      assert.match(line, /warn example: pin Git to 2026\.12\.25 .*credentials/)
      assert.ok(!line.includes(SECRET))
    }
    assert.equal(check('uvx', 'mcp-server-github'), '')
    assert.equal(check('uvx', 'other', 'mcp-server-git'), '')
  })
})

describe('hiddenBy', () => {
  test('`*` covers every glob, and no narrower glob covers `*`', () => {
    for (const later of ['*', 'mcp__x__read', 'mcp__x__*', '*delete*', ''])
      assert.equal(hiddenBy('*', later), true, later)
    for (const earlier of ['mcp__*', 'mcp__x__*', '*a*', 'a*', '*a'])
      assert.equal(hiddenBy(earlier, '*'), false, earlier)
  })

  test('`mcp__x__*` covers the names and globs of server x only', () => {
    for (const later of ['mcp__x__read', 'mcp__x__*', 'mcp__x__a*b', 'mcp__x__*__*'])
      assert.equal(hiddenBy('mcp__x__*', later), true, later)
    for (const later of ['mcp__y__read', 'mcp__x*', 'mcp__*__read', 'mcp__x_*', 'mcp__xy__read'])
      assert.equal(hiddenBy('mcp__x__*', later), false, later)
  })

  test('an exact name covers only the same name', () => {
    assert.equal(hiddenBy('mcp__x__read', 'mcp__x__read'), true)
    assert.equal(hiddenBy('mcp__x__read', 'mcp__x__reads'), false)
    assert.equal(hiddenBy('mcp__x__read', 'mcp__x__read*'), false)
    assert.equal(hiddenBy('mcp__x__read', 'mcp__x__*'), false)
  })

  test('globs with several `*` keep the order of their parts', () => {
    assert.equal(hiddenBy('mcp__*__*delete*', 'mcp__x__bulk_delete_all'), true)
    assert.equal(hiddenBy('mcp__*__*delete*', 'mcp__x__*delete*'), true)
    assert.equal(hiddenBy('mcp__*__*delete*', 'mcp__*__delete'), true)
    assert.equal(hiddenBy('*a*b*', 'xa*yb'), true)
    assert.equal(hiddenBy('*a*b*', '*a*b*'), true)
    assert.equal(hiddenBy('*a*b*', '*b*a*'), false, '"ba" has no a before a b')
    assert.equal(hiddenBy('*ab*', '*a*b*'), false, '"axb" has no "ab"')
    assert.equal(hiddenBy('a*', 'ab*'), true)
    assert.equal(hiddenBy('ab*', 'a*'), false)
    assert.equal(hiddenBy('*_read', 'mcp__*__get_read'), true)
    assert.equal(hiddenBy('*_read', 'mcp__*__read'), true, 'each such name ends in "__read"')
    assert.equal(hiddenBy('*_read', 'mcp__*__read*'), false, '"mcp__x__reads" does not end in "_read"')
  })

  test('a `*` of the later glob never matches a literal of the earlier one', () => {
    assert.equal(hiddenBy('a', 'a*'), false)
    assert.equal(hiddenBy('*', 'x'), true)
  })
})

describe('policyFindings', () => {
  const none = NO_GUARDS
  const bridge: Guards = { bridges: new Set([key('claude-code')]), workspace: false }

  test('names a rule that an earlier rule always hides, with both rules', () => {
    const found = policyFindings(
      rules(['mcp__x__*', 'allow'], ['mcp__x__wipe', 'deny'], ['mcp__y__wipe', 'deny']),
      none,
      [connected('x', { name: 'wipe' }), connected('y', { name: 'wipe' })],
    )
    assert.deepEqual(texts(found), [
      'warn policy[1] {"match": "mcp__x__wipe", "action": "deny"} never decides a tool: the earlier policy[0] {"match": "mcp__x__*", "action": "allow"} matches each tool that it matches',
    ])
  })

  test('an allow rule that a tool of a bridge skips hides only the rules that name another server', () => {
    const found = policyFindings(
      rules(['*', 'allow'], ['mcp__claude-code__Bash', 'deny'], ['mcp__*__Bash', 'deny'], ['mcp__x__Bash', 'deny']),
      bridge,
      [connected('claude-code', { name: 'Bash' }), connected('x', { name: 'Bash' })],
    )
    const hidden = texts(found).filter(t => t.includes('never decides'))
    assert.deepEqual(
      hidden.map(t => t.slice(0, t.indexOf(' never'))),
      ['warn policy[3] {"match": "mcp__x__Bash", "action": "deny"}'],
    )
  })

  test('a deny or ask rule hides a later rule also for a bridge', () => {
    const found = policyFindings(rules(['*', 'deny'], ['mcp__claude-code__Read', 'allow']), bridge, [])
    assert.ok(texts(found).some(t => t.startsWith('warn policy[1] ') && t.includes('never decides')))
  })

  test('names an allow rule that matches no listed tool, only when every server connected', () => {
    const policy = rules(['mcp__x__gone', 'allow'], ['mcp__x__read', 'allow'], ['mcp__x__nope', 'deny'])
    assert.deepEqual(texts(policyFindings(policy, none, [connected('x', { name: 'read' })])), [
      'warn policy[0] {"match": "mcp__x__gone", "action": "allow"} matches no tool of the servers: check the name, or remove the rule if the tool is gone',
    ])
    assert.deepEqual(texts(policyFindings(policy, none, [connected('x', { name: 'read' }), failed('y')])), [
      'ok 3 rules',
      'info skipped the check for allow rules that match no tool, because a server did not connect',
    ])
  })

  test('names an allow rule such as `*` that does not allow the tools of a bridge', () => {
    const found = policyFindings(
      rules(['*', 'allow'], ['mcp__*__Read', 'allow'], ['mcp__claude-code__*', 'allow'], ['mcp__x__*', 'allow']),
      bridge,
      [connected('claude-code', { name: 'Read' }), connected('x', { name: 'Read' })],
    )
    assert.deepEqual(
      texts(found).filter(t => t.includes('bridge')),
      [
        'warn policy[0] {"match": "*", "action": "allow"} does not allow the tools of the Claude Code bridge claude-code: only an allow rule that starts with mcp__claude-code__ does',
        'warn policy[1] {"match": "mcp__*__Read", "action": "allow"} does not allow the tools of the Claude Code bridge claude-code: only an allow rule that starts with mcp__claude-code__ does',
      ],
    )
  })

  test('lists each tool that needs a person at each run, unless a deny rule matches it', () => {
    const person = { 'anthropic/requiresUserInteraction': true }
    const found = policyFindings(rules(['mcp__x__wipe', 'deny']), none, [
      connected('x', { name: 'send', _meta: person }, { name: 'wipe', _meta: person }, { name: 'read' }),
    ])
    assert.deepEqual(texts(found), [
      'ok 1 rules',
      'info mcp__x__send needs a person at each run: its server marks it, and an allow rule does not replace that',
    ])
  })

  test('says that an empty policy asks for each tool', () => {
    assert.deepEqual(texts(policyFindings([], none, [connected('x', { name: 'read' })])), [
      'ok no rules: a program asks the person before it calls a tool',
    ])
  })
})

test('nodeFinding passes 22.13 and later, and fails an older or unknown version', () => {
  assert.equal(nodeFinding('node', 'v22.13.0\n').status, 'ok')
  assert.equal(nodeFinding('node', 'v23.0.0').status, 'ok')
  assert.equal(nodeFinding('node', 'v24.11.1').status, 'ok')
  assert.equal(nodeFinding('node', 'v22.12.9').status, 'fail')
  assert.equal(nodeFinding('node', 'v20.19.0').status, 'fail')
  assert.deepEqual(nodeFinding('node', 'hello\u001b[31m'), {
    status: 'fail',
    detail: 'node printed "hello\\u001b[31m", which is not a Node version',
  })
})

test('staleStoreKeys never names a lock file or a claim file of a refresh as a store', () => {
  const lock = 'gone-0123456789abcdef.json.lock'
  const claim = `${lock}.0f0f0f0f-0f0f-0f0f-0f0f-0f0f0f0f0f0f.claim`
  assert.deepEqual(staleStoreKeys([lock, claim, `${lock}.x1700.claim`], new Set()), [])
  assert.deepEqual(staleStoreKeys(['gone-0123456789abcdef.json', lock, claim], new Set()), ['gone'])
})

test('staleStoreKeys never names a handover file of a refresh as a store', () => {
  const store = 'gone-0123456789abcdef.json'
  assert.deepEqual(staleStoreKeys([`${store}.${'0f'.repeat(8)}.next`], new Set()), [])
  assert.deepEqual(staleStoreKeys([store, `${store}.${'0f'.repeat(8)}.next`], new Set()), ['gone'])
})

test('staleStoreKeys names each store file that no server uses, once, by its key', () => {
  const files = ['gone-0123456789abcdef.json', 'gone-fedcba9876543210.json', 'used-0123456789abcdef.json', 'x.tmp']
  assert.deepEqual(staleStoreKeys(files, new Set(['used-0123456789abcdef.json'])), ['gone'])
  assert.deepEqual(staleStoreKeys(['my-server-0123456789abcdef.json'], new Set()), ['my-server'])
})

test('checkLine aligns the columns and escapes what a file or server wrote', () => {
  assert.equal(checkLine({ status: 'ok', name: 'node', detail: 'v22' }), 'ok    node     v22')
  assert.equal(checkLine({ status: 'warn', name: 'run-log', detail: 'a‮b\nc' }), 'warn  run-log  a\\u202eb\\u000ac')
})

/** A temp HOME and a config file of `json` (none when undefined), and an io that keeps what doctor prints. */
const setup = (json: unknown) => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'case-'))
  const home = path.join(dir, 'home')
  fs.mkdirSync(home)
  const config = path.join(dir, 'config.json')
  if (json !== undefined) fs.writeFileSync(config, typeof json === 'string' ? json : JSON.stringify(json))
  const printed: string[] = []
  const io: CheckIo = {
    env: {
      TOOLSCRIPT_CONFIG: undefined,
      TOOLSCRIPT_PROTOCOL: 'legacy',
      APPDATA: path.join(home, 'AppData'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
    },
    platform: process.platform,
    home,
    version: '0.0.0',
    launch: NPX_LAUNCH,
    print: text => void printed.push(...text.split('\n')),
  }
  const doctor = () => runDoctor(['--config', config], io)
  /** The lines of one check, without the status and name columns when `bare`. */
  const of = (name: string) => printed.filter(l => l.slice(6, 6 + name.length + 1) === `${name} `)
  return { dir, home, config, io, printed, doctor, of }
}

const demoEntry = { command: process.execPath, args: [DEMO] }
const exiting = (script: string, extra: object = {}) => ({ command: process.execPath, args: ['-e', script], ...extra })

describe('doctor', () => {
  test('a setup with warnings only: a hidden rule, a dead allow rule, a bridge `*`, the log off, tokens of no server', async () => {
    const s = setup({
      mcpServers: { demo: demoEntry, 'claude-code': demoEntry },
      policy: [
        { match: 'mcp__demo__gone', action: 'allow' },
        { match: 'mcp__demo__*', action: 'allow' },
        { match: 'mcp__demo__get_pull_request', action: 'deny' },
        { match: '*', action: 'allow' },
      ],
      log: false,
    })
    fs.mkdirSync(oauthFolder(s.home), { recursive: true })
    fs.writeFileSync(path.join(oauthFolder(s.home), 'old-server-0123456789abcdef.json'), '{}')
    assert.equal(await s.doctor(), 0, s.printed.join('\n'))
    assert.deepEqual(s.of('servers'), [
      'ok    servers  demo: connected, 2 tools',
      'ok    servers  claude-code: connected, 2 tools',
    ])
    assert.deepEqual(s.of('policy'), [
      'warn  policy   policy[2] {"match": "mcp__demo__get_pull_request", "action": "deny"} never decides a tool: the earlier policy[1] {"match": "mcp__demo__*", "action": "allow"} matches each tool that it matches',
      'warn  policy   policy[0] {"match": "mcp__demo__gone", "action": "allow"} matches no tool of the servers: check the name, or remove the rule if the tool is gone',
      'warn  policy   policy[3] {"match": "*", "action": "allow"} does not allow the tools of the Claude Code bridge claude-code: only an allow rule that starts with mcp__claude-code__ does',
    ])
    assert.deepEqual(s.of('run-log'), [
      'warn  run-log  off: the config sets "log": false, so toolscript-mcp writes no run log, and runs cannot check a run',
    ])
    assert.deepEqual(s.of('files'), [
      `ok    files    ${appPath(s.home)} is writable`,
      `info  files    OAuth tokens that no server of this config uses: old-server. They can belong to another config, or the server is gone or its URL changed. If no other config uses the server, you can delete its file in ${oauthFolder(s.home)}`,
    ])
    assert.equal(s.of('config')[0], `ok    config   ${s.config}`)
    // The checks print in this order.
    const names = [...new Set(s.printed.map(l => l.split(/ +/)[1]))]
    assert.deepEqual(names, [
      'node',
      'config',
      'servers',
      'workspace',
      'protocol',
      'inline',
      'skills',
      'share',
      'lazy',
      'child-guard',
      'policy',
      'sandbox',
      'run-log',
      'files',
    ])
    assert.deepEqual(s.of('workspace'), ['info  workspace  off: the config has no "workspace" section'])
    assert.deepEqual(s.of('skills'), [
      'info  skills   off: TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol',
    ])
    assert.deepEqual(s.of('lazy'), [
      'info  lazy     claude-code: starts on first use and stops after 10 min idle, tool list not cached yet (starts once at the next session)',
    ])
    assert.ok(
      s.printed.every(l => /^(ok|info|warn|fail) +\S+ +\S/.test(l) && /^[\x20-\x7e]*$/.test(l)),
      s.printed.join('\n'),
    )
  })

  test('the sandbox check runs `return 1` in the real sandbox, and names the layers of this system', async () => {
    const s = setup({ mcpServers: {} })
    await s.doctor()
    const sandbox = s.of('sandbox')
    assert.match(sandbox.at(-1)!, /^ok {4}sandbox {2}a run of "return 1" returned 1 in \d+ ms$/)
    const network = sandbox.find(l => l.includes('network'))!
    assert.equal(network.startsWith('warn'), process.platform === 'win32', network)
    assert.match(s.of('node')[0]!, new RegExp(`^ok {4}node {5}this Node ${process.version}$`))
    assert.match(s.of('node')[1]!, /^ok {4}node {5}sandbox\.node .*: v\d+\.\d+\.\d+$/)
  })

  test('fails the node and sandbox checks when sandbox.node does not start', async () => {
    const s = setup({ mcpServers: {}, sandbox: { node: path.join(ROOT, 'no-such-node.exe') } })
    assert.equal(await s.doctor(), 1)
    assert.match(s.of('node')[1]!, /^fail {2}node {5}cannot run sandbox\.node /)
    assert.match(s.of('sandbox').at(-1)!, /^fail {2}sandbox {2}/)
  })

  test('servers that fail: the reason without secrets, no text of an untrusted server, and no unused-rule check', async () => {
    const s = setup({
      mcpServers: {
        demo: demoEntry,
        broken: exiting('console.error("bad token " + process.env.API_TOKEN); process.exit(3)', {
          env: { API_TOKEN: SECRET },
        }),
        sealed: exiting(`console.error(${JSON.stringify(SECRET)}); process.exit(3)`, { untrusted: true }),
      },
      policy: [{ match: 'mcp__demo__gone', action: 'allow' }],
    })
    assert.equal(await s.doctor(), 1)
    const servers = s.of('servers')
    assert.equal(servers[0], 'ok    servers  demo: connected, 2 tools')
    assert.match(servers[1]!, /^fail {2}servers {2}broken: cannot connect: .*Its stderr is not shown here/)
    assert.ok(!servers[1]!.includes('bad token'), servers[1])
    assert.equal(
      servers[2],
      'fail  servers  sealed (untrusted): cannot connect: the connect failed. doctor does not show its error text, because the text of this server is untrusted. When the client starts toolscript-mcp, its log holds the text',
    )
    assert.ok(!s.printed.join('\n').includes(SECRET))
    assert.deepEqual(s.of('policy'), [
      'ok    policy   1 rules',
      'info  policy   skipped the check for allow rules that match no tool, because a server did not connect',
    ])
  })

  test('a missing config fails with the init command, and the checks that need it skip', async () => {
    const s = setup(undefined)
    assert.equal(await s.doctor(), 1)
    assert.deepEqual(s.of('config'), [
      `fail  config   no config at ${s.config}. Run \`npx -y toolscript-mcp init --config ${s.config.replaceAll('\\', '/')}\` to write one from the MCP servers of your clients, or name the config with --config`,
    ])
    assert.deepEqual(s.of('servers'), ['info  servers  skipped, because the config did not load'])
    assert.deepEqual(s.of('policy'), ['info  policy   skipped, because the config did not load'])
    assert.match(s.of('sandbox').at(-1)!, /^ok {4}sandbox {2}a run of "return 1" returned 1/)
  })

  test('a config with errors fails with each error, as loadConfig reports them', async () => {
    const s = setup({ mcpServers: {}, sandbox: { nope: 1 } })
    assert.equal(await s.doctor(), 1)
    assert.deepEqual(s.of('config'), [
      `fail  config   the config ${s.config} has errors:`,
      'fail  config   sandbox.nope: unknown key (known: node, timeoutSeconds, callTimeoutSeconds)',
    ])
  })

  test('the newest run of the log: done is ok, done without a call is info, an error names the runs command', async () => {
    const run = (ending: RunRecord['ending'], ok: boolean, called = true): string =>
      runLine({
        time: '2026-01-02T03:04:05.000Z',
        id: 'r',
        ms: 12,
        ending,
        chars: 1,
        calls: called ? [{ tool: 'mcp__demo__list_pull_requests', decision: 'allow', ms: 3, ok }] : [],
      })
    const s = setup({ mcpServers: {} })
    await s.doctor()
    assert.deepEqual(s.of('run-log'), [`ok    run-log  on: ${runLogFile(s.home)}`, 'info  run-log  no run yet'])

    fs.mkdirSync(appPath(s.home), { recursive: true })
    fs.writeFileSync(runLogFile(s.home), run('done', true))
    s.printed.length = 0
    assert.equal(await s.doctor(), 0, s.printed.join('\n'))
    assert.equal(s.of('run-log')[1], 'ok    run-log  newest run: 2026-01-02T03:04:05.000Z done 12 ms')

    fs.appendFileSync(runLogFile(s.home), run('done', true, false))
    s.printed.length = 0
    await s.doctor()
    assert.equal(
      s.of('run-log')[1],
      'info  run-log  newest run: 2026-01-02T03:04:05.000Z done 12 ms. It called no tool',
    )

    fs.appendFileSync(runLogFile(s.home), 'not a run\n')
    s.printed.length = 0
    await s.doctor()
    assert.equal(
      s.of('run-log')[1],
      'info  run-log  newest run: 2026-01-02T03:04:05.000Z done 12 ms. It called no tool',
    )

    fs.appendFileSync(runLogFile(s.home), run('error', false))
    s.printed.length = 0
    assert.equal(await s.doctor(), 0, 'a failed run is a warning')
    assert.equal(
      s.of('run-log')[1],
      `warn  run-log  newest run: 2026-01-02T03:04:05.000Z error 12 ms. Run \`npx -y toolscript-mcp runs --config ${s.config.replaceAll('\\', '/')}\` to see its calls and the next step`,
    )
  })

  test('the newest run is the one that runs shows: a run dated more than 5 minutes ahead is skipped and counted', async () => {
    const run = (time: string, ending: RunRecord['ending']): string =>
      runLine({ time, id: 'r', ms: 12, ending, chars: 1, calls: [] })
    const s = setup({ mcpServers: {} })
    fs.mkdirSync(appPath(s.home), { recursive: true })
    const soon = new Date(Date.now() + 60_000).toISOString()
    fs.writeFileSync(
      runLogFile(s.home),
      run('2026-01-02T03:04:05.000Z', 'done') + run('2999-01-01T00:00:00.000Z', 'error'),
    )
    await s.doctor()
    assert.deepEqual(s.of('run-log').slice(1), [
      'info  run-log  newest run: 2026-01-02T03:04:05.000Z done 12 ms. It called no tool',
      'info  run-log  skipped runs dated more than 5 minutes after now: 1',
    ])

    // A clock a little ahead is no reason to skip a run.
    fs.appendFileSync(runLogFile(s.home), run(soon, 'done'))
    s.printed.length = 0
    await s.doctor()
    assert.equal(s.of('run-log')[1], `info  run-log  newest run: ${soon} done 12 ms. It called no tool`)

    fs.writeFileSync(runLogFile(s.home), run('2999-01-01T00:00:00.000Z', 'error'))
    s.printed.length = 0
    await s.doctor()
    assert.deepEqual(s.of('run-log').slice(1), [
      'info  run-log  no run yet',
      'info  run-log  skipped runs dated more than 5 minutes after now: 1',
    ])
  })

  test('a file where the folder of toolscript-mcp or HOME goes fails as not a folder', async () => {
    const s = setup({ mcpServers: {} })
    fs.writeFileSync(appPath(s.home), '')
    assert.equal(await s.doctor(), 1)
    assert.deepEqual(s.of('files'), [
      `fail  files    ${appPath(s.home)} is not a folder. Move the file, so toolscript-mcp can make the folder`,
    ])
    // POSIX reads a path under the file with ENOTDIR, Windows with ENOENT: both mean no OAuth store and no run log.
    assert.doesNotMatch(s.printed.join('\n'), /cannot read|ENOTDIR/)

    const home = path.join(s.dir, 'home-file')
    fs.writeFileSync(home, '')
    s.printed.length = 0
    await runDoctor(['--config', s.config], { ...s.io, home })
    assert.deepEqual(s.of('files'), [
      `fail  files    ${home} is not a folder, so toolscript-mcp cannot make ${appPath(home)}. Move the file`,
    ])
  })

  test('a HOME without the folder of toolscript-mcp passes, and doctor leaves no folder or file behind', async () => {
    const s = setup({ mcpServers: {} })
    const home = path.join(s.dir, 'new-home')
    const io = { ...s.io, home }
    s.printed.length = 0
    await runDoctor(['--config', s.config], io)
    assert.deepEqual(s.of('files'), [
      `ok    files    ${appPath(home)} does not exist yet, and toolscript-mcp can make it`,
    ])
    assert.equal(fs.existsSync(home), false)
  })

  test('doctor removes no folder that it did not make, also in a chain of empty folders', async () => {
    const s = setup({ mcpServers: {} })
    const chain = ['a', 'b', 'c', 'home'].map((_, i, names) => path.join(s.dir, 'empty', ...names.slice(0, i + 1)))
    const home = chain.at(-1)!
    fs.mkdirSync(home, { recursive: true })
    s.printed.length = 0
    await runDoctor(['--config', s.config], { ...s.io, home })
    assert.deepEqual(s.of('files'), [
      `ok    files    ${appPath(home)} does not exist yet, and toolscript-mcp can make it`,
    ])
    for (const dir of [path.join(s.dir, 'empty'), ...chain]) assert.ok(fs.existsSync(dir), `${dir} still exists`)
    assert.deepEqual(fs.readdirSync(home), [])
  })

  test('a store file of a server in the config is not stale', async () => {
    const s = setup({ mcpServers: { remote: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } })
    const used = storeFile(s.home, key('remote'), 'http://127.0.0.1:9/mcp')
    fs.mkdirSync(path.dirname(used), { recursive: true })
    fs.writeFileSync(used, '{}')
    await s.doctor()
    assert.deepEqual(s.of('files'), [`ok    files    ${appPath(s.home)} is writable`])
  })

  test('exits 2 on a usage error, and 0 with the usage for --help', async () => {
    const s = setup({ mcpServers: {} })
    assert.equal(await runDoctor(['--nope'], s.io), 2)
    assert.equal(await runDoctor(['extra'], s.io), 2)
    s.printed.length = 0
    assert.equal(await runDoctor(['--help'], s.io), 0)
    assert.deepEqual(s.printed, ['usage: toolscript-mcp doctor [--config <path>] [--help]'])
  })
})

describe('the skills check', () => {
  const configOf = (env: Record<string, string>) => {
    const parsed = parseConfig(
      JSON.stringify({ mcpServers: { a: { command: 'node', args: ['a.js'] } } }),
      env,
      '/usr/bin/node',
      'linux',
    )
    assert.ok(parsed.ok, JSON.stringify(parsed))
    return parsed.config
  }

  test('the pure line: off with each reason, off with no skill, on with the number and the names', () => {
    const legacy = 'info off: TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol'
    assert.deepEqual(texts(skillsFindings(configOf({ TOOLSCRIPT_PROTOCOL: 'legacy' }), ['jira-hints'])), [legacy])
    assert.deepEqual(texts(skillsFindings(configOf({ TOOLSCRIPT_PROTOCOL: 'legacy' }), [])), [legacy])
    assert.deepEqual(texts(skillsFindings(configOf({ TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SKILLS: '0' }), ['x'])), [
      'info off: TOOLSCRIPT_SKILLS=0',
    ])
    assert.deepEqual(texts(skillsFindings(configOf({ TOOLSCRIPT_PROTOCOL: 'legacy', TOOLSCRIPT_SKILLS: '0' }), [])), [
      `info off: TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol; TOOLSCRIPT_SKILLS=0`,
    ])
    const auto = configOf({ TOOLSCRIPT_PROTOCOL: 'auto' })
    assert.deepEqual(texts(skillsFindings(auto, [])), [
      'info off: no hint file and no saved function applies to a server of this config',
    ])
    assert.deepEqual(texts(skillsFindings(auto, ['jira-hints'])), [
      'info on: 1 skill on a 2026-07-28 connection: jira-hints',
    ])
    assert.deepEqual(texts(skillsFindings(auto, ['jira-hints', 'saved-functions'])), [
      'info on: 2 skills on a 2026-07-28 connection: jira-hints, saved-functions',
    ])
    assert.deepEqual(
      texts(
        skillsFindings(
          auto,
          ['good', 'more-hints'],
          [
            { name: 'good', skill: 'good' },
            { name: 'shorty', reason: 'its description is shorter than 20 characters' },
          ],
        ),
      ),
      [
        'info on: 2 skills on a 2026-07-28 connection: good, more-hints',
        'info functions: 1 of 2 have a skill of their own; in more-hints: shorty (its description is shorter than 20 characters)',
      ],
    )
    assert.deepEqual(
      texts(skillsFindings(auto, ['more-hints'], [{ name: 'lost', reason: 'more-hints is full', cut: true }])),
      [
        'info on: 1 skill on a 2026-07-28 connection: more-hints',
        'info functions: 0 of 1 have a skill of their own; left out of every skill, more-hints is full: lost',
      ],
    )
    assert.equal(skillsMayServe(auto), true)
    assert.equal(skillsMayServe(configOf({ TOOLSCRIPT_PROTOCOL: 'legacy' })), false)
    assert.equal(skillsMayServe(configOf({ TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SKILLS: '0' })), false)
  })

  test('a whole run with a temp HOME that holds one hint file: the names of the bundled hint and of the file, no path', async () => {
    const s = setup({ mcpServers: { atlassian: demoEntry } })
    s.io.env.TOOLSCRIPT_PROTOCOL = 'auto'
    fs.mkdirSync(path.join(s.home, '.toolscript-mcp', 'hints'), { recursive: true })
    fs.writeFileSync(
      path.join(s.home, '.toolscript-mcp', 'hints', 'extra-notes.md'),
      '---\nservers: [atlassian]\n---\n- SECRET-HINT-TEXT\n',
    )
    assert.equal(await s.doctor(), 0, s.printed.join('\n'))
    assert.deepEqual(s.of('skills'), [
      'info  skills   on: 2 skills on a 2026-07-28 connection: extra-notes-hints, jira-hints',
    ])
    const all = s.printed.join('\n')
    assert.ok(!all.includes('SECRET-HINT-TEXT') && !all.includes('extra-notes.md'), 'no file text and no file name')
    // Off by the switch: the same HOME, no name, and the reason.
    const off = setup({ mcpServers: { atlassian: demoEntry } })
    off.io.env.TOOLSCRIPT_PROTOCOL = 'auto'
    off.io.env.TOOLSCRIPT_SKILLS = '0'
    await off.doctor()
    assert.deepEqual(off.of('skills'), ['info  skills   off: TOOLSCRIPT_SKILLS=0'])
  })

  test('a whole run shows effective caps and names the hints that are merged', async () => {
    const s = setup({ mcpServers: { atlassian: demoEntry } })
    s.io.env.TOOLSCRIPT_PROTOCOL = 'auto'
    s.io.env.TOOLSCRIPT_SKILLS_MAX = '1'
    const dir = path.join(s.home, '.toolscript-mcp', 'hints')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'extra.md'), '---\nservers: [atlassian]\n---\n- Extra format note.\n')
    fs.writeFileSync(path.join(dir, 'hidden.md'), '---\nservers: [atlassian]\nskill: off\n---\n- Search only.\n')
    assert.equal(await s.doctor(), 0, s.printed.join('\n'))
    assert.deepEqual(s.of('skills'), [
      'info  skills   on: 1 skill on a 2026-07-28 connection: more-hints',
      'info  skills   list caps: TOOLSCRIPT_SKILLS_MAX=1, TOOLSCRIPT_SKILLS_CHARS=1000',
      'info  skills   hint skills in more-hints: extra-hints, jira-hints',
    ])
  })
})

describe('the skills check decides as the server does', () => {
  test('a hint that matches only by identify, for tools of a server with another key, turns nothing on', async () => {
    const s = setup({ mcpServers: { corp: demoEntry } })
    s.io.env.TOOLSCRIPT_PROTOCOL = 'auto'
    fs.mkdirSync(path.join(s.home, '.toolscript-mcp', 'hints'), { recursive: true })
    fs.writeFileSync(
      path.join(s.home, '.toolscript-mcp', 'hints', 'prs.md'),
      '---\nidentify: [get_pull_request]\n---\n- IDENTIFY-ONLY-TEXT\n',
    )
    assert.equal(await s.doctor(), 0, s.printed.join('\n'))
    assert.deepEqual(s.of('servers'), ['ok    servers  corp: connected, 2 tools, the old protocol'])
    assert.deepEqual(s.of('skills'), [
      'info  skills   off: no hint file and no saved function applies to a server of this config',
    ])
    // With a hint that the keys do decide, the identify hint joins the names, as it does in a request.
    fs.writeFileSync(
      path.join(s.home, '.toolscript-mcp', 'hints', 'corp.md'),
      '---\nservers: [corp]\n---\n- KEY-TEXT\n',
    )
    const on = setup({ mcpServers: { corp: demoEntry } })
    on.io.env.TOOLSCRIPT_PROTOCOL = 'auto'
    fs.mkdirSync(path.join(on.home, '.toolscript-mcp', 'hints'), { recursive: true })
    for (const f of ['prs.md', 'corp.md'])
      fs.copyFileSync(
        path.join(s.home, '.toolscript-mcp', 'hints', f),
        path.join(on.home, '.toolscript-mcp', 'hints', f),
      )
    await on.doctor()
    assert.deepEqual(on.of('skills'), ['info  skills   on: 2 skills on a 2026-07-28 connection: corp-hints, prs-hints'])
  })
})

describe('shareFindings', () => {
  const FAKE_ENV = 'fake-env-value-0123456789'
  const entries = {
    grafana: {
      command: 'docker',
      args: ['run', '--token', SECRET, 'mcp/grafana'],
      env: { TOKEN: FAKE_ENV },
      share: true,
    },
    azure: { command: 'node', args: ['/opt/fake/index.js'], env: { TOKEN: FAKE_ENV } },
    github: { command: 'docker', args: ['run', 'ghcr.io/github/github-mcp-server'], cwd: '/work/app' },
    files: { command: 'npx', args: ['server-filesystem', '.'], share: 'folder' },
    'claude-code': { command: 'claude', args: ['mcp', 'serve'] },
    keeper: { command: 'node', args: ['x.js'], share: false },
    playwright: { command: 'npx', args: ['@playwright/mcp@latest'], env: { TOKEN: FAKE_ENV } },
    atlassian: { type: 'http', url: 'https://mcp.example.com/mcp' },
  }
  const findings = (json: object, env: Record<string, string> = {}) => {
    const parsed = parseConfig(JSON.stringify(json), env, '/usr/bin/node', 'linux')
    assert.ok(parsed.ok)
    return shareFindings(parsed.config)
  }

  test('prints the switch, then one line per stdio server in config order, all info', () => {
    const found = findings({ mcpServers: entries })
    assert.ok(found.every(f => f.status === 'info'))
    assert.deepEqual(
      found.map(f => f.detail),
      [
        'sharing is off (the default)',
        'grafana: shared by all sessions: "share": true, so it starts in the home folder',
        'azure: one copy per folder: no cwd and no "share" key. Set "share": true when it reads no file of its folder',
        'github: shared by all sessions: it has a cwd',
        'files: one copy per folder: "share": "folder"',
        'claude-code: one copy per session: it is a Claude Code bridge',
        'keeper: one copy per session: "share": false',
        'playwright: one copy per session: it keeps state between calls (playwright). Set "share": true to share it',
      ],
    )
  })

  test('names the switch and its source', () => {
    const first = (json: object, env?: Record<string, string>) =>
      findings({ mcpServers: entries, ...json }, env)[0]!.detail
    const tail = ''
    assert.equal(first({ share: true }), 'sharing is on ("share": true)' + tail)
    assert.equal(first({ share: false }), 'sharing is off ("share": false)' + tail)
    assert.equal(first({}, { TOOLSCRIPT_SHARE: '1' }), 'sharing is on (TOOLSCRIPT_SHARE=1)' + tail)
    assert.equal(first({ share: true }, { TOOLSCRIPT_SHARE: '0' }), 'sharing is off (TOOLSCRIPT_SHARE=0)' + tail)
  })

  test('prints nothing without a stdio server', () => {
    assert.deepEqual(findings({ mcpServers: { atlassian: entries.atlassian } }), [])
    assert.deepEqual(findings({ mcpServers: {} }), [])
  })

  test('no line holds an argument, an env value or a path', () => {
    const all = JSON.stringify(findings({ mcpServers: entries, share: true }))
    for (const secret of [SECRET, FAKE_ENV, '/opt/fake', '/work/app', 'mcp/grafana'])
      assert.ok(!all.includes(secret), secret)
  })

  test('doctor prints the share lines after servers, and the exit code stays 0', async () => {
    const s = setup({ mcpServers: { demo: { ...demoEntry, share: true, env: { TOKEN: SECRET } } } })
    assert.equal(await s.doctor(), 0)
    assert.deepEqual(s.of('share'), [
      'info  share    sharing is off (the default)',
      'info  share    demo: shared by all sessions: "share": true, so it starts in the home folder',
    ])
    assert.ok(
      s.printed.findIndex(l => l.startsWith('info  share')) > s.printed.findIndex(l => l.slice(6, 13) === 'servers'),
    )
    assert.ok(!s.printed.join('\n').includes(SECRET))
  })
})

describe('the broker findings that need no IO', () => {
  test('a peer that is no broker gets the way out for a taken name, with no path but the broker folder', () => {
    for (const platform of ['win32', 'linux']) {
      const line = brokerFail('the shared-server broker is not usable: the peer did not prove the key. Run x', platform)
      assert.equal(line.status, 'fail')
      assert.match(line.detail, /delete the file "key" in the folder "broker" of the folder "\.toolscript-mcp"/)
      assert.match(
        line.detail,
        platform === 'win32' ? /new pipe name/ : /remove that folder, or use a shorter home path/,
      )
      assert.doesNotMatch(line.detail, /[A-Za-z]:\\|\/home\/|\/Users\//)
    }
    assert.equal(brokerFail('its key file is damaged', 'win32').detail, 'its key file is damaged')
  })

  test('the access rules: the user, SYSTEM and Administrators are fine, another principal warns, a bad read is info', () => {
    const me = 'S-1-5-21-1-2-3-1001'
    const rule = (sid: string, type = 'Allow') => `${sid}|${type}|FullControl`
    const fine = [me, rule(me), rule('S-1-5-18'), rule('S-1-5-32-544')].join('\r\n')
    assert.equal(aclFinding(fine).status, 'ok')
    const wide = [me, rule(me), rule('S-1-1-0'), rule('S-1-5-11')].join('\n')
    const warned = aclFinding(wide)
    assert.equal(warned.status, 'warn')
    assert.match(warned.detail, /2 other principal/)
    assert.match(warned.detail, /icacls/)
    assert.equal(
      aclFinding([me, rule(me), rule('S-1-1-0', 'Deny')].join('\n')).status,
      'ok',
      'a Deny rule widens nothing',
    )
    for (const bad of ['', 'garbage', `${me}\nnot a rule`]) assert.equal(aclFinding(bad).status, 'info', bad)
  })
})

describe('the broker check', () => {
  test('is silent with sharing off, and with no shared or per-folder server', async () => {
    const off = setup({ mcpServers: { demo: { ...demoEntry, share: true } } })
    await off.doctor()
    assert.deepEqual(off.of('broker'), [])
    const none = setup({ share: true, mcpServers: { demo: { ...demoEntry, share: false } } })
    await none.doctor()
    assert.deepEqual(none.of('broker'), [])
  })

  test('with sharing on and a shared server, a run from source fails with the reason and the ways out', async () => {
    const s = setup({ share: true, mcpServers: { demo: { ...demoEntry, share: true, env: { TOKEN: SECRET } } } })
    assert.equal(await s.doctor(), 1)
    const [line, ...more] = s.of('broker')
    assert.equal(more.length, 0)
    assert.match(
      line!,
      /^fail {2}broker {3}the shared-server broker is not usable: this run has no broker\.js beside it/,
    )
    assert.match(line!, /toolscript-mcp doctor/)
    assert.match(line!, /"share": false/)
    assert.match(line!, /TOOLSCRIPT_SHARE=0/)
    assert.ok(!s.printed.join('\n').includes(SECRET))
    assert.ok(!fs.existsSync(path.join(s.home, '.toolscript-mcp', 'broker')), 'no broker folder made')
  })
})

describe('the workspace check', () => {
  test('is one line: off, the root with its grants, or the reason', async () => {
    const off = setup({ mcpServers: {} })
    await off.doctor()
    assert.deepEqual(off.of('workspace'), ['info  workspace  off: the config has no "workspace" section'])

    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(ROOT, 'ws-')))
    const on = setup({ mcpServers: {}, workspace: { roots: [{ path: root }] } })
    await on.doctor()
    const lines = on.of('workspace')
    assert.match(
      lines[0]!,
      new RegExp(
        `^ok {4}workspace {2}root ${root.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}, read-only, confined by (proc|realpath|nofollow-any)$`,
      ),
    )
    // On Windows a second line holds the finding on the access rules of the root, and on other systems there is none.
    assert.equal(lines.length, process.platform === 'win32' ? 2 : 1, lines.join('\n'))

    const granted = setup({ mcpServers: {}, workspace: { roots: [{ path: root, write: true }] } })
    await granted.doctor()
    assert.match(
      granted.of('workspace')[0]!,
      /^ok {4}workspace {2}root .*, read and write \(edit and write ask the person\), confined by (proc|realpath|nofollow-any)$/,
    )

    const missing = setup({ mcpServers: {}, workspace: { roots: [{ path: path.join(ROOT, 'nowhere') }] } })
    assert.equal(await missing.doctor(), 1)
    assert.deepEqual(missing.of('workspace'), [
      'fail  workspace  unavailable: workspace.roots[0].path is not a folder that exists. Workspace reads workspace.roots only at its start: after a change, reconnect toolscript-mcp or restart the client.',
    ])
    assert.ok(missing.of('servers').some(l => l.includes('workspace.roots[0].path is not a folder that exists')))
  })

  test('a root with a valid task also says how tasks end on this OS, from one real helper start', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(ROOT, 'ws-')))
    const s = setup({
      mcpServers: {},
      workspace: { roots: [{ path: root, tasks: { check: { command: process.execPath, args: ['--version'] } } }] },
    })
    await s.doctor()
    const lines = s.of('workspace')
    const way = lines.find(l => /tasks end with/.test(l))
    assert.ok(way !== undefined, lines.join('\n'))
    assert.match(
      way,
      process.platform === 'win32'
        ? /^ok {4}workspace {2}tasks end with a Job Object that the warm PowerShell helper makes for each task$/
        : process.platform === 'darwin'
          ? /^ok {4}workspace {2}tasks end with the perl helper: the process group, live parent chains and the TOOLSCRIPT_TASK marker$/
          : /^ok {4}workspace {2}tasks end with the perl helper as child subreaper: each descendant, also after setsid$/,
    )
    assert.doesNotMatch(way, /[A-Za-z]:\\|\/tmp/)
  })

  test('an invalid section shows in the servers check only', async () => {
    const s = setup({ mcpServers: {}, workspace: { roots: [] } })
    assert.equal(await s.doctor(), 1)
    assert.deepEqual(s.of('workspace'), [])
    assert.match(
      s.of('servers')[0]!,
      /workspace: cannot connect: invalid entry in the toolscript-mcp config: workspace\.roots: must be an array of 1 to 16 entries/,
    )
  })
})

describe('the functions line', () => {
  const OWN = 'Triage the issues of one release, with owners.'
  const fn = (name: string, description = OWN) => ({ name, description })
  const SHORT = 'no description of its own: its description is shorter than 20 characters'

  test('no function file: no line', () => {
    assert.deepEqual(functionsFindings([], new Set(), 0), [])
    assert.deepEqual(functionsFindings([], undefined, 0), [])
  })

  test('one function: its description state and export state', () => {
    assert.deepEqual(texts(functionsFindings([fn('a')], new Set(), 0)), [
      'info 1 saved function: a (own description, not exported)',
    ])
    assert.deepEqual(texts(functionsFindings([fn('a')], new Set(['a']), 0)), [
      'info 1 saved function: a (own description, exported)',
    ])
    assert.deepEqual(texts(functionsFindings([fn('digest', 'Release digest.')], new Set(), 0)), [
      `info 1 saved function: digest (${SHORT}, not exported)`,
    ])
  })

  test('`skill: off` shows `skill off` in place of both states, alone and beside others', () => {
    const off = { name: 'b', description: OWN, skill: 'off' as const }
    assert.deepEqual(texts(functionsFindings([off], new Set(), 0)), ['info 1 saved function: b (skill off)'])
    assert.deepEqual(texts(functionsFindings([off], undefined, 0)), ['info 1 saved function: b (skill off)'])
    assert.deepEqual(texts(functionsFindings([fn('c', 'Short.'), off, fn('a')], new Set(['a']), 0)), [
      `info 3 saved functions: a (own description, exported), b (skill off), c (${SHORT}, not exported)`,
    ])
  })

  test('a function exported earlier and cut to a short description shows both states until the next export', () => {
    assert.deepEqual(texts(functionsFindings([fn('a', 'x'.repeat(10))], new Set(['a']), 0)), [
      `info 1 saved function: a (${SHORT}, exported)`,
    ])
  })

  test('a description of 10 and of 200 characters', () => {
    assert.equal(texts(functionsFindings([fn('a', 'x'.repeat(10))], new Set(), 0))[0]!.includes(SHORT), true)
    const long = texts(functionsFindings([fn('a', 'x'.repeat(200))], new Set(), 0))[0]!
    assert.match(long, /\(no description of its own: its description is longer than 160 characters, not exported\)$/)
    assert.ok(!long.includes('xxxxx'), 'the description is never in the line')
  })

  test('four functions in name order; an unreadable manifest gives `export unknown`', () => {
    const four = [fn('d'), fn('b'), fn('c', 'Short.'), fn('a')]
    assert.deepEqual(texts(functionsFindings(four, new Set(['b']), 0)), [
      `info 4 saved functions: a (own description, not exported), b (own description, exported), c (${SHORT}, not exported), d (own description, not exported)`,
    ])
    assert.deepEqual(texts(functionsFindings([fn('a'), fn('b', 'Short.')], undefined, 0)), [
      `info 2 saved functions: a (own description, export unknown), b (${SHORT}, export unknown)`,
    ])
  })

  test('40 functions: 20 are named, then `and 20 more`', () => {
    const many = Array.from({ length: 40 }, (_, i) => fn(`f${String(i).padStart(2, '0')}`))
    const line = texts(functionsFindings(many, new Set(), 0))[0]!
    assert.ok(line.startsWith('info 40 saved functions: f00 (own description, not exported), f01'))
    assert.ok(line.includes('f19 (') && !line.includes('f20'), line)
    assert.ok(line.endsWith(', and 20 more'), line)
  })

  test('skipped files are one count at the end, also when no function parsed', () => {
    assert.deepEqual(texts(functionsFindings([fn('a')], new Set(), 1)), [
      'info 1 saved function: a (own description, not exported); 1 file skipped',
    ])
    assert.deepEqual(texts(functionsFindings([], new Set(), 3)), ['info 0 saved functions; 3 files skipped'])
  })

  test('on the host: no folder prints nothing, files print the line with Skills on or off', async () => {
    const s = setup({ mcpServers: {} })
    await s.doctor()
    assert.deepEqual(s.of('functions'), [])
    const folder = path.join(s.home, '.toolscript-mcp', 'functions')
    fs.mkdirSync(folder, { recursive: true })
    const file = (name: string, description: string) =>
      `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\nasync () => 1\n\`\`\`\n`
    fs.writeFileSync(path.join(folder, 'one.md'), file('one', OWN))
    fs.writeFileSync(path.join(folder, 'two.md'), file('two', 'Release digest.'))
    fs.writeFileSync(path.join(folder, 'dup.md'), file('one', OWN))
    fs.writeFileSync(path.join(folder, 'bad.md'), 'not a function')
    fs.writeFileSync(path.join(folder, 'note.txt'), 'ignored')
    fs.mkdirSync(path.join(folder, 'dir.md'))
    fs.writeFileSync(
      appPath(s.home, 'skills-export.json'),
      JSON.stringify({
        version: 1,
        targets: {
          [path.resolve(s.dir, 't')]: {
            'toolscript-one': { function: 'one', skill: 'a'.repeat(64), source: 'b'.repeat(64) },
          },
          [path.resolve(s.dir, 'u')]: {
            'toolscript-two': { function: 'two', skill: 'a'.repeat(64), source: 'b'.repeat(64) },
          },
        },
      }),
    )
    for (const proto of ['legacy', 'auto']) {
      const t = setup({ mcpServers: {} })
      t.io.env.TOOLSCRIPT_PROTOCOL = proto
      fs.cpSync(path.join(s.home, '.toolscript-mcp'), path.join(t.home, '.toolscript-mcp'), { recursive: true })
      await t.doctor()
      assert.deepEqual(t.of('functions'), [
        `info  functions  2 saved functions: one (own description, exported), two (${SHORT}, exported); 2 files skipped`,
      ])
    }
    fs.writeFileSync(appPath(s.home, 'skills-export.json'), '{')
    const u = setup({ mcpServers: {} })
    fs.cpSync(path.join(s.home, '.toolscript-mcp'), path.join(u.home, '.toolscript-mcp'), { recursive: true })
    await u.doctor()
    assert.match(u.of('functions')[0]!, /\(own description, export unknown\), two \(.*, export unknown\)/)
  })
})

describe('workspaceAclFinding', () => {
  const user = 'S-1-5-21-1-2-3-1001'
  const text = (...rules: string[]) => [user, ...rules].join('\n')
  test('is ok when only the user, SYSTEM and Administrators can write', () => {
    const f = workspaceAclFinding(
      text(`${user}|Allow|FullControl`, 'S-1-5-18|Allow|FullControl', 'S-1-5-32-544|Allow|FullControl'),
    )
    assert.equal(f.status, 'ok')
  })

  test('warns when another principal can write, and not when it can only read', () => {
    for (const rights of ['Modify, Synchronize', 'FullControl', 'Write, ReadAndExecute', 'CreateFiles, AppendData']) {
      const f = workspaceAclFinding(text(`${user}|Allow|FullControl`, `S-1-5-32-545|Allow|${rights}`))
      assert.equal(f.status, 'warn', rights)
      assert.match(f.detail, /1 other principal\(s\) can write in the root/)
      assert.ok(!f.detail.includes('S-1-'), 'no identifier in the text')
    }
    assert.equal(
      workspaceAclFinding(text(`${user}|Allow|FullControl`, 'S-1-5-32-545|Allow|ReadAndExecute, Synchronize')).status,
      'ok',
    )
    assert.equal(workspaceAclFinding(text(`${user}|Allow|FullControl`, 'S-1-5-32-545|Deny|Modify')).status, 'ok')
  })

  test('says that the rules could not be read when the text is not a list of rules', () => {
    for (const bad of ['', 'x', `${user}`, `${user}\nS-1-5-18`])
      assert.equal(workspaceAclFinding(bad).status, 'info', bad)
  })
})
