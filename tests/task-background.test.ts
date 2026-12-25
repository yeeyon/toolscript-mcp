// Background tasks of the built-in Workspace (issue #384): `start_task` and `read_task` on real temp trees with real
// child processes (tests/task-child.mjs). Order proves each case: a `gate` child ends only when the test writes its file.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { TASK_LIMITS, type TaskConfig } from '../src/core/task.ts'
import { createTaskRunner, type ResolvedTask, type TaskRunner } from '../src/host/workspace/task.ts'
import { open, rm, tempDir, type Rig } from './workspace-rig.ts'

const mac = process.platform === 'darwin'
const CHILD = path.join(import.meta.dirname, 'task-child.mjs')

const task = (name: string, args: readonly string[], over: Partial<TaskConfig> = {}): TaskConfig => ({
  name,
  command: process.execPath,
  args: [CHILD, ...args],
  cwd: [],
  timeoutSeconds: 30,
  env: {},
  ...over,
})

/** A background task, as `parseConfig` gives one. */
const long = (name: string, args: readonly string[], over: Partial<TaskConfig> = {}): TaskConfig =>
  task(name, args, { background: true, timeoutSeconds: 600, ...over })

const folder = (t: TestContext): string => {
  const dir = tempDir()
  t.after(() => rm(dir))
  return dir
}

