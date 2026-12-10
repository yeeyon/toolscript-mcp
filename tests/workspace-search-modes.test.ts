// Workspace `search` with `mode`: files, count and matches (issue #332, slice 2). Real temp trees.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { LIMITS, parseSearchInput } from '../src/core/workspace.ts'
import { open, rm, tempDir, write, type Rig, type RigOptions } from './workspace-rig.ts'

const mac = process.platform === 'darwin'

const rigOf = async (
  t: TestContext,
  files: Record<string, string>,
  options: RigOptions = {},
): Promise<Rig | undefined> => {
  const root = tempDir()
  t.after(() => rm(root))
  write(root, files)
  const opened = await open(root, options)
  if ('unavailable' in opened) {
    if (mac) return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(() => opened.rig.close())
  return opened.rig
}

const tree = {
  'a.txt': 'alpha beta\nalpha alpha\nGamma\n',
  'b.txt': 'beta\nBETA beta\n',
  'sub/c.txt': 'gamma\nalpha\n',
  'sub/d.txt': 'nothing here\n',
}

describe('search mode', () => {
  test('files lists each matching file once, sorted, for a string and an array', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    assert.deepEqual(await rig.call('search', { query: 'alpha', mode: 'files' }), {
      files: ['a.txt', 'sub/c.txt'],
      truncated: false,
      filesScanned: 4,
      skipped: 0,
    })
    const many = await rig.call('search', { query: ['beta', 'alpha'], mode: 'files' })
    assert.deepEqual(many.files, ['a.txt', 'b.txt', 'sub/c.txt'])
    assert.equal('matches' in many, false)
  })

  test('count gives one row for each file and query, sorted by path and then in the order of query', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    assert.deepEqual((await rig.call('search', { query: 'alpha', mode: 'count' })).counts, [
      { path: 'a.txt', count: 3 },
      { path: 'sub/c.txt', count: 1 },
    ])
    const many = await rig.call('search', { query: ['beta', 'alpha'], mode: 'count' })
    assert.deepEqual(many.counts, [
      { path: 'a.txt', count: 1, query: 'beta' },
      { path: 'a.txt', count: 3, query: 'alpha' },
      { path: 'b.txt', count: 2, query: 'beta' },
      { path: 'sub/c.txt', count: 1, query: 'alpha' },
    ])
  })

  test('ignoreCase applies to each mode, and count agrees with matches', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    const args = { query: 'beta', ignoreCase: true }
    assert.deepEqual((await rig.call('search', { ...args, mode: 'files' })).files, ['a.txt', 'b.txt'])
    const counts = (await rig.call('search', { ...args, mode: 'count' })).counts
    assert.deepEqual(counts, [
      { path: 'a.txt', count: 1 },
      { path: 'b.txt', count: 3 },
    ])
    const matches = (await rig.call('search', args)).matches as { path: string }[]
    for (const { path: p, count } of counts) assert.equal(matches.filter(m => m.path === p).length, count)
  })

  // The row cap is a number the parser puts in the request, and the walk obeys whatever number it is given. So the
  // walk is proven on a small tree with small caps (no clock involved), and the real number is proven by the parser.
  test('maxMatches caps the rows in files and count, and a row past the cap sets truncated', async t => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 7; i++) many[`f/n${i}.txt`] = 'hit\n'
    const rig = await rigOf(t, many)
    if (rig === undefined) return
    for (const mode of ['files', 'count'] as const) {
      const rows = (r: Record<string, unknown>) => (mode === 'files' ? r.files : r.counts) as unknown[]
      for (const [maxMatches, length, truncated] of [
        [1, 1, true],
        [6, 6, true],
        [7, 7, false],
        [8, 7, false],
      ] as const) {
        const got = await rig.call('search', { query: 'hit', mode, maxMatches })
        assert.equal(rows(got).length, length, `${mode} ${maxMatches}`)
        assert.equal(got.truncated, truncated, `${mode} ${maxMatches}`)
      }
    }
  })

  test('the cap of files and count is 5,000 by default and at most', () => {
    for (const mode of ['files', 'count']) {
      assert.equal(LIMITS.listEntries, 5000)
      assert.equal(parseSearchInput({ query: 'x', mode }).maxMatches, 5000)
      assert.equal(parseSearchInput({ query: 'x', mode, maxMatches: 5000 }).maxMatches, 5000)
      assert.throws(() => parseSearchInput({ query: 'x', mode, maxMatches: 5001 }), /maxMatches/)
    }
  })

  test('ignoreCase folds each line, so a file with a dotted capital I keeps its final sigma in each mode', async t => {
    const rig = await rigOf(t, { 'g.txt': 'İ\nΟΔΟΣ\n' })
    if (rig === undefined) return
    const q = { query: 'ΟΣ', ignoreCase: true }
    assert.equal((await rig.call('search', q)).matches.length, 1)
    assert.deepEqual((await rig.call('search', { ...q, mode: 'count' })).counts, [{ path: 'g.txt', count: 1 }])
    assert.deepEqual((await rig.call('search', { ...q, mode: 'files' })).files, ['g.txt'])
  })

  test('the share of 2,000 lowers maxMatches in matches mode, and the other modes allow 5,000', async t => {
    const rig = await rigOf(t, { 'a.txt': 'x y\n', 'big.txt': 't0 '.repeat(200) + '\n' })
    if (rig === undefined) return
    const terms = Array.from({ length: 11 }, (_, i) => `t${i}`)
    const shared = await rig.call('search', { query: terms, maxMatches: 2000, path: 'big.txt' })
    assert.equal(shared.matches.length, 181)
    assert.equal(shared.truncated, true)
    assert.deepEqual(await rig.call('search', { query: terms, mode: 'files', maxMatches: 5000 }), {
      files: ['big.txt'],
      truncated: false,
      filesScanned: 2,
      skipped: 0,
    })
    for (const bad of [{ mode: 'rows' }, { mode: 'files', maxMatches: 5001 }, { mode: 'matches', maxMatches: 2001 }])
      assert.match(await rig.fail('search', { query: 'x', ...bad }), /^bad-input/)
  })

  test('a cut by searchFiles sets truncated in each mode', async t => {
    const rig = await rigOf(t, tree, { limits: { searchFiles: 2 } })
    if (rig === undefined) return
    for (const mode of ['files', 'count'])
      assert.equal((await rig.call('search', { query: 'alpha', mode })).truncated, true, mode)
  })

  test('a single file works in each mode, an excluded file is refused, a hidden file is not listed', async t => {
    const rig = await rigOf(
      t,
      { ...tree, '.gitignore': 'hidden.txt\n', 'hidden.txt': 'alpha\n', 'secret/s.txt': 'alpha\n' },
      { exclude: ['secret/**'] },
    )
    if (rig === undefined) return
    assert.deepEqual((await rig.call('search', { query: 'alpha', path: 'a.txt', mode: 'files' })).files, ['a.txt'])
    assert.deepEqual((await rig.call('search', { query: 'alpha', path: 'a.txt', mode: 'count' })).counts, [
      { path: 'a.txt', count: 3 },
    ])
    assert.deepEqual((await rig.call('search', { query: 'zzz', path: 'a.txt', mode: 'files' })).files, [])
    assert.match(await rig.fail('search', { query: 'alpha', path: 'secret/s.txt', mode: 'files' }), /^excluded/)
    const files = (await rig.call('search', { query: 'alpha', mode: 'files' })).files
    assert.deepEqual(files, ['a.txt', 'sub/c.txt'])
    assert.deepEqual((await rig.call('search', { query: 'alpha', path: 'hidden.txt', mode: 'files' })).files, [
      'hidden.txt',
    ])
  })

  test('mode matches given is byte-equal to none, and an unreachable include answers with the key of the mode', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    assert.deepEqual(
      await rig.call('search', { query: 'alpha', mode: 'matches' }),
      await rig.call('search', { query: 'alpha' }),
    )
    const args = { query: 'alpha', path: 'sub', include: ['*.txt'] }
    assert.deepEqual(await rig.call('search', args), {
      matches: [],
      truncated: false,
      filesScanned: 0,
      skipped: 0,
      includeUnreachable: true,
    })
    assert.deepEqual((await rig.call('search', { ...args, mode: 'files' })).files, [])
    assert.deepEqual((await rig.call('search', { ...args, mode: 'count' })).counts, [])
  })
})

