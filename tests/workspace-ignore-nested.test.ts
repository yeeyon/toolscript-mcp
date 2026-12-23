// `.gitignore` files below the root (issue #332, decision 064), on real temp trees: git's precedence, the counted calls,
// and the rules that stay: discovery only, an exclusion first, `"gitignore": false` turns all off.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { LIMITS } from '../src/core/workspace.ts'
import { open, rm, tempDir, trySymlink, write, type Rig, type RigOptions } from './workspace-rig.ts'

const tree = (t: TestContext): string => {
  const root = tempDir()
  t.after(() => rm(root))
  return root
}

const rigOf = async (t: TestContext, root: string, options: RigOptions = {}): Promise<Rig | undefined> => {
  const opened = await open(root, options)
  if ('unavailable' in opened) {
    if (process.platform === 'darwin') return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(() => opened.rig.close())
  return opened.rig
}

const paths = async (rig: Rig, args: Record<string, unknown> = {}): Promise<string[]> =>
  ((await rig.call('list', { depth: 8, ...args })).entries as { path: string }[]).map(e => e.path)

const found = async (rig: Rig, args: Record<string, unknown> = {}): Promise<string[]> => [
  ...new Set(((await rig.call('search', { query: 'needle', ...args })).matches as { path: string }[]).map(m => m.path)),
]

type Counts = { open: number; realpath: number; lstat: number; readdir: number }
type Counted = { method: string; counts: Counts; shown: string[] }

/** The lookups that one call makes, after a first call that pays the one-time costs of a rig, and what the call shows. */
const counted = async (
  t: TestContext,
  root: string,
  tool: 'list' | 'search',
  args: Record<string, unknown>,
  options: RigOptions = {},
): Promise<Counted | undefined> => {
  const n: Counts = { open: 0, realpath: 0, lstat: 0, readdir: 0 }
  let on = false
  const rig = await rigOf(t, root, { ...options, hook: lookup => void (on && n[lookup]++) })
  if (rig === undefined) return undefined
  await rig.call(tool, args)
  on = true
  const shown = tool === 'list' ? await paths(rig, args) : await found(rig, args)
  on = false
  return { method: rig.bound.method, counts: n, shown }
}

const minus = (a: Counts, b: Counts): Counts => ({
  open: a.open - b.open,
  realpath: a.realpath - b.realpath,
  lstat: a.lstat - b.lstat,
  readdir: a.readdir - b.readdir,
})

const REPO = ['bin/', 'obj/', '*.log', '!keep.log'].join('\n')

const TWO_REPOS: Record<string, string> = {
  'repoA/.gitignore': REPO,
  'repoA/a.log': 'needle',
  'repoA/src/a.txt': 'needle',
  'repoA/src/x.log': 'needle',
  'repoA/src/keep.log': 'needle',
  'repoA/bin/Debug/a.txt': 'needle',
  'repoA/obj/b.txt': 'needle',
  'repoB/.gitignore': `${REPO}\r\n`,
  'repoB/b.log': 'needle',
  'repoB/lib/b.txt': 'needle',
  'repoB/lib/y.log': 'needle',
  'repoB/lib/keep.log': 'needle',
  'repoB/obj/Release/c.txt': 'needle',
  'repoB/bin/d.txt': 'needle',
}

const ROOT_ONLY: Record<string, string> = {
  '.gitignore': '*.log',
  'a.txt': 'needle',
  'x.log': 'needle',
  'one/b.txt': 'needle',
  'one/two/c.txt': 'needle',
  'one/two/z.log': 'needle',
  'one/two/three/d.txt': 'needle',
}

const ROWS = [
  ['list', { depth: 8 }],
  ['search', { query: 'needle' }],
  ['list', { depth: 8, path: 'one' }],
  ['search', { query: 'needle', path: 'one' }],
  ['list', { depth: 8, path: 'one/two' }],
  ['search', { query: 'needle', path: 'one/two' }],
] as const

const rowKey = (tool: string, args: object): string => `${tool} ${JSON.stringify(args)}`

/** What each call of ROWS shows on the tree ROOT_ONLY: the same on every system. */
const SHOWN: Record<string, string[]> = {
  [rowKey(...ROWS[0])]: [
    '.gitignore',
    'a.txt',
    'one',
    'one/b.txt',
    'one/two',
    'one/two/c.txt',
    'one/two/three',
    'one/two/three/d.txt',
  ],
  [rowKey(...ROWS[1])]: ['a.txt', 'one/b.txt', 'one/two/c.txt', 'one/two/three/d.txt'],
  [rowKey(...ROWS[2])]: ['one/b.txt', 'one/two', 'one/two/c.txt', 'one/two/three', 'one/two/three/d.txt'],
  [rowKey(...ROWS[3])]: ['one/b.txt', 'one/two/c.txt', 'one/two/three/d.txt'],
  [rowKey(...ROWS[4])]: ['one/two/c.txt', 'one/two/three', 'one/two/three/d.txt'],
  [rowKey(...ROWS[5])]: ['one/two/c.txt', 'one/two/three/d.txt'],
}

/** One folder read for each folder that is entered, on every system. */
const READDIR: Record<string, number> = {
  [rowKey(...ROWS[0])]: 4,
  [rowKey(...ROWS[1])]: 4,
  [rowKey(...ROWS[2])]: 3,
  [rowKey(...ROWS[3])]: 3,
  [rowKey(...ROWS[4])]: 2,
  [rowKey(...ROWS[5])]: 2,
}

/**
 * The counted calls of ROWS on ROOT_ONLY, by the method that confines the system ('realpath': Windows, 'proc': Linux).
 * Taken by running this test: Windows on the laptop, Linux in Docker with --cpus 1 (node 22), one run each. Main
 * (1436fe7) gives the same numbers for the first four rows on both. The last two rows look up the `.gitignore` of the
 * folder between the root and the `path` (the deviation of rule 31 of the bar). On Windows that is one failed open and
 * one lstat more: main gives open 3, realpath 6, lstat 21 and open 5, realpath 10, lstat 16. On Linux it is two opens
 * more, because the lookup reopens the folders above it: main gives open 4 and open 6, the rest equal.
 * macOS ('nofollow-any') has no pin: its rows assert what does not depend on the method, here and in the next test.
 */
const PINNED: Record<string, Record<string, Counts>> = {
  realpath: {
    [rowKey(...ROWS[0])]: { open: 5, realpath: 10, lstat: 44, readdir: 4 },
    [rowKey(...ROWS[1])]: { open: 10, realpath: 20, lstat: 30, readdir: 4 },
    [rowKey(...ROWS[2])]: { open: 4, realpath: 8, lstat: 31, readdir: 3 },
    [rowKey(...ROWS[3])]: { open: 7, realpath: 14, lstat: 22, readdir: 3 },
    [rowKey(...ROWS[4])]: { open: 4, realpath: 6, lstat: 22, readdir: 2 },
    [rowKey(...ROWS[5])]: { open: 6, realpath: 10, lstat: 17, readdir: 2 },
  },
  proc: {
    [rowKey(...ROWS[0])]: { open: 4, realpath: 0, lstat: 8, readdir: 4 },
    [rowKey(...ROWS[1])]: { open: 9, realpath: 0, lstat: 0, readdir: 4 },
    [rowKey(...ROWS[2])]: { open: 4, realpath: 0, lstat: 5, readdir: 3 },
    [rowKey(...ROWS[3])]: { open: 7, realpath: 0, lstat: 0, readdir: 3 },
    [rowKey(...ROWS[4])]: { open: 6, realpath: 0, lstat: 3, readdir: 2 },
    [rowKey(...ROWS[5])]: { open: 8, realpath: 0, lstat: 0, readdir: 2 },
  },
}

/** What the open of one `.gitignore` adds to a call, by method: measured with the test of that cost below. */
const FILE_COST: Record<string, Counts> = {
  realpath: { open: 1, realpath: 2, lstat: 2, readdir: 0 },
  proc: { open: 1, realpath: 0, lstat: 0, readdir: 0 },
}

/** What the lookup of `.git/info/exclude` adds to a call on a root with no `.git` (issue #383): one failed open. */
const NO_REPOSITORY: Record<string, Counts> = {
  realpath: { open: 1, realpath: 0, lstat: 1, readdir: 0 },
  proc: { open: 1, realpath: 0, lstat: 0, readdir: 0 },
}

describe('.gitignore files below the root', () => {
  test('two repos with a file each: no ignored name shows, and the folder reads are the folders that are not ignored', async t => {
    const root = tree(t)
    write(root, TWO_REPOS)
    const shown = [
      'repoA',
      'repoA/.gitignore',
      'repoA/src',
      'repoA/src/a.txt',
      'repoA/src/keep.log',
      'repoB',
      'repoB/.gitignore',
      'repoB/lib',
      'repoB/lib/b.txt',
      'repoB/lib/keep.log',
    ]
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.deepEqual(await paths(rig), shown)
    assert.deepEqual(
      await found(rig),
      shown.filter(p => /\.(txt|log)$/.test(p)),
    )
    // The folders that are not ignored: the root, repoA, repoA/src, repoB and repoB/lib.
    const on = await counted(t, root, 'list', { depth: 8 })
    const off = await counted(t, root, 'list', { depth: 8 }, { gitignore: false })
    if (on === undefined || off === undefined) return
    assert.equal(on.counts.readdir, 5)
    assert.ok(off.counts.readdir > 5, 'the walk with the rules off reads the ignored folders')
  })

  test('with no .gitignore below the root, the calls are those of the root file alone and of one lookup of .git/info/exclude', async t => {
    const root = tree(t)
    write(root, ROOT_ONLY)
    for (const [tool, args] of ROWS) {
      const row = await counted(t, root, tool, args)
      if (row === undefined) return
      const key = rowKey(tool, args)
      assert.deepEqual(row.shown, SHOWN[key], key)
      assert.equal(row.counts.readdir, READDIR[key], key)
      const pins = PINNED[row.method]
      if (pins === undefined) t.diagnostic(`no pin for ${row.method}: ${key} counted ${JSON.stringify(row.counts)}`)
      else {
        const lookup = NO_REPOSITORY[row.method]!
        const before = minus(row.counts, lookup)
        assert.deepEqual(before, pins[key], `${row.method} ${key}`)
      }
    }
  })

  test('a .gitignore below the root that hides nothing costs the open of that one file and nothing else, on every system', async t => {
    // The same tree twice: one folder holds a file named like a .gitignore (never opened) or the .gitignore itself.
    const costs: Counts[] = []
    for (const [tool, args] of [
      ['list', { depth: 8 }],
      ['search', { query: 'needle' }],
    ] as const) {
      const decoy = tree(t)
      write(decoy, { ...ROOT_ONLY, 'one/.gitignorf': 'nothing.zzz' })
      const real = tree(t)
      write(real, { ...ROOT_ONLY, 'one/.gitignore': 'nothing.zzz' })
      const without = await counted(t, decoy, tool, args)
      const with_ = await counted(t, real, tool, args)
      if (without === undefined || with_ === undefined) return
      assert.equal(with_.shown.length, without.shown.length, tool)
      const cost = minus(with_.counts, without.counts)
      assert.equal(cost.open, 1, `${tool}: one open`)
      assert.equal(cost.readdir, 0, `${tool}: no folder read`)
      const pin = FILE_COST[without.method]
      if (pin !== undefined) assert.deepEqual(cost, pin, `${without.method} ${tool}`)
      costs.push(cost)
    }
    assert.deepEqual(costs[0], costs[1], 'the same cost for list and for search')
  })

  test('a deeper file decides over a higher one, a later line over an earlier one, and a pattern is read below its folder', async t => {
    const root = tree(t)
    write(root, {
      '.gitignore': '*.log\n*.tmp\n/top.md',
      'top.md': 'needle',
      'a.log': 'needle',
      'sub/.gitignore': '!keep.log\n*.txt\n!ok.txt\n/only.dat\n*.tmp\n!*.tmp',
      'sub/keep.log': 'needle',
      'sub/drop.log': 'needle',
      'sub/n.txt': 'needle',
      'sub/ok.txt': 'needle',
      'sub/only.dat': 'needle',
      'sub/f.tmp': 'needle',
      'sub/top.md': 'needle',
      'sub/deeper/only.dat': 'needle',
      'sub/deeper/.gitignore': '!n.txt\nkeep.log',
      'sub/deeper/n.txt': 'needle',
      'sub/deeper/keep.log': 'needle',
      'sub/deeper/o.txt': 'needle',
    })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.deepEqual(await found(rig), [
      'sub/deeper/n.txt',
      'sub/deeper/only.dat',
      'sub/f.tmp',
      'sub/keep.log',
      'sub/ok.txt',
      'sub/top.md',
    ])
    assert.deepEqual(
      (await paths(rig)).filter(p => p.startsWith('sub/deeper/')),
      ['sub/deeper/.gitignore', 'sub/deeper/n.txt', 'sub/deeper/only.dat'],
    )
  })

  test('nothing below an ignored folder is read, and a path below the root applies the files above it', async t => {
    const root = tree(t)
    write(root, {
      'repo/.gitignore': 'bin/\n*.log',
      'repo/bin/.gitignore': '!*\n',
      'repo/bin/a.txt': 'needle',
      'repo/src/.gitignore': '!keep.log',
      'repo/src/keep.log': 'needle',
      'repo/src/x.log': 'needle',
      'repo/src/deep/y.log': 'needle',
      'repo/src/deep/b.txt': 'needle',
    })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.deepEqual(await found(rig), ['repo/src/deep/b.txt', 'repo/src/keep.log'])
    // A path below the root: the files of the folders from the root down to it count, and its own.
    assert.deepEqual(await found(rig, { path: 'repo/src' }), ['repo/src/deep/b.txt', 'repo/src/keep.log'])
    assert.deepEqual(await found(rig, { path: 'repo/src/deep' }), ['repo/src/deep/b.txt'])
    assert.deepEqual(await paths(rig, { path: 'repo/src/deep' }), ['repo/src/deep/b.txt'])
    // A path that names an ignored folder works, and the folder's own file has no say over its parent.
    assert.deepEqual(await paths(rig, { path: 'repo/bin' }), ['repo/bin/.gitignore', 'repo/bin/a.txt'])
    // The ignored folder's file is not opened when the walk passes it.
    const same = await counted(t, root, 'search', { query: 'needle' })
    const bare = tree(t)
    write(bare, {
      'repo/.gitignore': 'bin/\n*.log',
      'repo/bin/a.txt': 'needle',
      'repo/src/.gitignore': '!keep.log',
      'repo/src/keep.log': 'needle',
      'repo/src/x.log': 'needle',
      'repo/src/deep/y.log': 'needle',
      'repo/src/deep/b.txt': 'needle',
    })
    const without = await counted(t, bare, 'search', { query: 'needle' })
    assert.deepEqual(same, without)
  })

  test('a regex search honours the files below the root in every mode, and a path that names an ignored folder', async t => {
    const root = tree(t)
    write(root, {
      '.gitignore': '*.log',
      'repo/.gitignore': 'bin/\n*.tmp',
      'repo/bin/x.txt': 'needle 1',
      'repo/a.tmp': 'needle 2',
      'repo/src/.gitignore': '!keep.log\nhide.txt',
      'repo/src/keep.log': 'needle 3',
      'repo/src/hide.txt': 'needle 4',
      'repo/src/ok.txt': 'needle 5',
      'repo/src/other.log': 'needle 6',
    })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const shown = ['repo/src/keep.log', 'repo/src/ok.txt']
    const regex = { query: 'needle [0-9]', regex: true }
    assert.deepEqual(await found(rig, regex), shown)
    assert.deepEqual(await found(rig, { ...regex, path: 'repo/src' }), shown)
    assert.deepEqual((await rig.call('search', { ...regex, mode: 'files' })).files, shown)
    const counts = (await rig.call('search', { ...regex, mode: 'count' })).counts as { path: string }[]
    assert.deepEqual(
      counts.map(c => c.path),
      shown,
    )
    assert.deepEqual(await found(rig, { ...regex, path: 'repo/bin' }), ['repo/bin/x.txt'])
  })

  test('read and stat of an ignored file work as before, and "gitignore": false turns every file off', async t => {
    const root = tree(t)
    write(root, TWO_REPOS)
    const rig = await rigOf(t, root)
    const off = await rigOf(t, root, { gitignore: false })
    if (rig === undefined || off === undefined) return
    assert.equal((await rig.call('read', { path: 'repoA/obj/b.txt' })).content, 'needle')
    assert.equal((await rig.call('stat', { path: 'repoA/bin' })).type, 'folder')
    assert.deepEqual(await paths(rig, { path: 'repoA/obj' }), ['repoA/obj/b.txt'])
    assert.ok((await paths(off)).includes('repoA/obj/b.txt'))
    assert.ok((await paths(off)).includes('repoB/lib/y.log'))
    assert.ok((await found(off)).includes('repoA/src/x.log'))
  })

  test('an excluded .gitignore is never read, and an exclusion decides before a rule', async t => {
    const root = tree(t)
    write(root, {
      'sub/.gitignore': 'b.txt\n!.env',
      'sub/a.txt': 'needle',
      'sub/b.txt': 'needle',
      'sub/.env': 'needle',
      'other/.gitignore': 'b.txt',
      'other/b.txt': 'needle',
    })
    const rig = await rigOf(t, root, { exclude: ['sub/.gitignore'] })
    if (rig === undefined) return
    assert.deepEqual(await found(rig), ['sub/a.txt', 'sub/b.txt'])
    assert.ok(!(await paths(rig)).includes('sub/.gitignore'))
    assert.ok(!(await paths(rig)).includes('sub/.env'))
  })

  test('at most LIMITS.ignoreFiles files are read in one call: the rest give no rules', async t => {
    const root = tree(t)
    const count = LIMITS.ignoreFiles + 5
    const files: Record<string, string> = {}
    for (let i = 0; i < count; i++) {
      const dir = `d${String(i).padStart(3, '0')}`
      files[`${dir}/.gitignore`] = '*.txt'
      files[`${dir}/a.txt`] = 'needle'
    }
    write(root, files)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const shown = await found(rig)
    assert.deepEqual(
      shown,
      Array.from({ length: 5 }, (_, i) => `d${String(LIMITS.ignoreFiles + i).padStart(3, '0')}/a.txt`),
    )
  })

  test('a file that cannot be used below the root gives no rules and no error', async t => {
    const root = tree(t)
    write(root, {
      'one/.gitignore': Buffer.from([0x61, 0x2e, 0x74, 0x78, 0x74, 0x0a, 0xff, 0xfe]),
      'one/a.txt': 'needle',
      'nul/.gitignore': 'a.txt\n\0\n',
      'nul/a.txt': 'needle',
    })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.deepEqual(await found(rig), ['nul/a.txt', 'one/a.txt'])
  })

  test('an exclusion that names only the .gitignore of the session root does not turn off the files below it', async t => {
    // The entry is the folder above `app`, so the glob `app/.gitignore` holds for the file of the root of the session only.
    const entry = tree(t)
    write(entry, {
      'app/.gitignore': '*.log',
      'app/x.log': 'needle',
      'app/sub/.gitignore': 'b.txt',
      'app/sub/a.txt': 'needle',
      'app/sub/b.txt': 'needle',
    })
    const rig = await rigOf(t, entry, { start: path.join(entry, 'app'), exclude: ['app/.gitignore'] })
    if (rig === undefined) return
    assert.deepEqual(await found(rig), ['sub/a.txt', 'x.log'])
    const listed = await paths(rig)
    assert.ok(!listed.includes('.gitignore'))
    assert.ok(listed.includes('sub/.gitignore') && !listed.includes('sub/b.txt'))
  })

  test('a .gitignore below the root that is a hard link or a link to a file outside gives no rules and no error', async t => {
    const outside = tree(t)
    write(outside, { 'rules.txt': 'b.txt' })
    const hard = tree(t)
    write(hard, { 'one/a.txt': 'needle', 'one/b.txt': 'needle' })
    fs.linkSync(path.join(outside, 'rules.txt'), path.join(hard, 'one', '.gitignore'))
    const roots = [hard]
    const sym = tree(t)
    write(sym, { 'one/a.txt': 'needle', 'one/b.txt': 'needle' })
    if (trySymlink(path.join(outside, 'rules.txt'), path.join(sym, 'one', '.gitignore'), 'file')) roots.push(sym)
    for (const root of roots) {
      const rig = await rigOf(t, root)
      if (rig === undefined) return
      assert.deepEqual(await found(rig), ['one/a.txt', 'one/b.txt'], root)
      const listed = await paths(rig)
      assert.ok(listed.includes('one/a.txt') && listed.includes('one/b.txt'), root)
    }
  })

  test('a .gitignore below the root that is swapped for a link between the listing and the open gives no rules and no error', async t => {
    const probe = tree(t)
    write(probe, { 'f.txt': '' })
    const canSymlink = trySymlink(path.join(probe, 'f.txt'), path.join(probe, 'link.txt'), 'file')
    for (const how of canSymlink ? (['hard', 'symbolic'] as const) : (['hard'] as const)) {
      for (const tool of ['list', 'search'] as const) {
        const outside = tree(t)
        write(outside, { 'rules.txt': 'b.txt' })
        const root = tree(t)
        write(root, { 'one/.gitignore': 'b.txt', 'one/a.txt': 'needle', 'one/b.txt': 'needle' })
        const file = path.join(root, 'one', '.gitignore')
        let folders = 0
        let swapped = false
        const rig = await rigOf(t, root, {
          hook: lookup => {
            if (lookup === 'readdir') folders++
            // The second folder read is the one of `one`: the next open is the one of its .gitignore.
            if (lookup !== 'open' || folders !== 2 || swapped) return
            swapped = true
            fs.rmSync(file)
            if (how === 'hard') fs.linkSync(path.join(outside, 'rules.txt'), file)
            else fs.symlinkSync(path.join(outside, 'rules.txt'), file, 'file')
          },
        })
        if (rig === undefined) return
        const shown = tool === 'list' ? await paths(rig) : await found(rig)
        assert.ok(swapped, `${how} ${tool}: the swap happened`)
        assert.ok(shown.includes('one/b.txt'), `${how} ${tool}: nothing is hidden`)
        assert.ok(shown.includes('one/a.txt'), `${how} ${tool}`)
      }
    }
  })
})
