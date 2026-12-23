// `toolscript-mcp onboard tasks` (issue #384, criteria 15 to 18), on fixtures in a temp folder. It runs no command.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { parseConfig } from '../src/core/config.ts'
import { TASK_NAME } from '../src/core/task.ts'
import { chooseTasks, ONBOARD_TASKS_USAGE, taskLines, type Input, type Npm } from '../src/core/onboardtasks.ts'
import { detectLines, scan } from '../src/host/onboardtasks.ts'
import { runOnboard } from '../src/host/onboard.ts'

const folders: string[] = []
after(() => {
  for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true })
})

const temp = (files: Record<string, string> = {}): string => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-tasks-')))
  folders.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  return dir
}
const pkg = (scripts: Record<string, unknown>) => JSON.stringify({ scripts })

/** Every path below `dir` with its bytes and time of change. */
const snapshot = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .sort()
    .map(name => {
      const stat = fs.lstatSync(path.join(dir, name))
      return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(path.join(dir, name), 'base64') : ''].join(' ')
    })

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const NODE = 'C:\\Program Files\\nodejs\\node.exe'
const CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
const WIN_NPM: Npm = { command: NODE, args: [CLI] }
const POSIX_NPM: Npm = { command: 'npm', args: [] }
const input = (name: string, text: string, folder: string[] = []): Input => ({ folder, name, text })
const choose = (inputs: Input[], npm = POSIX_NPM, platform = 'linux') => chooseTasks(inputs, npm, platform, digest)

// One home for every run: the plan hash holds the path of the config.
let ownHome: string | undefined
const run = async (root: string, extra: { platform?: string; execPath?: string; now?: () => number } = {}) => {
  const home = (ownHome ??= temp())
  const o = { root, platform: 'linux', execPath: process.execPath, now: Date.now, env: {}, home, ...extra }
  return (await detectLines({ ...o, file: path.join(home, 'config.json') }, { kind: 'npx' } as never)).join('\n')
}
const planOf = (text: string) => /^plan: ([0-9a-f]{16})$/mu.exec(text)![1]!

const monorepo = () =>
  temp({
    'package.json': pkg({ build: "node -e \"require('fs').writeFileSync('ran','')\"", test: 'node --test' }),
    'packages/app/package.json': pkg({ lint: 'eslint .', start: 'node .' }),
    'My Gateway.sln': 'Microsoft Visual Studio Solution File\n',
    'svc/Api.slnx': '<Solution />\n',
  })

describe('onboard tasks: a fixture monorepo (criteria 15 and 16)', () => {
  test('prints each candidate with name, cwd and exact command, and writes nothing', async () => {
    const root = monorepo()
    const before = snapshot(root)
    const text = await run(root)
    assert.deepEqual(snapshot(root), before)
    assert.ok(text.includes('tasks found: 7'), text)
    for (const [name, cwd, command] of [
      ['build', '.', '["npm", "run", "build"]'],
      ['test', '.', '["npm", "run", "test"]'],
      ['packages-app-lint', 'packages/app', '["npm", "run", "lint"]'],
      ['my-gateway-build', '.', '["dotnet", "build", "My Gateway.sln"]'],
      ['my-gateway-test', '.', '["dotnet", "test", "My Gateway.sln"]'],
      ['api-build', 'svc', '["dotnet", "build", "Api.slnx"]'],
      ['api-test', 'svc', '["dotnet", "test", "Api.slnx"]'],
    ]) {
      const block = `- ${name}\n    cwd: "${cwd}"\n    command: ${command}\n`
      assert.ok(text.includes(block), block + '\n---\n' + text)
    }
    assert.ok(text.includes('script test: "node --test"'))
    assert.ok(text.includes('"background": true, "timeoutSeconds": 600'))
    assert.ok(!text.includes('start'), 'a script outside the five names was shown')
  })

  test('only build, test, typecheck, lint and check, with their pre and post bodies', () => {
    const scripts = Object.fromEntries(
      ['build', 'test', 'typecheck', 'lint', 'check', 'start', 'deploy', 'test:unit', 'Build', 'pretest'].map(n => [
        n,
        n,
      ]),
    )
    const found = choose([input('package.json', pkg(scripts))])
    assert.deepEqual(
      found.candidates.map(c => c.name),
      ['build', 'test', 'typecheck', 'lint', 'check'],
    )
    assert.deepEqual(found.candidates[1]!.scripts, [
      ['pretest', 'pretest'],
      ['test', 'test'],
    ])
  })

  test('each candidate is a task that the config takes, and the names are unique', () => {
    const long = 'a-very-long-folder-name-for-a-service'
    const found = choose([
      input('package.json', pkg({ build: 'x' })),
      input('package.json', pkg({ build: 'x' }), ['a', 'b']),
      input('package.json', pkg({ build: 'x' }), ['a-b']),
      input('package.json', pkg({ build: 'x' }), [long]),
      input('package.json', pkg({ build: 'x' }), ['ünï']),
      input('App.sln', ''),
      input('App.slnx', ''),
    ])
    const names = found.candidates.map(c => c.name)
    assert.equal(names.length, 9)
    assert.equal(new Set(names).size, 9, names.join())
    assert.ok(names.includes('build'), 'the root keeps its plain name')
    for (const name of names) assert.match(name, TASK_NAME)
    const tasks = Object.fromEntries(
      found.candidates.map(c => [c.name, { command: c.command, args: c.args, cwd: c.cwd }]),
    )
    const config = { mcpServers: {}, workspace: { roots: [{ path: '/repo', tasks }] } }
    const parsed = parseConfig(JSON.stringify(config), {}, '/usr/bin/node', 'linux')
    assert.ok(parsed.ok, JSON.stringify(parsed))
    assert.equal(parsed.config.workspace?.roots[0]?.tasks?.length, 9)
  })

  test('a name that the config would read as a variable is not proposed', () => {
    const found = choose([input('${HOME}.sln', '')])
    assert.deepEqual(found.candidates, [])
    assert.equal(found.skipped.length, 2)
  })

  test('a solution name that starts with - or @ is not proposed', () => {
    for (const name of ['-p.sln', '@file.slnx']) assert.deepEqual(choose([input(name, '')]).candidates, [])
  })
})

