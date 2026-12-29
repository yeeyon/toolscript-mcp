// The cleanup of the saveFile folders on a file system. Every home is a new folder below the temp folder of the OS:
// no test reads the real ~/.toolscript-mcp. The clock and the timers are parameters, so nothing here waits.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { CHECK_MS, FIRST_PASS_MS, FOLDER_ENTRIES_MAX, PASS_REMOVE_MAX, removedLine } from '../src/core/filesclean.ts'
import { SAVE_CAPS } from '../src/core/protocol.ts'
import {
  cleanPass,
  startFilesClean,
  startHeartbeat,
  touchOwn,
  type CleanFs,
  type Timers,
} from '../src/host/filesclean.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.now()

let root = ''
let home = ''
let files = ''
let outside = ''

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-clean-')))
  home = path.join(root, 'home')
  files = path.join(home, '.toolscript-mcp', 'files')
  outside = path.join(root, 'outside')
  assert.ok(home.startsWith(fs.realpathSync(os.tmpdir()) + path.sep), 'the home of a test is a temp folder')
  fs.mkdirSync(files, { recursive: true })
  fs.mkdirSync(outside)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const age = (file: string, ms: number) => fs.utimesSync(file, new Date(NOW - ms), new Date(NOW - ms))
/** A folder with files, each with the age of the folder unless it names its own. */
const folder = (dir: string, ms: number, names: readonly (string | [string, number])[] = ['a', 'b', 'c']) => {
  fs.mkdirSync(dir, { recursive: true })
  for (const entry of names) {
    const [name, own] = typeof entry === 'string' ? [entry, ms] : entry
    fs.writeFileSync(path.join(dir, name), name)
    age(path.join(dir, name), own)
  }
  age(dir, ms)
  return dir
}
const link = (target: string, at: string) => fs.symlinkSync(target, at, 'junction')

/** Every path below the temp root with its kind. A link is listed and never entered. */
const tree = (dir = root, prefix = ''): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(d => {
      const rel = prefix + d.name
      if (d.isSymbolicLink()) return [`${rel} ->`]
      return d.isDirectory() ? [`${rel}/`, ...tree(path.join(dir, d.name), `${rel}/`)] : [rel]
    })
    .sort()

const pass = (io: Partial<CleanFs> = {}, own = path.join(files, id(999))) =>
  cleanPass({ folder: files, own, now: () => NOW, mono: () => 0, fs: { ...fs.promises, ...io } })

/** The tree with nothing below `files` removed but the named folders. */
const without = (before: string[], ...names: string[]) =>
  before.filter(line => !names.some(n => line.startsWith(`home/.toolscript-mcp/files/${n}/`)))

