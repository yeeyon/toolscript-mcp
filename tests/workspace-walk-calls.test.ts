// The walk makes fewer calls (issue #332, slice 1): counted with the hook of the confined file system, never by time.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { open, rm, tempDir, write, type Rig } from './workspace-rig.ts'

const mac = process.platform === 'darwin'

const rigOf = async (t: TestContext, root: string, hook?: (lookup: string) => void): Promise<Rig | undefined> => {
  const opened = await open(root, hook === undefined ? {} : { hook: lookup => hook(lookup) })
  if ('unavailable' in opened) {
    if (mac) return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(() => opened.rig.close())
  return opened.rig
}

/** 20 folders (a root and 4 levels of nested ones) with 12 files each (about 250 entries), 10 of them `.keep`. */
const fixture = (): { root: string; folders: number; keep: number } => {
  const root = tempDir()
  const tree: Record<string, string> = {}
  let keep = 0
  for (let a = 0; a < 4; a++)
    for (let b = 0; b < 4; b++) {
      for (let i = 0; i < 12; i++) tree[`d${a}/${b === 0 ? '' : `e${b}/`}f${i}.txt`] = 'hit\n'
    }
  for (let i = 0; i < 10; i++, keep++) tree[`d${i % 4}/k${i}.keep`] = 'hit\n'
  for (let i = 0; i < 12; i++) tree[`r${i}.txt`] = 'hit\n'
  write(root, tree)
  // The root, d0 to d3 and the e1 to e3 of each.
  return { root, folders: 1 + 4 + 12, keep }
}

describe('the number of lookups of a walk', () => {
  test('list with an include that keeps 10 files makes at most 3 lstat per kept entry and 4 per folder', async t => {
    const { root, folders, keep } = fixture()
    t.after(() => rm(root))
    let lstat = 0
    let counting = false
    const rig = await rigOf(t, root, lookup => {
      if (counting && lookup === 'lstat') lstat++
    })
    if (rig === undefined) return
    counting = true
    const r = await rig.call('list', { depth: 8, include: ['**/*.keep'] })
    counting = false
    assert.equal(r.truncated, false)
    assert.equal(r.entries.length, keep)
    const bound = 3 * keep + 4 * folders + 10
    console.log(`list lstat lookups: ${lstat} (bound ${bound}, ${folders} folders, ${keep} kept)`)
    assert.ok(lstat <= bound, `${lstat} lstat lookups, at most ${bound}`)
  })

  test('list with no include still shows each entry with its kind and size', async t => {
    const { root } = fixture()
    t.after(() => rm(root))
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const r = await rig.call('list', { depth: 1 })
    const file = r.entries.find((e: { path: string }) => e.path === 'r0.txt')
    assert.deepEqual(file, { path: 'r0.txt', type: 'file', size: 4 })
    assert.equal(r.entries.find((e: { path: string }) => e.path === 'd0')?.type, 'folder')
  })

  test('search opens a small file with one read and one handle stat', async t => {
    const root = tempDir()
    t.after(() => rm(root))
    write(root, { 'a.txt': 'hit\n', 'b.txt': 'nothing\n', 'c.txt': '', 'bin.dat': Buffer.from([104, 105, 116, 0, 1]) })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const probe = await fs.promises.open(`${root}/a.txt`, 'r')
    const proto = Object.getPrototypeOf(probe) as { read: unknown; stat: unknown }
    await probe.close()
    const read = proto.read
    const stat = proto.stat
    let reads = 0
    let stats = 0
    proto.read = function (this: unknown, ...args: unknown[]) {
      reads++
      return (read as (...a: unknown[]) => unknown).apply(this, args)
    }
    proto.stat = function (this: unknown, ...args: unknown[]) {
      stats++
      return (stat as (...a: unknown[]) => unknown).apply(this, args)
    }
    let r: { matches: unknown[]; filesScanned: number; skipped: number }
    try {
      r = await rig.call('search', { query: 'hit' })
    } finally {
      proto.read = read
      proto.stat = stat
    }
    assert.equal(r.matches.length, 1)
    assert.equal(r.filesScanned, 3)
    assert.equal(r.skipped, 1)
    // 4 files, one read each (the NUL file ends at its first buffer). Base: a second read for each of the 3 text files.
    assert.equal(reads, 4, 'reads')
    // Windows only: the proof reuses its handle stat there (rule 10), so 4 files take one each and the root folder 2.
    // Other systems prove a file another way and are not counted here.
    if (process.platform === 'win32') assert.equal(stats, 6, 'handle stats')
  })
})
