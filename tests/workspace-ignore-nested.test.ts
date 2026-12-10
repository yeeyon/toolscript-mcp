// `.gitignore` files below the root (issue #332, decision 064), on real temp trees: git's precedence, the counted calls,
// and the rules that stay: discovery only, an exclusion first, `"gitignore": false` turns all off.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { LIMITS } from '../src/core/workspace.ts'
import { open, rm, tempDir, write, type Rig, type RigOptions } from './workspace-rig.ts'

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

/** The lookups that one call makes, after a first call that pays the one-time costs of a rig. */
const counted = async (
  t: TestContext,
  root: string,
  tool: 'list' | 'search',
  args: Record<string, unknown>,
  options: RigOptions = {},
): Promise<Counts | undefined> => {
  const n: Counts = { open: 0, realpath: 0, lstat: 0, readdir: 0 }
  let on = false
  const rig = await rigOf(t, root, { ...options, hook: lookup => void (on && n[lookup]++) })
  if (rig === undefined) return undefined
  await rig.call(tool, args)
  on = true
  await rig.call(tool, args)
  return n
}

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

/** The counted calls of main (1436fe7) for the tree of the test below, taken by running that test there. */
const PINNED: Record<string, Counts> = {
  'list {"depth":8}': { open: 5, realpath: 10, lstat: 44, readdir: 4 },
  'search {"query":"needle"}': { open: 10, realpath: 20, lstat: 30, readdir: 4 },
  'list {"depth":8,"path":"one"}': { open: 4, realpath: 8, lstat: 31, readdir: 3 },
  'search {"query":"needle","path":"one"}': { open: 7, realpath: 14, lstat: 22, readdir: 3 },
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
    assert.equal(on.readdir, 5)
    assert.ok(off.readdir > 5, 'the walk with the rules off reads the ignored folders')
  })

  test('with no .gitignore below the root, the results and the counted calls are those of the root file alone', async t => {
    const root = tree(t)
    write(root, {
      '.gitignore': '*.log',
      'a.txt': 'needle',
      'x.log': 'needle',
      'one/b.txt': 'needle',
      'one/two/c.txt': 'needle',
      'one/two/z.log': 'needle',
      'one/two/three/d.txt': 'needle',
    })
    const seen: Record<string, Counts | undefined> = {}
    for (const [tool, args] of [
      ['list', { depth: 8 }],
      ['search', { query: 'needle' }],
      ['list', { depth: 8, path: 'one' }],
      ['search', { query: 'needle', path: 'one' }],
    ] as const)
      seen[`${tool} ${JSON.stringify(args)}`] = await counted(t, root, tool, args)
    if (Object.values(seen).includes(undefined)) return
    assert.deepEqual(seen, PINNED)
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
})
