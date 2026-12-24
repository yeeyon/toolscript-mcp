// `toolscript-mcp onboard tasks --apply` (issue #384, criteria 19 to 23), on a temp HOME, a fixture repository and fixture
// configs only. It starts no task.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { parseConfig } from '../src/core/config.ts'
import { oldPin } from '../src/core/onboardtasks.ts'
import type { CheckIo } from '../src/host/diagnose.ts'
import { isConfig, runOnboardTasks, type Hooks } from '../src/host/onboardtasks.ts'
import { bindStep } from '../src/host/workspace/bind.ts'

const WIN = process.platform === 'win32'
const folders: string[] = []
after(() => {
  for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true })
})

const put = (file: string, text: string, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, mode === undefined ? {} : { mode })
}
const slashes = (p: string) => (WIN ? p.replaceAll('\\', '/') : p)

/** A home with a repository at `src/repo`, a `bin` folder that is the whole PATH, and a config file that is not yet there. */
const world = ({ dotnet = true } = {}) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-apply-')))
  folders.push(base)
  const home = path.join(base, 'home')
  const repo = path.join(home, 'src', 'repo')
  const bin = path.join(base, 'bin')
  fs.mkdirSync(bin)
  if (dotnet) put(path.join(bin, WIN ? 'dotnet.exe' : 'dotnet'), '', 0o755)
  put(path.join(bin, 'npm'), '', 0o755)
  put(path.join(repo, 'package.json'), JSON.stringify({ scripts: { build: 'node b.js', test: 'node t.js' } }))
  put(path.join(repo, 'App.sln'), 'Microsoft Visual Studio Solution File\n')
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), PATH: bin, PATHEXT: '.EXE;.CMD' }
  return { base, home, repo, file: path.join(base, 'config', 'config.json'), env }
}
type World = ReturnType<typeof world>

const cli = async (w: World, args: string[], hooks: Hooks = {}) => {
  const printed: string[] = []
  const io: CheckIo = {
    env: w.env,
    platform: process.platform,
    home: w.home,
    version: '0',
    launch: { kind: 'npx' } as never,
    print: text => void printed.push(text),
  }
  const code = await runOnboardTasks([...args, '--config', w.file], io, { cwd: w.repo, ...hooks })
  return { code, text: printed.join('\n') }
}
const planOf = async (w: World, cwd = w.repo) => {
  const dry = await cli(w, [], { cwd })
  assert.equal(dry.code, 0, dry.text)
  return { text: dry.text, plan: /^plan: ([0-9a-f]{16})$/mu.exec(dry.text)![1]! }
}
const apply = (w: World, take: string, plan: string, hooks: Hooks = {}) =>
  cli(w, ['--apply', '--take', take, '--plan', plan], hooks)

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined)
const json = (w: World) => JSON.parse(read(w.file)!)
const config = (w: World, value: unknown, mode?: number) => put(w.file, JSON.stringify(value, null, 2) + '\n', mode)
const beside = (w: World) => (fs.existsSync(path.dirname(w.file)) ? fs.readdirSync(path.dirname(w.file)) : [])

const SECRET = 'S3CRET-VALUE-9'
const base = () => ({
  mcpServers: { api: { command: 'node', args: ['api.mjs', SECRET], env: { TOKEN: SECRET } } },
  policy: [{ match: 'mcp__api__*', action: 'ask' }],
  log: false,
})

/** The session that starts in `start` on the written config: the tasks of the root entry that it binds to. */
const sessionTasks = async (w: World, start: string): Promise<string[] | string> => {
  const parsed = parseConfig(read(w.file)!, w.env, process.execPath, process.platform)
  assert.ok(parsed.ok && parsed.config.workspace, JSON.stringify(parsed))
  const step = await bindStep({ workspace: parsed.config.workspace, start, home: w.home, configFile: w.file })
  return step.ok ? (parsed.config.workspace.roots[step.index]!.tasks ?? []).map(t => t.name) : step.reason
}

