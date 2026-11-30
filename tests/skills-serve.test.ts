// Skills on a modern connection (issue #92, S2): the switch `TOOLSCRIPT_SKILLS` (environment only), and when the serving exists
// (`skillsServing`): never on legacy, never with the switch off, and only when the list at the start has a skill. In the three
// cases that serve nothing no skill file is read. The wire is checked on the built server by tests/skills-serve.e2e.mjs.

import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseConfig, type Env } from '../src/core/config.ts'
import { skillsServing } from '../src/host/skills.ts'

const packageHints = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hints')
const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
const temp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  temps.push(dir)
  return dir
}
const SERVERS = { atlassian: { command: 'node', args: ['a.js'] }, other: { command: 'node', args: ['b.js'] } }
const load = (env: Env, servers: object = SERVERS) => {
  const parsed = parseConfig(JSON.stringify({ mcpServers: servers }), env, '/usr/bin/node', 'linux')
  assert.ok(parsed.ok, JSON.stringify(parsed))
  return parsed.config
}
const rig = () => {
  const bundledDir = temp('skills-serve-bundled-')
  for (const f of ['jira.md', 'datadog.md', 'sha256.json'])
    fs.copyFileSync(path.join(packageHints, f), path.join(bundledDir, f))
  const lines: string[] = []
  return { lines, sources: { home: temp('skills-serve-home-'), bundledDir, log: (l: string) => lines.push(l) } }
}
const none = () => new Map<string, readonly string[]>()

describe('TOOLSCRIPT_SKILLS', () => {
  test('unset, empty and 1 leave Skills on, 0 turns them off, and another value is an error that does not repeat it', () => {
    for (const env of [{}, { TOOLSCRIPT_SKILLS: '' }, { TOOLSCRIPT_SKILLS: '1' }]) assert.equal(load(env).skills, true)
    assert.equal(load({ TOOLSCRIPT_SKILLS: '0' }).skills, false)
    const bad = parseConfig(
      JSON.stringify({ mcpServers: SERVERS }),
      { TOOLSCRIPT_SKILLS: 'SECRETVALUE' },
      '/usr/bin/node',
      'linux',
    )
    assert.ok(!bad.ok)
    assert.deepEqual(bad.errors, ['TOOLSCRIPT_SKILLS: must be 0 or 1'])
  })

  test('it is not a config key: 1.0.5 would refuse the file', () => {
    const parsed = parseConfig(JSON.stringify({ mcpServers: SERVERS, skills: false }), {}, '/usr/bin/node', 'linux')
    assert.ok(!parsed.ok)
  })
})