describe('files clean, the pass', () => {
  test('a folder of 8 days goes; one of 6 days and one with a new file stay', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    folder(path.join(files, id(2)), 6 * DAY)
    folder(path.join(files, id(3)), 8 * DAY, ['a', ['new', HOUR]])
    const before = tree()
    assert.equal(await pass(), 1)
    assert.deepEqual(tree(), without(before, id(1)))
  })

  test('another name and a file in files stay', async () => {
    for (const name of ['notes', 'ABCDEF00-0000-4000-8000-000000000001', `${id(1)}.bak`])
      folder(path.join(files, name), 8 * DAY)
    for (const name of ['export.csv', id(2)]) {
      fs.writeFileSync(path.join(files, name), 'x')
      age(path.join(files, name), 8 * DAY)
    }
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('a link named as a session folder stays, and so does its target', async () => {
    link(folder(path.join(outside, 'target'), 8 * DAY), path.join(files, id(1)))
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('a folder with a subfolder or a link stays whole', async () => {
    const sub = folder(path.join(files, id(1)), 8 * DAY)
    folder(path.join(sub, 'inner'), 8 * DAY)
    age(sub, 8 * DAY)
    const linked = folder(path.join(files, id(2)), 8 * DAY)
    folder(path.join(outside, 'far'), 8 * DAY)
    try {
      fs.symlinkSync(path.join(outside, 'far', 'a'), path.join(linked, 'to-file'), 'file')
    } catch {
      // Windows with no right to make a file link: a junction is the link that a user can make.
      link(path.join(outside, 'far'), path.join(linked, 'to-folder'))
    }
    // The new link made the folder new: the old time comes back.
    age(linked, 8 * DAY)
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('an empty folder goes, and the own folder stays', async () => {
    folder(path.join(files, id(1)), 8 * DAY, [])
    folder(path.join(files, id(999)), 8 * DAY)
    const before = tree()
    assert.equal(await pass(), 1)
    assert.deepEqual(tree(), without(before, id(1)))
  })

  test('no files folder: nothing is made', async () => {
    fs.rmSync(files, { recursive: true })
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('files is a link: nothing happens', async () => {
    fs.rmSync(files, { recursive: true })
    folder(path.join(outside, 'far', id(1)), 8 * DAY)
    link(path.join(outside, 'far'), files)
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('a file that cannot be removed keeps itself and its folder', async () => {
    folder(path.join(files, id(1)), 8 * DAY, ['held'])
    folder(path.join(files, id(2)), 8 * DAY)
    const before = tree()
    const removed = await pass({
      unlink: async file => {
        if (String(file).endsWith('held')) throw Object.assign(new Error('held'), { code: 'EPERM' })
        await fs.promises.unlink(file)
      },
    })
    assert.equal(removed, 1)
    assert.deepEqual(tree(), without(before, id(2)))
  })

  test('two passes at once end as one', async () => {
    for (let n = 1; n <= 20; n++) folder(path.join(files, id(n)), 8 * DAY)
    const [a, b] = await Promise.all([pass(), pass()])
    // Windows can report two successful rmdir calls for one folder, so the counts may add up to more.
    assert.ok(a + b >= 20, `${a} + ${b}`)
    assert.deepEqual(fs.readdirSync(files), [])
  })

  test('one pass removes at most 100 folders', async () => {
    for (let n = 1; n <= 150; n++) folder(path.join(files, id(n)), 8 * DAY, ['a'])
    assert.equal(await pass(), PASS_REMOVE_MAX)
    assert.equal(fs.readdirSync(files).length, 50)
    assert.equal(await pass(), 50)
    assert.deepEqual(fs.readdirSync(files), [])
  })

  test('a file from after now keeps its folder', async () => {
    folder(path.join(files, id(1)), 8 * DAY, ['a', ['ahead', -DAY]])
    const before = tree()
    assert.equal(await pass(), 0)
    assert.deepEqual(tree(), before)
  })

  test('a folder with more entries than the limit stays whole, and a full session folder is below it', async () => {
    assert.ok(FOLDER_ENTRIES_MAX > SAVE_CAPS.names)
    const dir = folder(path.join(files, id(1)), 8 * DAY)
    const before = tree()
    // The entries are a fake listing: so many real files take minutes to write on Windows.
    let left = FOLDER_ENTRIES_MAX + 1
    const opendir = (async (target: string) =>
      target === dir
        ? { read: async () => (left-- > 0 ? { name: 'a', isSymbolicLink: () => false } : null), close: async () => {} }
        : fs.promises.opendir(target)) as CleanFs['opendir']
    assert.equal(await pass({ opendir }), 0)
    assert.deepEqual(tree(), before)
  })
})

/** A listing that calls the named entries links, as Windows does for a junction that lstat calls a folder. */
const linkNamed = (...names: string[]) =>
  (async (dir: string) => {
    const real = await fs.promises.opendir(dir)
    return {
      close: () => real.close(),
      read: async () => {
        const entry = await real.read()
        return entry && { name: entry.name, isSymbolicLink: () => names.includes(entry.name) }
      },
    }
  }) as CleanFs['opendir']

describe('files clean, a sleep or a link that lstat does not show', () => {
  test('a clock that jumps 8 days inside a call: a live folder stays and nothing more is removed', async () => {
    for (let at = 0, jumped = true; jumped; at++) {
      fs.rmSync(files, { recursive: true })
      folder(path.join(files, id(1)), 8 * DAY)
      const live = folder(path.join(files, id(2)), 3 * HOUR)
      folder(path.join(files, id(3)), 8 * DAY)
      let calls = 0
      let slept = 0
      let late = 0
      const step = () => {
        if (calls++ === at) slept = 8 * DAY
      }
      const removed = await cleanPass({
        folder: files,
        own: path.join(files, id(999)),
        now: () => NOW + slept,
        mono: () => slept,
        fs: {
          ...fs.promises,
          lstat: (async (file: string) => (step(), fs.promises.lstat(file))) as CleanFs['lstat'],
          opendir: (async (dir: string) => {
            step()
            const real = await fs.promises.opendir(dir)
            return { close: () => real.close(), read: async () => (step(), real.read()) }
          }) as CleanFs['opendir'],
          unlink: async file => {
            if (slept > 0) late++
            await fs.promises.unlink(file)
          },
        },
      })
      jumped = slept > 0
      assert.deepEqual(fs.readdirSync(live).sort(), ['a', 'b', 'c'], `a jump at call ${at}`)
      assert.equal(late, 0, `a jump at call ${at} removed ${late} files after it, ${removed} folders`)
    }
  })

  test('a name that the listing calls a link is never entered', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    folder(path.join(files, id(2)), 8 * DAY, ['a', 'inner'])
    const before = tree()
    assert.equal(await pass({ opendir: linkNamed(id(1), 'inner') }), 0)
    assert.deepEqual(tree(), before)
  })

  test('a files that the listing calls a link is left alone', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    const before = tree()
    assert.equal(await pass({ opendir: linkNamed('files') }), 0)
    assert.deepEqual(tree(), before)
  })

  test(
    'a junction to a volume path stays, and so does what it points to',
    { skip: process.platform !== 'win32' },
    async () => {
      const volume = execFileSync('mountvol', [path.parse(root).root, '/L'], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim()
      const junction = (target: string, at: string) => fs.symlinkSync(volume + target.slice(3), at, 'junction')
      const far = folder(path.join(outside, 'far'), 8 * DAY)
      folder(path.join(outside, 'all', id(5)), 8 * DAY)
      junction(far, path.join(files, id(1)))
      const holder = folder(path.join(files, id(2)), 8 * DAY)
      junction(far, path.join(holder, 'to-volume'))
      age(holder, 8 * DAY)
      assert.equal(fs.lstatSync(path.join(files, id(1))).isDirectory(), true, 'lstat calls this junction a folder')
      const before = tree()
      assert.equal(await pass(), 0)
      assert.deepEqual(tree(), before)
      fs.rmSync(files, { recursive: true })
      junction(path.join(outside, 'all'), files)
      const again = tree()
      assert.equal(await pass(), 0)
      assert.deepEqual(tree(), again)
    },
  )

  test('a folder that is not old by its own time is not listed', async () => {
    const recent = folder(path.join(files, id(1)), HOUR)
    const listed: string[] = []
    const opendir = (async (dir: string) => (listed.push(dir), fs.promises.opendir(dir))) as CleanFs['opendir']
    assert.equal(await pass({ opendir }), 0)
    assert.ok(!listed.includes(recent), String(listed))
  })
})

describe('files clean, the sign of life', () => {
  const touch = () => touchOwn(path.join(files, id(1)), () => NOW, fs.promises)
  const ageOf = () => NOW - fs.statSync(path.join(files, id(1))).mtimeMs

  test('a folder last touched 7 hours ago gets a new time, one of 1 hour does not', async () => {
    folder(path.join(files, id(1)), 7 * HOUR)
    await touch()
    assert.ok(Math.abs(ageOf()) < 1000)
    age(path.join(files, id(1)), HOUR)
    await touch()
    assert.ok(Math.abs(ageOf() - HOUR) < 1000)
  })

  test('no folder: nothing is made', async () => {
    const before = tree()
    await touch()
    assert.deepEqual(tree(), before)
  })

  test('no touch starts while the last one is in flight', async () => {
    let runs: (() => void) | undefined
    let lstats = 0
    let release = () => {}
    const timers: Timers = {
      setTimeout: () => assert.fail('the heartbeat arms no timeout'),
      setInterval: run => ((runs = run), { unref: () => {} }),
      clearTimeout: () => {},
      clearInterval: () => {},
    }
    const lstat = (() => {
      lstats++
      return new Promise((_, reject) => (release = () => reject(new Error('gone'))))
    }) as CleanFs['lstat']
    startHeartbeat({ own: path.join(files, id(1)), timers, fs: { ...fs.promises, lstat } })
    runs!()
    runs!()
    assert.equal(lstats, 1)
    release()
    await new Promise(resolve => setImmediate(resolve))
    runs!()
    assert.equal(lstats, 2)
    release()
  })

  test('a link is not touched', async () => {
    const target = folder(path.join(outside, 'target'), 8 * DAY)
    link(target, path.join(files, id(1)))
    await touch()
    assert.ok(NOW - fs.statSync(target).mtimeMs > 7 * DAY)
  })
})

describe('files clean, the timers', () => {
  type Timer = { run: () => void; ms: number; live: boolean; unrefed: boolean }
  const rig = (env: Record<string, string> = {}) => {
    const clock = { wall: NOW, mono: 0 }
    const armed: Timer[] = []
    const calls: string[] = []
    const lines: string[] = []
    const arm = (run: () => void, ms: number) => {
      const timer = { run, ms, live: true, unrefed: false }
      armed.push(timer)
      return { timer, unref: () => void (timer.unrefed = true) }
    }
    const stopTimer = (h: unknown) => void ((h as { timer: Timer }).timer.live = false)
    const timers: Timers = { setTimeout: arm, clearTimeout: stopTimer, setInterval: arm, clearInterval: stopTimer }
    const spied = Object.fromEntries(
      (['lstat', 'opendir', 'unlink', 'rmdir', 'utimes'] as const).map(name => [
        name,
        (...args: never[]) => {
          calls.push(name)
          return (fs.promises[name] as (...a: never[]) => Promise<unknown>)(...args)
        },
      ]),
    ) as unknown as CleanFs
    const cleaner = startFilesClean({
      home,
      own: path.join(files, id(999)),
      env,
      log: line => lines.push(line),
      fs: spied,
      now: () => clock.wall,
      mono: () => clock.mono,
      timers,
    })
    const advance = (ms: number) => {
      clock.wall += ms
      clock.mono += ms
    }
    const passTimers = () => armed.filter(t => t.live && t.ms === FIRST_PASS_MS)
    return { clock, armed, calls, lines, cleaner, advance, passTimers }
  }
  const done = () => new Promise<void>(resolve => setImmediate(resolve))
  const settle = async (r: ReturnType<typeof rig>) => {
    await r.cleaner.idle()
    await done()
  }

  test('no fs call before the timer of 20 minutes, then one pass and one line', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    const r = rig()
    assert.equal(FIRST_PASS_MS, 20 * 60_000)
    assert.deepEqual(r.calls, [])
    assert.ok(r.armed.every(t => t.unrefed))
    const [first] = r.passTimers()
    r.advance(FIRST_PASS_MS)
    first!.run()
    await settle(r)
    assert.deepEqual(r.lines, [removedLine(1)])
    assert.deepEqual(fs.readdirSync(files), [])
  })

  test('TOOLSCRIPT_FILES_KEEP=1 arms no pass and keeps the sign of life', () => {
    const r = rig({ TOOLSCRIPT_FILES_KEEP: '1' })
    assert.deepEqual(r.passTimers(), [])
    assert.equal(r.armed.filter(t => t.live && t.ms === CHECK_MS).length, 1)
  })

  test('the clocks 2 hours apart: nothing is removed', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    const r = rig()
    const [first] = r.passTimers()
    r.advance(FIRST_PASS_MS)
    r.clock.mono -= 2 * HOUR
    first!.run()
    await settle(r)
    assert.deepEqual(r.calls, [])
    assert.equal(fs.readdirSync(files).length, 1)
  })

  test('a timer that slept waits 20 more minutes, so a live session touches first', async () => {
    folder(path.join(files, id(1)), 8 * DAY)
    const r = rig()
    const [first] = r.passTimers()
    // Windows: the monotonic clock runs in a sleep, so both clocks agree and the timer fires at the wake.
    r.advance(8 * DAY)
    first!.run()
    await settle(r)
    assert.deepEqual(r.calls, [])
    const again = r.passTimers().at(-1)!
    assert.notEqual(again, first)
    assert.equal(again.unrefed, true)
  })

  test('stop clears every timer', () => {
    const r = rig()
    r.cleaner.stop()
    assert.deepEqual(
      r.armed.filter(t => t.live),
      [],
    )
  })
})