describe('onboard tasks --apply: the flags and the plan (criterion 19)', () => {
  test('--apply without --take or --plan is exit 2 and the config keeps its bytes', async () => {
    const w = world()
    config(w, base())
    const before = read(w.file)
    for (const args of [['--apply'], ['--apply', '--take', 'build'], ['--apply', '--plan', '0'], ['--take', 'build']]) {
      const r = await cli(w, args)
      assert.equal(r.code, 2, r.text)
    }
    assert.equal(read(w.file), before)
    assert.deepEqual(beside(w), ['config.json'])
  })

  test('a changed package.json, solution file or new file since the dry run is exit 2 and no write', async () => {
    for (const change of [
      (w: World) => put(path.join(w.repo, 'package.json'), JSON.stringify({ scripts: { build: 'node other.js' } })),
      (w: World) => put(path.join(w.repo, 'App.sln'), 'changed\n'),
      (w: World) => put(path.join(w.repo, 'Other.slnx'), '<Solution />\n'),
    ]) {
      const w = world()
      config(w, base())
      const before = read(w.file)
      const { plan } = await planOf(w)
      change(w)
      const r = await apply(w, 'build', plan)
      assert.equal(r.code, 2, r.text)
      assert.match(r.text, /the plan is not/u)
      assert.equal(read(w.file), before)
      assert.deepEqual(beside(w), ['config.json'])
    }
  })

  test('a name that the plan does not have is exit 2 and no write', async () => {
    const w = world()
    const { plan } = await planOf(w)
    const r = await apply(w, 'build,deploy', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /"deploy"/u)
    assert.equal(read(w.file), undefined)
  })
})