const rigOf = async (t: TestContext, tasks: readonly TaskConfig[]): Promise<Rig | undefined> => {
  const root = tempDir()
  const opened = await open(root, { tasks: { [root]: tasks } })
  if ('unavailable' in opened) {
    rm(root)
    if (mac) return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(async () => {
    await opened.rig.close()
    rm(root)
  })
  return opened.rig
}

const resolved = (
  dir: string,
  name: string,
  args: readonly string[],
  over: Partial<ResolvedTask> = {},
): ResolvedTask => ({
  name,
  file: process.execPath,
  args: [CHILD, ...args],
  cwd: dir,
  timeoutMs: 600_000,
  env: { ...process.env } as Record<string, string>,
  proveCwd: async () => {},
  background: true,
  ...over,
})

const runnerOf = (
  t: TestContext,
  tasks: readonly ResolvedTask[],
  options: Parameters<typeof createTaskRunner>[1] = {},
) => {
  const runner = createTaskRunner({ valid: tasks, invalid: [] }, options)
  t.after(() => runner.stop())
  return runner
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (check: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (check()) return true
  return check()
}

const signal = (): AbortSignal => new AbortController().signal

/** Reads the run until it is not working. */
const ended = async (runner: TaskRunner, run: string) => {
  assert.ok(await until(() => runner.read(run).status === 'exited'), 'the task did not end')
  return runner.read(run)
}

const file = (dir: string, name: string): string => path.join(dir, name)
const starts = (dir: string, name: string): number[] =>
  fs
    .readFileSync(file(dir, `${name}.starts`), 'utf8')
    .trim()
    .split('\n')
    .map(Number)
const go = (dir: string, name: string): void => fs.writeFileSync(file(dir, `${name}.go`), '')

describe('background tasks: start_task and read_task', () => {
  test('start_task returns while the task runs, then read_task gives working, then the real exit code', async t => {
    const rig = await rigOf(t, [long('zero', ['gate', 'zero', '0']), long('three', ['gate', 'three', '3'])])
    if (rig === undefined) return
    for (const [name, code] of [
      ['zero', 0],
      ['three', 3],
    ] as const) {
      // The gate file does not exist: only a start that does not wait for the task can return.
      const started = await rig.call('start_task', { task: name })
      assert.equal(started.task, name)
      assert.match(started.run, /^[0-9a-f]{32}$/)
      assert.ok(await until(() => fs.existsSync(file(rig.root, `${name}.ready`))))
      let now = await rig.call('read_task', { run: started.run })
      assert.equal(now.status, 'working')
      assert.equal(now.exitCode, null)
      assert.equal(now.timedOut, false)
      go(rig.root, name)
      const deadline = Date.now() + 15_000
      while ((now = await rig.call('read_task', { run: started.run })).status === 'working' && Date.now() < deadline)
        await sleep(25)
      assert.equal(now.status, 'exited')
      assert.equal(now.exitCode, code)
      assert.equal(now.signal, null)
      assert.equal(now.output, 'waiting\ndone\n')
      assert.equal(now.stdoutTruncated, false)
    }
  })

  test('a working read shows the newest output, and the last 2,000 characters only', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 'w', ['gate', 'w', '0', String(5000)])])
    const { run } = await runner.start('w', signal())
    assert.ok(await until(() => runner.read(run).output.endsWith('waiting\n')))
    const now = runner.read(run)
    assert.equal(now.status, 'working')
    assert.equal(now.output.length, TASK_LIMITS.workingChars)
    go(dir, 'w')
    await ended(runner, run)
  })

  test('end stops the tree of one run, and frees the slot', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 't', ['tree', dir])])
    const { run } = await runner.start('t', signal())
    assert.ok(await until(() => fs.existsSync(file(dir, 'ready'))))
    const pids = ['child.pid', 'grand.pid'].map(name => Number(fs.readFileSync(file(dir, name), 'utf8')))
    runner.end('0'.repeat(32))
    assert.deepEqual(pids.map(alive), [true, true])
    runner.end(run)
    assert.ok(await until(() => !pids.some(alive)), 'the tree did not end')
    assert.ok(
      await until(() => {
        try {
          return runner.read(run).status !== 'working'
        } catch {
          return true
        }
      }),
    )
    await runner.start('t', signal())
  })

  test('the time of a background task is its own, not the call limit', async t => {
    const dir = folder(t)
    // With a call limit of 1 s a task of a call ends at once: the helper cap is the limit less 1 s.
    const runner = runnerOf(t, [resolved(dir, 'g', ['gate', 'g', '0'])], { callMs: 1000 })
    const { run } = await runner.start('g', signal())
    assert.ok(await until(() => fs.existsSync(file(dir, 'g.ready'))))
    go(dir, 'g')
    const done = await ended(runner, run)
    assert.equal(done.timedOut, false)
    assert.equal(done.exitCode, 0)
  })

  test('a helper that reports ready and then nothing: the task ends after its limit and the slot is free', async t => {
    const dir = folder(t)
    const script = path.join(
      import.meta.dirname,
      process.platform === 'win32' ? 'task-job-mute.ps1' : 'task-reap-mute.pl',
    )
    const runner = runnerOf(t, [resolved(dir, 'e', ['exit', '0'], { timeoutMs: 500 })], {
      helper: { script },
      startAllowanceMs: 500,
    })
    const { run } = await runner.start('e', signal())
    const done = await ended(runner, run)
    assert.equal(done.timedOut, true)
    assert.equal(done.exitCode, null)
    await runner.start('e', signal())
  })

  test('the busy text names the run, so a lost run can be followed', async t => {
    const dir = folder(t)
    let proved!: () => void
    const proof = new Promise<void>(resolve => (proved = resolve))
    const runner = runnerOf(t, [
      resolved(dir, 'g', ['gate', 'g', '0'], { proveCwd: () => proof }),
      resolved(dir, 'e', ['exit', '0'], { background: false }),
    ])
    const starting = runner.start('g', signal())
    // During the proof there is no run yet.
    await assert.rejects(runner.start('g', signal()), (e: Error) => !/[0-9a-f]{32}/.test(e.message))
    proved()
    const { run } = await starting
    for (const busy of [() => runner.start('g', signal()), async () => runner.run('e', signal())])
      await assert.rejects(busy(), (e: Error) => e.message.startsWith('busy: ') && e.message.includes(run))
    assert.equal(runner.read(run).status, 'working')
    go(dir, 'g')
    await ended(runner, run)
  })

  test('a second start_task and a run_task are busy, and no second process starts', async t => {
    const rig = await rigOf(t, [
      long('a', ['gate', 'a', '0']),
      long('b', ['gate', 'b', '0']),
      task('quick', ['gate', 'quick', '0']),
    ])
    if (rig === undefined) return
    const first = await rig.call('start_task', { task: 'a' })
    assert.match(await rig.fail('start_task', { task: 'b' }), /^busy: .*\ba\b/)
    assert.match(await rig.fail('start_task', { task: 'a' }), /^busy: .*\ba\b/)
    assert.match(await rig.fail('run_task', { task: 'quick' }), /^busy: .*\ba\b/)
    assert.ok(await until(() => fs.existsSync(file(rig.root, 'a.ready'))))
    assert.equal(starts(rig.root, 'a').length, 1)
    assert.equal(fs.existsSync(file(rig.root, 'b.starts')), false)
    assert.equal(fs.existsSync(file(rig.root, 'quick.starts')), false)
    go(rig.root, 'a')
    go(rig.root, 'b')
    const deadline = Date.now() + 15_000
    while ((await rig.call('read_task', { run: first.run })).status === 'working' && Date.now() < deadline)
      await sleep(25)
    assert.equal((await rig.call('start_task', { task: 'b' })).task, 'b')
  })

  test('two starts in one tick: one wins, the other is busy', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 'a', ['gate', 'a', '0']), resolved(dir, 'b', ['gate', 'b', '0'])])
    const both = await Promise.allSettled([runner.start('a', signal()), runner.start('b', signal())])
    assert.deepEqual(
      both.map(r => r.status),
      ['fulfilled', 'rejected'],
    )
  })

  test('start_task is busy while a run_task runs', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [
      resolved(dir, 'fg', ['gate', 'fg', '0'], { background: false, timeoutMs: 30_000 }),
      resolved(dir, 'bg', ['gate', 'bg', '0']),
    ])
    const running = runner.run('fg', signal())
    await assert.rejects(runner.start('bg', signal()), /busy: .*\bfg\b/)
    assert.ok(await until(() => fs.existsSync(file(dir, 'fg.ready'))))
    go(dir, 'fg')
    await running
    assert.equal((await runner.start('bg', signal())).task, 'bg')
  })

  test('each tool refuses the task of the other one', async t => {
    const rig = await rigOf(t, [long('bg', ['exit', '0']), task('fg', ['exit', '0'])])
    if (rig === undefined) return
    assert.match(await rig.fail('run_task', { task: 'bg' }), /^bad-input: .*start_task/)
    assert.match(await rig.fail('start_task', { task: 'fg' }), /^bad-input: .*run_task/)
    assert.match(await rig.fail('start_task', { task: 'nothing' }), /^bad-input: unknown task. The tasks are: bg$/)
    assert.match(await rig.fail('run_task', { task: 'nothing' }), /^bad-input: unknown task. The tasks are: fg$/)
  })

  test('the tools are listed only for the tasks they can run', async t => {
    const names = async (tasks: readonly TaskConfig[]) => {
      const rig = await rigOf(t, tasks)
      if (rig === undefined) return undefined
      return (await rig.client.listTools()).tools.filter(x => /_task$/.test(x.name))
    }
    const both = await names([long('bg', ['exit', '0']), task('fg', ['exit', '0'])])
    if (both === undefined) return
    assert.deepEqual(
      both.map(x => x.name),
      ['run_task', 'start_task', 'read_task'],
    )
    const taskEnum = (x: (typeof both)[number]) => (x.inputSchema.properties as { task: { enum: string[] } }).task.enum
    assert.deepEqual(taskEnum(both[0]!), ['fg'])
    assert.deepEqual(taskEnum(both[1]!), ['bg'])
    const onlyLong = await names([long('bg', ['exit', '0'])])
    assert.deepEqual(
      onlyLong!.map(x => x.name),
      ['start_task', 'read_task'],
    )
    const onlyShort = await names([task('fg', ['exit', '0'])])
    assert.deepEqual(
      onlyShort!.map(x => x.name),
      ['run_task'],
    )
  })

  test('the time limit ends the tree', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 'tree', ['tree', dir])], {
      // The limit fires after the tree is ready, so the order holds on any machine.
      timeLimit: async () => void (await until(() => fs.existsSync(file(dir, 'ready')))),
    })
    const { run } = await runner.start('tree', signal())
    const done = await ended(runner, run)
    assert.equal(done.timedOut, true)
    assert.equal(done.exitCode, null)
    const pids = ['child.pid', 'grand.pid'].map(f => Number(fs.readFileSync(file(dir, f), 'utf8')))
    assert.ok(await until(() => pids.every(p => !alive(p))), `still alive: ${pids.filter(alive)}`)
  })

  test('a cancel of the starting call keeps the task, and a shutdown ends its tree', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 'tree', ['tree', dir])])
    const call = new AbortController()
    const { run } = await runner.start('tree', call.signal)
    call.abort()
    assert.ok(await until(() => fs.existsSync(file(dir, 'ready'))))
    const pids = ['child.pid', 'grand.pid'].map(f => Number(fs.readFileSync(file(dir, f), 'utf8')))
    assert.equal(runner.read(run).status, 'working')
    assert.ok(pids.every(alive))
    await runner.stop()
    assert.ok(await until(() => pids.every(p => !alive(p))), `still alive: ${pids.filter(alive)}`)
    await assert.rejects(runner.start('tree', signal()), /closing/)
  })

  test('a start that is cancelled before the task starts runs nothing', async t => {
    const dir = folder(t)
    const call = new AbortController()
    const runner = runnerOf(t, [
      resolved(dir, 'g', ['gate', 'g', '0'], { proveCwd: async () => call.abort() }),
      resolved(dir, 'h', ['exit', '0']),
    ])
    await assert.rejects(runner.start('g', call.signal), /cancelled/)
    // The slot is free again.
    const { run } = await runner.start('h', signal())
    await ended(runner, run)
    assert.equal(fs.existsSync(file(dir, 'g.starts')), false)
  })

  test('1 MiB on each stream: the caps hold and the flags are set', async t => {
    const rig = await rigOf(t, [long('flood', ['flood', String(1024 * 1024)])])
    if (rig === undefined) return
    const { run } = await rig.call('start_task', { task: 'flood' })
    let now = await rig.call('read_task', { run })
    for (const end = Date.now() + 30_000; now.status === 'working' && Date.now() < end; await sleep(25)) {
      assert.ok(now.output.length <= TASK_LIMITS.workingChars)
      now = await rig.call('read_task', { run })
    }
    assert.equal(now.status, 'exited')
    assert.equal(now.stdoutTruncated, true)
    assert.equal(now.stderrTruncated, true)
    const cap = TASK_LIMITS.headBytes + TASK_LIMITS.tailBytes
    assert.ok(now.output.length > 2 * cap && now.output.length < 2 * cap + 200, String(now.output.length))
  })

  test('an unknown run, and a run of another session, are bad-input', async t => {
    const one = await rigOf(t, [long('e', ['exit', '0'])])
    const two = await rigOf(t, [long('e', ['exit', '0'])])
    if (one === undefined || two === undefined) return
    const { run } = await one.call('start_task', { task: 'e' })
    assert.equal((await one.call('read_task', { run })).task, 'e')
    for (const bad of [run, 'x', '__proto__', '']) assert.match(await two.fail('read_task', { run: bad }), /^bad-input/)
    assert.match(await one.fail('read_task', { run: 'nothing' }), /^bad-input: unknown run/)
    assert.match(await one.fail('read_task', {}), /^bad-input/)
  })

  test('at most 4 finished runs are kept, for 10 minutes', async t => {
    const dir = folder(t)
    let clock = 0
    const runner = runnerOf(t, [resolved(dir, 'e', ['exit', '0'])], { now: () => clock })
    const runs: string[] = []
    for (let i = 0; i < 5; i++) {
      clock += 1
      const { run } = await runner.start('e', signal())
      await ended(runner, run)
      runs.push(run)
    }
    assert.throws(() => runner.read(runs[0]!), /unknown run/)
    for (const run of runs.slice(1)) assert.equal(runner.read(run).status, 'exited')
    clock += 10 * 60_000
    for (const run of runs) assert.throws(() => runner.read(run), /unknown run/)
  })

  test('a task that cannot start is an error of read_task, and the slot is free again', async t => {
    const dir = folder(t)
    const runner = runnerOf(t, [resolved(dir, 'no', [], { file: path.join(dir, 'no-such-program.exe') })], {
      helper: false,
      note: () => {},
    })
    const { run } = await runner.start('no', signal())
    assert.ok(
      await until(() => {
        try {
          return runner.read(run).status !== 'working'
        } catch {
          return true
        }
      }),
    )
    assert.throws(() => runner.read(run), /the task could not start/)
    await runner.start('no', signal())
  })
})