describe('onboard tasks: npm on each system (criterion 17)', () => {
  test('Windows: node runs npm-cli.js, and a solution path with blanks is one argument', () => {
    const found = choose(
      [input('package.json', pkg({ test: 'x' })), input('My Big App.sln', '', ['dir with blanks'])],
      WIN_NPM,
      'win32',
    )
    assert.deepEqual(
      found.candidates.map(c => [c.cwd, c.command, ...c.args]),
      [
        ['.', NODE, CLI, 'run', 'test'],
        ['dir with blanks', 'dotnet', 'build', 'My Big App.sln'],
        ['dir with blanks', 'dotnet', 'test', 'My Big App.sln'],
      ],
    )
  })

  test('Windows finds npm-cli.js beside node.exe, and says why when it is not there', async () => {
    const root = temp({ 'package.json': pkg({ test: 'x' }) })
    const without = await run(root, { platform: 'win32', execPath: path.join(temp(), 'node.exe') })
    assert.ok(without.includes('tasks found: 0'), without)
    assert.equal(without.split('\n').filter(l => l.includes('npm-cli.js')).length, 1)
  })

  // The config takes a command of Windows only with a drive letter, so this runs where temp folders have one.
  test(
    'Windows names the real folder of node, not the link that started it',
    { skip: process.platform !== 'win32' },
    async () => {
      const root = temp({ 'package.json': pkg({ test: 'x' }) })
      const node = temp({ 'node.exe': '', 'node_modules/npm/bin/npm-cli.js': '' })
      const link = path.join(temp(), 'shell')
      fs.symlinkSync(node, link, 'junction')
      const found = await run(root, { platform: 'win32', execPath: path.join(link, 'node.exe') })
      const command = [path.join(node, 'node.exe'), path.join(node, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      assert.ok(found.includes(`command: [${command.map(w => JSON.stringify(w)).join(', ')}, "run", "test"]`), found)
    },
  )

  for (const lock of ['pnpm-lock.yaml', 'yarn.lock'])
    test(`${lock} in the folder or above it: not proposed, one line says why`, async () => {
      const root = temp({ 'a/b/package.json': pkg({ build: 'x', test: 'y' }), [lock]: '' })
      for (const start of [root, path.join(root, 'a')]) {
        if (start !== root) fs.mkdirSync(path.join(root, '.git'))
        const text = await run(start)
        assert.ok(text.includes('tasks found: 0'), text)
        assert.equal(text.split('\n').filter(l => l.includes(lock)).length, 1, text)
      }
    })

  test('a lockfile above the start folder does not count outside a git repository', async () => {
    const root = temp({ 'a/package.json': pkg({ build: 'x' }), 'yarn.lock': '' })
    assert.ok((await run(path.join(root, 'a'))).includes('tasks found: 1'))
  })
})

describe('onboard tasks: hostile input and bounds (criterion 18)', () => {
  test('a script name outside the rule is never proposed or printed', async () => {
    const root = temp({ 'package.json': pkg({ 'test; rm -rf /': 'x', ['b'.repeat(65)]: 'x', 'build\n': 'x' }) })
    const text = await run(root)
    assert.ok(text.includes('tasks found: 0') && !text.includes('rm -rf'), text)
  })

  test('a script body is printed escaped and capped at 200 characters', async () => {
    const body = 'a\u001b[2J\u007f\u009b\u202e\u2028\u{e0001}\r\n' + 'b'.repeat(500)
    const text = await run(temp({ 'package.json': pkg({ build: body }) }))
    assert.doesNotMatch(text.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    assert.ok(text.includes('\\u001b') && text.includes('\\u202e') && text.includes('\\udb40\\udc01'), text)
    const line = text.split('\n').find(l => l.includes('script build: '))!
    assert.equal(line.slice(line.indexOf('"')).length, 200)
  })

  test('a folder name with a control character is escaped in every line', () => {
    const lines = taskLines('/r\u0007', choose([input('package.json', 'no', ['x\u001b'])]), [], '0')
    assert.doesNotMatch(lines.join(''), /\p{Cc}/u)
  })

  test('a package.json of 5 MiB is skipped, and so is one that is not JSON', async () => {
    const root = temp({ 'package.json': pkg({ build: 'x'.repeat(5 * 1024 * 1024) }), 'b/package.json': '{' })
    const text = await run(root)
    assert.ok(text.includes('tasks found: 0'), text)
    assert.ok(text.includes('- "package.json": it is over 1048576 bytes'), text)
    assert.ok(text.includes('- "b/package.json": it is not valid JSON'), text)
  })

  test('a link is not followed', async () => {
    const outside = temp({ 'package.json': pkg({ build: 'x' }) })
    const root = temp()
    // A junction needs no right on Windows. Elsewhere the type is ignored.
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction')
    const text = await run(root)
    assert.ok(text.includes('tasks found: 0'), text)
    assert.ok(text.includes('- "linked": it is a link'), text)
  })

  test('depth 3 is read, depth 4 and node_modules and dot folders are not', () => {
    const one = pkg({ build: 'x' })
    const root = temp({
      'a/b/c/package.json': one,
      'a/b/c/d/package.json': one,
      'node_modules/m/package.json': one,
      '.worktrees/w/package.json': one,
    })
    assert.deepEqual(
      scan(root, Date.now).inputs.map(i => i.folder.join('/')),
      ['a/b/c'],
    )
  })

  test('50 files at most, the folders nearest the start first', () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`p${i}/package.json`, pkg({})]))
    const root = temp({ ...files, 'package.json': pkg({}) })
    const { inputs, stopped } = scan(root, Date.now)
    assert.equal(inputs.length, 50)
    assert.deepEqual(inputs[0]!.folder, [])
    assert.match(stopped.join(), /after 50 files/u)
  })

  test('the scan stops after 2 s and says so', async () => {
    const root = temp({ 'package.json': pkg({ build: 'x' }) })
    let time = 0
    const text = await run(root, { now: () => (time += 2001) })
    assert.ok(text.includes('the scan stopped after 2 s'), text)
  })
})