describe('onboard tasks --apply: what it writes (criterion 20)', () => {
  test('only the taken tasks, with their background keys; every other key stays and nothing of it is printed', async () => {
    const w = world()
    config(w, base())
    const client = path.join(w.home, '.claude.json')
    put(client, JSON.stringify({ mcpServers: { toolscript: { command: 'npx', args: ['-y', 'toolscript-mcp'] } } }))
    const clientBefore = read(client)
    const { text, plan } = await planOf(w)
    const r = await apply(w, 'build,app-test', plan)
    assert.equal(r.code, 0, r.text)
    const written = json(w)
    const { workspace, ...rest } = written
    assert.deepEqual(rest, base())
    assert.deepEqual(Object.keys(written), ['mcpServers', 'policy', 'log', 'workspace'])
    assert.equal(workspace.roots.length, 1)
    assert.equal(workspace.roots[0].path, slashes(w.repo))
    assert.equal(workspace.roots[0].write, undefined)
    assert.deepEqual(Object.keys(workspace.roots[0].tasks).sort(), ['app-test', 'build'])
    assert.deepEqual(workspace.roots[0].tasks['app-test'], {
      command: 'dotnet',
      args: ['test', 'App.sln'],
      background: true,
      timeoutSeconds: 600,
    })
    assert.equal(read(client), clientBefore)
    assert.ok(!(text + r.text).includes(SECRET))
    assert.match(r.text, /^ {4}npx -y toolscript-mcp allow --config \S+ "mcp__workspace__start_task"$/mu)
    assert.match(r.text, /restart the client/u)
    assert.deepEqual(await sessionTasks(w, w.repo), ['app-test', 'build'])
    assert.deepEqual(beside(w), ['config.json'])
  })

  test('a config with a byte order mark: a plan, and a write without the mark', async () => {
    const w = world()
    put(w.file, '\uFEFF' + JSON.stringify(base()))
    const done = await apply(w, 'build', (await planOf(w)).plan)
    assert.equal(done.code, 0, done.text)
    assert.ok(!read(w.file)!.startsWith('\uFEFF'))
    assert.equal(json(w).workspace.roots.length, 1)
  })

  test('with no config file it makes one with only the root entry', async () => {
    const w = world()
    const { plan } = await planOf(w)
    assert.equal(read(w.file), undefined, 'the dry run wrote the config')
    const r = await apply(w, 'test', plan)
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(Object.keys(json(w).workspace.roots[0].tasks), ['test'])
  })

  test('the file keeps its mode', { skip: WIN }, async () => {
    const w = world()
    config(w, base())
    fs.chmodSync(w.file, 0o640)
    const { plan } = await planOf(w)
    assert.equal((await apply(w, 'build', plan)).code, 0)
    assert.equal(fs.statSync(w.file).mode & 0o777, 0o640)
  })

  test('a config that does not parse: the reason, no write, and none of its text', async () => {
    for (const text of ['{ "mcpServers": { "a": { "env": "' + SECRET + '" ', '{"mcpServers":{},"nope":1}']) {
      const w = world()
      put(w.file, text)
      const dry = await planOf(w)
      assert.match(dry.text, /^apply refuses: /mu)
      const r = await apply(w, 'build', dry.plan)
      assert.equal(r.code, 2, r.text)
      assert.match(r.text, /has errors/u)
      assert.equal(read(w.file), text)
      assert.ok(!(dry.text + r.text).includes(SECRET))
    }
  })

  test('a workspace section with an error is refused', async () => {
    const w = world()
    config(w, { mcpServers: {}, workspace: { roots: [{ path: 'not-absolute' }] } })
    const before = read(w.file)
    const { plan } = await planOf(w)
    const r = await apply(w, 'build', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /workspace\.roots\[0\]\.path/u)
    assert.equal(read(w.file), before)
  })

  test('a config that changes between the read and the write is not overwritten', async () => {
    const w = world()
    config(w, base())
    const { plan } = await planOf(w)
    const theirs = JSON.stringify({ mcpServers: {}, log: false }) + '\n'
    const r = await apply(w, 'build', plan, { beforeWrite: () => put(w.file, theirs) })
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /changed while apply ran/u)
    assert.equal(read(w.file), theirs)
    assert.deepEqual(beside(w), ['config.json'])
  })

  test('a config that appears between the read and the write is not overwritten', async () => {
    const w = world()
    const { plan } = await planOf(w)
    const r = await apply(w, 'build', plan, { beforeWrite: () => config(w, base()) })
    assert.equal(r.code, 2, r.text)
    assert.deepEqual(json(w), base())
  })

  test('two applies at once lose no task', async () => {
    const w = world()
    config(w, base())
    const { plan } = await planOf(w)
    const slow = { beforeWrite: () => new Promise<void>(done => setTimeout(done, 100)) }
    const results = await Promise.all([apply(w, 'build', plan, slow), apply(w, 'test', plan, slow)])
    const took = results.flatMap((r, i) => (r.code === 0 ? [['build', 'test'][i]!] : []))
    assert.ok(took.length > 0, results.map(r => r.text).join('\n'))
    assert.deepEqual(Object.keys(json(w).workspace.roots[0].tasks).sort(), took.sort())
    for (const r of results) assert.ok(r.code === 0 || r.code === 2, r.text)
    assert.deepEqual(beside(w), ['config.json'])
  })
})