describe('a config with no background task', () => {
  // The fixture is what `tools/list` of the provider gave before the key `background` existed. Keep it intact.
  // Apply the ignore text (#383) and the new read_image entry (#287) to the expected list only.
  const before = JSON.parse(
    fs
      .readFileSync(path.join(import.meta.dirname, 'fixtures', 'workspace-tools-1.1.5.json'), 'utf8')
      .replaceAll('A .gitignore hides', 'A .gitignore or .git/info/exclude hides'),
  ) as Record<'readOnly' | 'write', { name: string }[]>
  const image = {
    name: 'read_image',
    description:
      'Read one image file, such as a screenshot: PNG, JPEG, GIF or WebP, at most 4 MiB, typed by its first bytes. call() returns { value: { path, mimeType, bytes, hash }, attachments: [image] }. readFile(attachments[0].file, "base64") gives a tool its bytes. Return the image to see it.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'The file, relative to the workspace root, with /.' } },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }
  for (const tools of Object.values(before)) tools.splice(tools.findIndex(t => t.name === 'read') + 1, 0, image)

  for (const write of [false, true])
    test(`lists the same bytes (write ${write})`, async t => {
      const root = folder(t)
      const opened = await open(root, { write, tasks: { [root]: [task('test', [])] } })
      if ('unavailable' in opened) {
        if (mac) return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
        assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
      }
      t.after(() => opened.rig.close())
      assert.equal(
        JSON.stringify((await opened.rig.client.listTools()).tools),
        JSON.stringify(before[write ? 'write' : 'readOnly']),
      )
    })
})