describe('when the serving exists', () => {
  test('on auto, with a skill that applies, it exists', async () => {
    const { sources } = rig()
    const serving = await skillsServing({ config: load({ TOOLSCRIPT_PROTOCOL: 'auto' }), sources, tools: none })
    assert.ok(serving !== undefined)
  })

  test('with no variable (the default is auto, 048), it exists like on auto', async () => {
    const { sources } = rig()
    assert.ok((await skillsServing({ config: load({}), sources, tools: none })) !== undefined)
  })

  test('on legacy and with the switch off, it does not, and no file is read', () => {
    for (const env of [{ TOOLSCRIPT_PROTOCOL: 'legacy' }, { TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SKILLS: '0' }]) {
      const { sources, lines } = rig()
      // A folder that does not exist: a read of any file would log a line or throw.
      const missing = { ...sources, bundledDir: path.join(sources.home, 'no-such-folder') }
      assert.equal(skillsServing({ config: load(env), sources: missing, tools: none }), undefined)
      assert.deepEqual(lines, [])
      fs.mkdirSync(path.join(sources.home, '.toolscript-mcp', 'hints'), { recursive: true })
      fs.writeFileSync(path.join(sources.home, '.toolscript-mcp', 'hints', 'bad.md'), Buffer.from([0xff, 0xfe]))
      assert.equal(skillsServing({ config: load(env), sources, tools: none }), undefined)
      assert.deepEqual(lines, [], 'an unreadable file was not opened')
    }
  })

  test('on auto with no skill that applies (no server named by a hint), it does not', async () => {
    const { sources } = rig()
    const config = load({ TOOLSCRIPT_PROTOCOL: 'auto' }, { bench: { command: 'node', args: ['a.js'] } })
    assert.equal(await skillsServing({ config, sources, tools: none }), undefined)
  })

  test('a person hint that names a server turns Skills on: a long body does not matter, a file that a request would skip does not count', async () => {
    const { sources, lines } = rig()
    const dir = path.join(sources.home, '.toolscript-mcp', 'hints')
    fs.mkdirSync(dir, { recursive: true })
    const config = load({ TOOLSCRIPT_PROTOCOL: 'auto' }, { bench: { command: 'node', args: ['a.js'] } })
    const head = Buffer.from('---\nservers: [bench]\n---\n')
    fs.writeFileSync(path.join(dir, 'a.md'), '---\nservers: [elsewhere]\n---\n- x\n')
    // The head applies, the whole file does not read: bad UTF-8 after the head, and over 64 KB.
    fs.writeFileSync(path.join(dir, 'b.md'), Buffer.concat([head, Buffer.alloc(3000, 0x78), Buffer.from([0xff])]))
    fs.writeFileSync(path.join(dir, 'c.md'), Buffer.concat([head, Buffer.alloc(70_000, 0x78)]))
    assert.equal(await skillsServing({ config, sources, tools: none }), undefined, 'no file that a request reads')
    assert.deepEqual(lines, [], 'the start logs nothing for a person file')
    // The next file that applies and reads turns Skills on, however long its body is.
    fs.writeFileSync(path.join(dir, 'd.md'), Buffer.concat([head, Buffer.alloc(30_000, 0x78)]))
    assert.ok((await skillsServing({ config, sources, tools: none })) !== undefined)
  })

  test('a frontmatter longer than the head is read whole for that one file', async () => {
    const { sources } = rig()
    const dir = path.join(sources.home, '.toolscript-mcp', 'hints')
    fs.mkdirSync(dir, { recursive: true })
    const config = load({ TOOLSCRIPT_PROTOCOL: 'auto' }, { bench: { command: 'node', args: ['a.js'] } })
    fs.writeFileSync(path.join(dir, 'long.md'), `---\nnote: ${'x'.repeat(2000)}\nservers: [bench]\n---\n- y\n`)
    assert.ok((await skillsServing({ config, sources, tools: none })) !== undefined)
    // The same long frontmatter for another server does not turn it on.
    fs.writeFileSync(path.join(dir, 'long.md'), `---\nnote: ${'x'.repeat(2000)}\nservers: [elsewhere]\n---\n- y\n`)
    assert.equal(await skillsServing({ config, sources, tools: none }), undefined)
  })

  test('a bundled hint with a wrong hash does not turn Skills on, and the start names it one time', async () => {
    const { sources, lines } = rig()
    fs.appendFileSync(path.join(sources.bundledDir, 'jira.md'), '- Planted.\n')
    assert.equal(
      await skillsServing({ config: load({ TOOLSCRIPT_PROTOCOL: 'auto' }), sources, tools: none }),
      undefined,
    )
    assert.deepEqual(lines, ['toolscript-mcp: skills: skipped "jira.md": its hash is not the one in the list'])
  })

  test('a hint that matches only by identify, from tools that are known later, does not turn Skills on by itself', async () => {
    const { sources } = rig()
    const config = load({ TOOLSCRIPT_PROTOCOL: 'auto' }, { corp: { command: 'node', args: ['a.js'] } })
    const known = () => new Map([['corp', ['getJiraIssue', 'atlassianUserInfo']]])
    assert.equal(await skillsServing({ config, sources, tools: known }), undefined)
  })

  test('the start keeps the same 64 entries as a request: 64 folders named *.md come first, so a good file after them is out', async () => {
    const { sources } = rig()
    const dir = path.join(sources.home, '.toolscript-mcp', 'hints')
    for (let i = 0; i < 64; i++) fs.mkdirSync(path.join(dir, `d${String(i).padStart(2, '0')}.md`), { recursive: true })
    fs.writeFileSync(path.join(dir, 'z.md'), '---\nservers: [bench]\n---\n- x\n')
    const config = load({ TOOLSCRIPT_PROTOCOL: 'auto' }, { bench: { command: 'node', args: ['a.js'] } })
    assert.equal(await skillsServing({ config, sources, tools: none }), undefined)
    // With 63 folders, z.md is the 64th entry and turns Skills on.
    fs.rmdirSync(path.join(dir, 'd63.md'))
    assert.ok((await skillsServing({ config, sources, tools: none })) !== undefined)
  })

  test('a scan that fails gives no skills and one fixed line, and never a rejected promise', async () => {
    const { sources, lines } = rig()
    // A server key that is no string makes the match of a hint throw.
    const config = { ...load({ TOOLSCRIPT_PROTOCOL: 'auto' }), servers: new Map([[{} as unknown as string, {}]]) }
    assert.equal(await skillsServing({ config: config as never, sources, tools: none }), undefined)
    assert.deepEqual(lines, ['toolscript-mcp: skills: the start scan failed: no skills'])
  })
})