describe('onboard tasks --apply: the root rules (criterion 21)', () => {
  test('under a broad root: a nested entry with its write value, shown in the dry run, and none above the repo', async () => {
    for (const write of [true, false]) {
      const w = world()
      const above = path.join(w.home, 'src')
      const covering = { path: slashes(above), ...(write && { write }), tasks: { all: { command: 'dotnet' } } }
      config(w, { mcpServers: {}, workspace: { roots: [covering] } })
      const { text, plan } = await planOf(w)
      assert.ok(text.includes(write ? 'with "write": true, as the entry above it has' : 'tasks, read-only'), text)
      assert.match(text, /no longer has the tasks of the entry above it: all$/mu)
      const r = await apply(w, 'build', plan)
      assert.equal(r.code, 0, r.text)
      const roots = json(w).workspace.roots
      assert.deepEqual(roots[0], covering)
      assert.equal(roots[1].path, slashes(w.repo))
      assert.equal(roots[1].write, write || undefined)
      assert.deepEqual(await sessionTasks(w, w.repo), ['build'])
      assert.deepEqual(await sessionTasks(w, above), ['all'])
    }
  })

  test('a second apply after a nested entry takes more with the same plan', async () => {
    const w = world()
    config(w, { mcpServers: {}, workspace: { roots: [{ path: slashes(path.join(w.home, 'src')), write: true }] } })
    const { plan } = await planOf(w)
    assert.equal((await apply(w, 'build', plan)).code, 0)
    const r = await apply(w, 'build,test', plan)
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /^added: test$/mu)
    assert.match(r.text, /^already there: build$/mu)
  })

  test('the home folder is no root: the dry run says so and apply writes nothing', async () => {
    const w = world()
    put(path.join(w.home, 'package.json'), JSON.stringify({ scripts: { build: 'x' } }))
    const { text, plan } = await planOf(w, w.home)
    assert.match(text, /^apply refuses: this folder cannot be a root: it is your home folder or holds it$/mu)
    assert.ok(!text.includes('--apply'), text)
    const r = await cli(w, ['--apply', '--take', 'build', '--plan', plan], { cwd: w.home })
    assert.equal(r.code, 2, r.text)
    assert.equal(read(w.file), undefined)
  })

  test('an exclude of the entry above that a new entry would lose is refused', async () => {
    for (const exclude of [['repo/private'], ['**/repo/private'], ['*/private'], ['repo']]) {
      const w = world()
      config(w, { mcpServers: {}, workspace: { roots: [{ path: slashes(path.join(w.home, 'src')) }], exclude } })
      const before = read(w.file)
      const { plan } = await planOf(w)
      const r = await apply(w, 'build', plan)
      assert.equal(r.code, 2, exclude[0] + '\n' + r.text)
      assert.equal(read(w.file), before)
    }
  })

  test('an exclude that reads the same from the new entry does not stop it', async () => {
    const w = world()
    const exclude = ['**/private/*', 'other/private', '*.pem']
    config(w, { mcpServers: {}, workspace: { roots: [{ path: slashes(path.join(w.home, 'src')) }], exclude } })
    const { plan } = await planOf(w)
    const r = await apply(w, 'build', plan)
    assert.equal(r.code, 0, r.text)
  })

  test('an entry elsewhere: a new one, with a line about sessions that start outside both', async () => {
    const w = world()
    const other = path.join(w.base, 'other')
    fs.mkdirSync(other)
    config(w, { mcpServers: {}, workspace: { roots: [{ path: slashes(other), write: true }] } })
    const { text, plan } = await planOf(w)
    assert.match(text, /a session that starts outside every entry gets no Workspace/u)
    assert.equal((await apply(w, 'build', plan)).code, 0)
    assert.equal(json(w).workspace.roots[1].write, undefined)
  })
})