describe('onboard tasks: the plan hash and the command line', () => {
  test('the same files give the same hash, and a changed input or a new candidate another one', async () => {
    const root = monorepo()
    const first = planOf(await run(root))
    assert.equal(planOf(await run(root)), first)
    const seen = new Set([first])
    const write = async (name: string, text: string) => {
      fs.writeFileSync(path.join(root, name), text)
      seen.add(planOf(await run(root)))
    }
    await write('My Gateway.sln', 'changed')
    await write('packages/app/package.json', pkg({ lint: 'eslint src', start: 'node .' }))
    await write('yarn.lock', '')
    await write('svc/Other.sln', '')
    assert.equal(seen.size, 5)
  })

  test('any other argument is exit 2, --help is exit 0', async () => {
    const printed: string[] = []
    const io = {
      env: {},
      platform: process.platform,
      home: temp(),
      version: '0',
      launch: { kind: 'node' } as never,
      print: (text: string) => void printed.push(text),
    }
    for (const args of [['--apply'], ['--take', 'x'], ['--plan', 'x'], ['--server', 'x'], ['x']])
      assert.equal(await runOnboard(['tasks', ...args], io), 2, args.join(' '))
    assert.equal(await runOnboard(['tasks', '--help'], io), 0)
    assert.equal(printed.at(-1), ONBOARD_TASKS_USAGE)
  })
})