describe('search mode on 250 notes (rule 19)', () => {
  const NOTES = 250
  const files = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (let n = 0; n < NOTES; n++) {
      const lines: string[] = []
      for (let l = 0; l < 10; l++) lines.push(`needle ${'x'.repeat(292)}`)
      lines.push('end')
      out[`notes/n${String(n).padStart(3, '0')}.md`] = lines.join('\n') + '\n'
    }
    return out
  }

  test('matches is cut before all files, files names all 250 in a small result, count sums to a plain read', async t => {
    const fixture = files()
    const rig = await rigOf(t, fixture)
    if (rig === undefined) return
    const matches = await rig.call('search', { query: 'needle', maxMatches: 2000 })
    assert.equal(matches.truncated, true)
    assert.ok(new Set(matches.matches.map((m: { path: string }) => m.path)).size < NOTES)
    const listed = await rig.call('search', { query: 'needle', mode: 'files' })
    assert.equal(listed.files.length, NOTES)
    assert.equal(listed.truncated, false)
    assert.ok(JSON.stringify(listed).length <= 20_000, String(JSON.stringify(listed).length))
    const counted = await rig.call('search', { query: 'needle', mode: 'count' })
    let plain = 0
    for (const rel of Object.keys(fixture))
      plain += fs.readFileSync(path.join(rig.root, rel), 'utf8').split('needle').length - 1
    assert.equal(
      counted.counts.reduce((sum: number, row: { count: number }) => sum + row.count, 0),
      plain,
    )
    assert.equal(plain, NOTES * 10)
  })
})