describe('onboard tasks --apply: a client entry that pins an old version (criterion 22)', () => {
  const entry = (w: World, spec: string, file = w.file) =>
    put(
      path.join(w.home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          ts: { command: 'npx', args: ['-y', spec, '--config', file], env: { KEY: SECRET } },
        },
      }),
    )

  test('refuses, names the entry and writes nothing', async () => {
    const w = world()
    config(w, base())
    const before = read(w.file)
    entry(w, 'toolscript-mcp@1.1.4')
    const { plan } = await planOf(w)
    const r = await apply(w, 'build', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /the entry "ts" of claude-code \(user scope\) runs toolscript-mcp@1\.1\.4/u)
    assert.ok(!r.text.includes(SECRET))
    assert.equal(read(w.file), before)
  })

  test('a version with the key, a tag or another config file does not stop it', async () => {
    for (const [spec, other] of [
      ['toolscript-mcp@1.1.6', false],
      ['toolscript-mcp@latest', false],
      ['toolscript-mcp@1.1.4', true],
    ] as const) {
      const w = world()
      entry(w, spec, other ? path.join(w.base, 'theirs.json') : w.file)
      const { plan } = await planOf(w)
      const r = await apply(w, 'build', plan)
      assert.equal(r.code, 0, r.text)
    }
  })

  test(
    'a network path in an entry of the project is never opened',
    { skip: WIN ? false : 'network paths of Windows' },
    async t => {
      const w = world()
      const remote = '\\\\host.invalid\\share\\config.json'
      for (const [name, args, env] of [
        ['flag', ['--config', remote], {}],
        ['slashes', ['--config', '//host.invalid/share/config.json'], {}],
        ['variable', [], { TOOLSCRIPT_CONFIG: remote }],
      ] as const)
        put(
          path.join(w.repo, name, '.mcp.json'),
          JSON.stringify({
            mcpServers: { ts: { command: 'npx', args: ['toolscript-mcp@1.1.4', ...args], env } },
          }),
        )
      const asked: string[] = []
      const real = fs.realpathSync.native
      t.mock.method(fs.realpathSync, 'native', (file: string) => {
        if (/^[\\/]{2}/.test(file)) {
          asked.push(file)
          throw new Error('opened')
        }
        return real(file)
      })
      for (const name of ['flag', 'slashes', 'variable']) {
        fs.copyFileSync(path.join(w.repo, name, '.mcp.json'), path.join(w.repo, '.mcp.json'))
        fs.rmSync(w.file, { force: true })
        const { plan } = await planOf(w)
        const r = await apply(w, 'build', plan)
        assert.equal(r.code, 0, r.text)
      }
      // A person whose own config is on a share still gets the refusal, by the text of the path.
      const config = '\\\\host.invalid\\home\\config.json'
      assert.equal(
        isConfig('\\\\HOST.invalid\\home\\config.json', '//host.invalid/home/config.json', config, 'win32'),
        true,
      )
      assert.equal(isConfig(remote, w.file, w.file, 'win32'), false)
      // The long form of a local path is the local file.
      assert.equal(isConfig('\\\\?\\' + w.file, w.file, real(w.file), 'win32'), true)
      assert.deepEqual(asked, [])
    },
  )

  test('oldPin reads the version that a command pins', () => {
    for (const spec of ['1.1.4', '1.0', '~1.0.0', '=1.0.5', 'v1.1.5', '1.1.5', '0.9.0'])
      assert.equal(oldPin('npx', ['-y', 'toolscript-mcp@' + spec]), spec)
    assert.equal(oldPin('cmd', ['/c', 'npx -y toolscript-mcp@1.1.5']), '1.1.5')
    for (const spec of ['1.1.6', '~1.1.0', '1.1.x', '1.2.0', '1.3', '2.0.0', '^1.1.0', '1.1', '1', 'latest', 'next'])
      assert.equal(oldPin('npx', ['toolscript-mcp@' + spec]), undefined, spec)
    assert.equal(oldPin('npx', ['my-toolscript-mcp@1.0.0', 'toolscript-mcp']), undefined)
  })
})

describe('onboard tasks --apply: review findings', () => {
  test('a task that is there under another name is no change, and both runs say so', async () => {
    const w = world()
    const first = await planOf(w)
    assert.equal((await apply(w, 'app-build', first.plan)).code, 0)
    const before = read(w.file)
    put(path.join(w.repo, 'svc', 'App.sln'), '')
    const { text, plan } = await planOf(w)
    assert.match(text, /already a task of this root entry, as "app-build"/u)
    const renamed = /^- (app-[0-9a-f]{6}-build): cwd "\.",/mu.exec(text)![1]!
    const r = await apply(w, renamed, plan)
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /^No change: .*app-build/u)
    assert.equal(read(w.file), before)
  })

  test('the cap holds for the total of the taken tasks, not for each one', async () => {
    const w = world()
    for (let i = 0; i < 20; i++) put(path.join(w.repo, 'S' + i + '.sln'), '')
    const { text, plan } = await planOf(w)
    const names = [...text.matchAll(/^- (\S+-(?:build|test)):/gmu)].map(m => m[1]!)
    assert.ok(names.length > 32, text)
    assert.match(text, /room for only 32 more/u)
    const r = await apply(w, names.slice(0, 33).join(','), plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /at most 32 tasks/u)
    assert.equal(read(w.file), undefined)
  })

  test('a control character from the config or a client file never reaches the output as it is', async () => {
    const w = world()
    put(
      path.join(w.home, '.claude.json'),
      JSON.stringify({
        mcpServers: { '\u001b[2J\nplan: x': { command: 'npx', args: ['toolscript-mcp@1.1.4', '--config', w.file] } },
      }),
    )
    const { plan } = await planOf(w)
    const r = await apply(w, 'build', plan)
    assert.equal(r.code, 2, r.text)
    assert.ok(!r.text.includes('\u001b') && !/^plan: x/mu.test(r.text), JSON.stringify(r.text))
    put(w.file, JSON.stringify({ mcpServers: { 'a\u001b[2J\nplan: x': { command: 'x' } } }))
    const dry = await cli(w, [])
    assert.ok(!dry.text.includes('\u001b') && !/^plan: x/mu.test(dry.text), JSON.stringify(dry.text))
    const nowhere = await cli(w, [], { cwd: path.join(w.base, 'no\u001b[2Jsuch') })
    assert.equal(nowhere.code, 1)
    assert.ok(!nowhere.text.includes('\u001b'), JSON.stringify(nowhere.text))
  })
})

describe('onboard tasks --apply: a second apply, names, the cap and dotnet (criterion 23)', () => {
  test('a second apply changes nothing', async () => {
    const w = world()
    const { plan } = await planOf(w)
    assert.equal((await apply(w, 'build,app-build', plan)).code, 0)
    const before = [read(w.file), fs.statSync(w.file).mtimeMs]
    const r = await apply(w, 'build,app-build', plan)
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /^No change: /u)
    assert.deepEqual([read(w.file), fs.statSync(w.file).mtimeMs], before)
    assert.match((await planOf(w)).text, /already a task of this root entry/u)
  })

  test('another task with the name is refused, never replaced', async () => {
    const w = world()
    config(w, {
      mcpServers: {},
      workspace: { roots: [{ path: slashes(w.repo), tasks: { build: { command: 'dotnet' } } }] },
    })
    const before = read(w.file)
    const { text, plan } = await planOf(w)
    assert.match(text, /apply refuses it: the root entry has another task with this name/u)
    const r = await apply(w, 'build,test', plan)
    assert.equal(r.code, 2, r.text)
    assert.equal(read(w.file), before)
  })

  test('the cap of tasks per entry', async () => {
    const w = world()
    const tasks = Object.fromEntries(Array.from({ length: 31 }, (_, i) => ['t' + i, { command: 'dotnet' }]))
    config(w, { mcpServers: {}, workspace: { roots: [{ path: slashes(w.repo), tasks }] } })
    const before = read(w.file)
    const { text, plan } = await planOf(w)
    assert.match(text, /has 31 of 32 tasks/u)
    assert.match(text, /room for only 1 more/u)
    const r = await apply(w, 'build,test', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /at most 32 tasks/u)
    assert.equal(read(w.file), before)
    assert.equal((await apply(w, 'build', plan)).code, 0)
  })

  test('dotnet that is not on PATH is said in the dry run and refused for its tasks only', async () => {
    const w = world({ dotnet: false })
    const { text, plan } = await planOf(w)
    assert.match(text, /apply refuses it: `dotnet` is not on PATH/u)
    assert.ok(!/--take \S*app-/u.test(text), text)
    const r = await apply(w, 'app-build', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /app-build: `dotnet` is not on PATH/u)
    assert.equal(read(w.file), undefined)
    assert.equal((await apply(w, 'build', plan)).code, 0)
  })
})

describe('onboard tasks --apply: the plan holds what the person was shown', () => {
  /** An entry for the repository, or for the folder that holds it, with the other parts of the section. */
  const section = (w: World, at: string, more: Record<string, unknown> = {}) => ({
    ...base(),
    workspace: { roots: [{ path: slashes(at) }], exclude: ['secret'], ...more },
  })

  test('an entry that the person removed after the dry run is not written again', async () => {
    const w = world()
    config(w, section(w, w.repo))
    const { text, plan } = await planOf(w)
    assert.match(text, /^target: the root entry of this folder/mu)
    fs.mkdirSync(path.join(w.home, 'other'))
    config(w, { ...base(), workspace: { roots: [{ path: slashes(path.join(w.home, 'other')) }] } })
    const before = read(w.file)
    const r = await apply(w, 'build', plan)
    assert.equal(r.code, 2, r.text)
    assert.match(r.text, /the plan is not/u)
    assert.equal(read(w.file), before)
  })

  test('a changed exclude, other root, covering entry or grant is exit 2 and no write', async () => {
    const other = (w: World) => ({ path: slashes(path.join(w.home, 'other')) })
    for (const [from, to] of [
      [(w: World) => section(w, w.repo), (w: World) => section(w, w.repo, { exclude: [] })],
      [(w: World) => section(w, w.repo), (w: World) => section(w, w.repo, { gitignore: false })],
      [(w: World) => section(w, w.repo), (w: World) => section(w, w.repo, { skip: [] })],
      [
        (w: World) => section(w, w.repo),
        (w: World) => section(w, w.repo, { roots: [{ path: slashes(w.repo) }, other(w)] }),
      ],
      [(w: World) => section(w, path.dirname(w.repo)), (w: World) => section(w, w.home)],
      [(w: World) => section(w, path.dirname(w.repo)), (w: World) => ({ ...base(), workspace: { roots: [other(w)] } })],
      [
        (w: World) => section(w, w.repo),
        (w: World) => section(w, w.repo, { roots: [{ path: slashes(w.repo), write: true }] }),
      ],
    ] as const) {
      const w = world()
      fs.mkdirSync(path.join(w.home, 'other'))
      config(w, from(w))
      const { plan } = await planOf(w)
      config(w, to(w))
      const before = read(w.file)
      const r = await apply(w, 'build', plan)
      assert.equal(r.code, 2, r.text + JSON.stringify(to(w)))
      assert.equal(read(w.file), before)
    }
  })

  test('the same plan adds more only to the entry that it made itself', async () => {
    const w = world()
    const { plan } = await planOf(w)
    assert.equal((await apply(w, 'build', plan)).code, 0)
    assert.equal((await apply(w, 'test', plan)).code, 0)
    assert.deepEqual(Object.keys(json(w).workspace.roots[0].tasks), ['build', 'test'])
    const changed = json(w)
    changed.workspace.exclude = ['secret']
    config(w, changed)
    assert.equal((await apply(w, 'app-test', plan)).code, 2)

    const kept = world()
    config(kept, section(kept, kept.repo))
    const old = await planOf(kept)
    assert.equal((await apply(kept, 'build', old.plan)).code, 0)
    const second = await apply(kept, 'test', old.plan)
    assert.equal(second.code, 2, second.text)
  })
})

describe('onboard tasks: a long list and a task that needs a hand', () => {
  test('40 packages: one line for each task, the command near the top, and build and test first', async () => {
    const w = world({ dotnet: false })
    fs.rmSync(path.join(w.repo, 'App.sln'))
    for (let i = 10; i < 50; i++)
      put(
        path.join(w.repo, 'packages', 'p' + i, 'package.json'),
        JSON.stringify({ scripts: { lint: 'x', check: 'x', build: 'x', test: 'x' } }),
      )
    const { text } = await planOf(w)
    const lines = text.split('\n')
    const tasks = lines.filter(l => l.startsWith('- '))
    assert.equal(tasks.length, 162)
    assert.ok(lines.length < tasks.length + 20, String(lines.length))
    assert.equal(lines.filter(l => l.includes('timeoutSeconds')).length, 1)
    const at = lines.findIndex(l => l.includes('--apply'))
    assert.ok(at >= 0 && at < 12 && at < lines.indexOf(tasks[0]!), String(at))
    assert.match(lines.at(-1)!, /^plan: /u)
    const take = / --take (\S+) --plan /u.exec(text)![1]!.split(',')
    assert.equal(take.length, 32)
    assert.ok(
      take.every(name => /(^|-)(build|test)$/u.test(name)),
      take.join(),
    )
    assert.ok(take.includes('build') && take.includes('test'))
  })

  const entryWith = (w: World, tasks: Record<string, unknown>) =>
    config(w, { ...base(), workspace: { roots: [{ path: slashes(w.repo), tasks }] } })
  const dotnet = { command: 'dotnet', args: ['build', 'App.sln'] }

  test('the same command as a task that is no background job: said, with the way to change it', async () => {
    for (const name of ['compile', 'app-build']) {
      const w = world()
      entryWith(w, { [name]: dotnet })
      const before = read(w.file)
      const { text, plan } = await planOf(w)
      const line = text.split('\n').find(l => l.startsWith('- app-build:'))!
      assert.match(line, /without "background": true/u)
      assert.match(line, /add "background": true and "timeoutSeconds": 600/u)
      if (name === 'compile') assert.ok(line.includes('as "compile"'), line)
      const r = await apply(w, 'app-build', plan)
      assert.equal(r.code, 0, r.text)
      assert.match(r.text, /^No change: /u)
      assert.match(r.text, /without "background": true/u)
      assert.equal(read(w.file), before)
    }
  })

  test('a task where only the path of the program differs: said, with the way to replace it', async () => {
    for (const name of ['old-node', 'app-build']) {
      const w = world()
      const old = path.join(w.base, 'old', 'dotnet')
      entryWith(w, { [name]: { ...dotnet, command: old, background: true, timeoutSeconds: 600 } })
      const before = read(w.file)
      const { text, plan } = await planOf(w)
      const line = text.split('\n').find(l => l.startsWith('- app-build:'))!
      assert.match(line, /only the path of the program differs/u)
      assert.ok(line.includes('"' + name + '"'), line)
      const r = await apply(w, 'app-build', plan)
      assert.equal(r.code, 2, r.text)
      assert.match(r.text, /only the path of the program differs/u)
      assert.match(r.text, /run onboard tasks again/u)
      assert.equal(read(w.file), before)
    }
  })

  test('a task whose timeoutSeconds the person raised is there already, a lower one is not', async () => {
    for (const [timeoutSeconds, code] of [
      [3600, 0],
      [60, 2],
    ] as const) {
      const w = world()
      entryWith(w, { 'app-build': { ...dotnet, background: true, timeoutSeconds } })
      const before = read(w.file)
      const { text, plan } = await planOf(w)
      assert.equal(text.includes('already a task of this root entry'), code === 0, text)
      const r = await apply(w, 'app-build', plan)
      assert.equal(r.code, code, r.text)
      assert.equal(read(w.file), before)
    }
  })

  test('the same apply command run twice is no change, also on an entry that was there before', async () => {
    const w = world()
    entryWith(w, {})
    const { plan } = await planOf(w)
    assert.equal((await apply(w, 'build,test', plan)).code, 0)
    const before = read(w.file)
    const again = await apply(w, 'build,test', plan)
    assert.equal(again.code, 0, again.text)
    assert.match(again.text, /^No change: .*build, test\.$/mu)
    assert.equal(read(w.file), before)
    const more = await apply(w, 'build,app-build', plan)
    assert.equal(more.code, 2, more.text)
    assert.match(more.text, /the plan is not/u)
    assert.equal(read(w.file), before)
  })

  test('a policy rule for start_task decides what both runs say about the prompt', async () => {
    const rules = (action: string, match = 'mcp__workspace__start_task') => [{ match, action }]
    for (const [policy, says, offers] of [
      [rules('allow'), /these tasks start with no prompt/u, false],
      [rules('deny'), /A policy rule denies start_task/u, false],
      [rules('allow', '*'), /start_task asks before each start/u, true],
    ] as const) {
      const w = world()
      config(w, { mcpServers: {}, policy })
      const dry = await planOf(w)
      if (!offers) assert.match(dry.text, says)
      else assert.doesNotMatch(dry.text, /no prompt|denies start_task/u)
      const r = await apply(w, 'build', dry.plan)
      assert.equal(r.code, 0, r.text)
      assert.match(r.text, says)
      assert.equal(r.text.includes(' allow --config '), offers, r.text)
    }
  })
})
