// `list` and `search` say when no `include` glob can match under `path`: the empty result of before plus the field
// `includeUnreachable`, with no walk. A refusal of before stays a refusal, and `include` stays from the workspace root.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { codeOf, open, rm, tempDir, trySymlink, write, type Rig, type RigOptions } from './workspace-rig.ts'

const rigOf = async (t: TestContext, root: string, options: RigOptions = {}): Promise<Rig | undefined> => {
  const opened = await open(root, options)
  if ('unavailable' in opened) {
    if (process.platform === 'darwin') return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(() => opened.rig.close())
  return opened.rig
}

const tree = (t: TestContext): string => {
  const root = tempDir()
  t.after(() => rm(root))
  write(root, {
    'src/core/catalog.ts': 'const hit = 1\n',
    'src/core/notes.md': 'hit\n',
    'src/host/run.ts': 'hit\n',
    'docs/page.md': 'hit\n',
    'secret/key.txt': 'hit\n',
    'top.txt': 'hit\n',
  })
  return root
}

const BASE_SEARCH = { matches: [], truncated: false, filesScanned: 0, skipped: 0 }
const BASE_LIST = { entries: [], truncated: false }

// The calls of the ledger, and others, whose include reaches nothing below path.
const NOTED: [string, string[]][] = [
  ['src/core', ['*.ts']],
  ['src/core', ['catalog.ts']],
  ['src/core', ['docs/**']],
  ['src/core', ['src/host/**']],
]
// Reachable: the result of before, with no field.
const REACHED: [string, string[]][] = [
  ['src/core', ['src/core/*.ts']],
  ['src/core', ['src/**/*.ts']],
  ['src/core', ['**/*.ts']],
  ['src/core', ['**']],
  ['src/core', ['src/core/**']],
  ['.', ['*.ts']],
  ['.', ['catalog.ts']],
  ['src/core', []],
  ['src/core', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'src/core/*.ts']],
]

describe('an include that can match nothing under path', () => {
  test('search and list give the empty result of before plus the field', async t => {
    const rig = await rigOf(t, tree(t))
    if (rig === undefined) return
    for (const [p, include] of NOTED) {
      assert.deepEqual(await rig.call('search', { query: 'hit', path: p, include }), {
        ...BASE_SEARCH,
        includeUnreachable: true,
      })
      assert.deepEqual(await rig.call('list', { path: p, include }), { ...BASE_LIST, includeUnreachable: true })
    }
  })

  test('a call that can reach gives the result of before, with no field', async t => {
    const rig = await rigOf(t, tree(t))
    if (rig === undefined) return
    for (const [p, include] of REACHED) {
      const s = await rig.call('search', { query: 'hit', path: p, include })
      const l = await rig.call('list', { path: p, include })
      assert.ok(!('includeUnreachable' in s) && !('includeUnreachable' in l), `${p} ${include}`)
    }
    assert.deepEqual(
      (await rig.call('search', { query: 'hit', path: 'src/core', include: ['src/core/*.ts'] })).matches,
      [{ path: 'src/core/catalog.ts', line: 1, column: 7, text: 'const hit = 1' }],
    )
    assert.deepEqual(
      (await rig.call('list', { path: 'src/core', include: ['src/core/*.ts'] })).entries.map(
        (e: { path: string }) => e.path,
      ),
      ['src/core/catalog.ts'],
    )
    // A glob that can reach and matches no file is the plain empty result.
    assert.deepEqual(
      await rig.call('search', { query: 'hit', path: 'src/core', include: ['src/core/*.tsx'] }),
      BASE_SEARCH,
    )
  })

  test('the test is includeReach also with the prune off', async t => {
    const root = tree(t)
    const off = await rigOf(t, root, { prune: false })
    if (off === undefined) return
    assert.deepEqual(await off.call('search', { query: 'hit', path: 'src/core', include: ['*.ts'] }), {
      ...BASE_SEARCH,
      includeUnreachable: true,
    })
  })

  test('every refusal of before stays, also with an include that reaches nothing', async t => {
    const root = tree(t)
    const outside = tempDir()
    t.after(() => rm(outside))
    const linked = trySymlink(outside, path.join(root, 'out'), process.platform === 'win32' ? 'junction' : 'dir')
    const rig = await rigOf(t, root, { exclude: ['secret'] })
    if (rig === undefined) return
    const include = ['*.ts']
    const cases: [string, string][] = [
      ['nope/deeper', 'not-found'],
      ['top.txt', 'not-folder'],
      ['secret', 'excluded'],
      ['../x', 'bad-path'],
      ['/abs', 'bad-path'],
      ...(linked ? ([['out', 'link']] as [string, string][]) : []),
    ]
    for (const [p, code] of cases)
      for (const tool of ['search', 'list']) {
        // A file in path is searched as that one file (#262), so only list refuses it.
        if (tool === 'search' && code === 'not-folder') continue
        const args = tool === 'search' ? { query: 'hit', path: p } : { path: p }
        const plain = await rig.fail(tool, args)
        const noted = await rig.fail(tool, { ...args, include })
        assert.equal(codeOf(noted), code, `${tool} ${p}`)
        assert.equal(noted, plain, `${tool} ${p}`)
      }
    // The include test of a named file is the file's own: an empty result with no note.
    assert.deepEqual(await rig.call('search', { query: 'hit', path: 'top.txt', include }), {
      matches: [],
      truncated: false,
      filesScanned: 0,
      skipped: 0,
    })
  })

  test('another spelling of path gives the answer of the plain spelling', async t => {
    const root = tree(t)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const answer = async (tool: string, p: string): Promise<string> => {
      const args = tool === 'search' ? { query: 'hit', path: p, include: ['*.ts'] } : { path: p, include: ['*.ts'] }
      const r = await rig.client.callTool({ name: tool, arguments: args })
      return r.isError === true ? JSON.stringify(r.content) : JSON.stringify(r.structuredContent)
    }
    const spellings = ['src/core/', './src/core', 'src//core']
    if (process.platform === 'win32') spellings.push('src\\core')
    if (process.platform === 'win32' || process.platform === 'darwin') spellings.push('SRC/Core')
    for (const tool of ['search', 'list']) {
      const plain = await answer(tool, 'src/core')
      assert.match(plain, /includeUnreachable/)
      for (const spelling of spellings) {
        const got = await answer(tool, spelling)
        // A spelling that base refuses stays refused. One that base accepts gives the plain answer.
        const bare = await rig.client.callTool({
          name: tool,
          arguments: tool === 'search' ? { query: 'hit', path: spelling } : { path: spelling },
        })
        if (bare.isError === true)
          assert.ok(got.includes('bad-path') || got.includes('not-found'), `${tool} ${spelling}`)
        else assert.equal(got, plain, `${tool} ${spelling}`)
      }
    }
  })

  test('the call with the field reads no folder and no .gitignore', async t => {
    const root = tree(t)
    write(root, { '.gitignore': 'docs/\n' })
    for (const tool of ['search', 'list']) {
      const seen: string[] = []
      let record = false
      const rig = await rigOf(t, root, { hook: lookup => void (record && seen.push(lookup)) })
      if (rig === undefined) return
      const args = (include: string[]) =>
        tool === 'search' ? { query: 'hit', path: 'src/core', include } : { path: 'src/core', include }
      await rig.call(tool, args([])) // the first use tests the method of the OS
      record = true
      await rig.call(tool, args(['*.ts']))
      const noted = seen.splice(0)
      await rig.call(tool, args([]))
      const walked = seen.splice(0)
      assert.ok(!noted.includes('readdir'), `${tool}: ${noted}`)
      // The open of path is what the walk makes first: the call with the field makes it and nothing after it.
      assert.deepEqual(noted, walked.slice(0, noted.length), `${tool}`)
      assert.ok(walked.length > noted.length, `${tool}: the walk reads more: ${walked}`)
      const before = noted.length
      // A rig with no .gitignore makes the same lookups: the file was not read.
      const clean = tempDir()
      t.after(() => rm(clean))
      write(clean, { 'src/core/catalog.ts': 'x\n' })
      const other: string[] = []
      let on = false
      const rig2 = await rigOf(t, clean, { hook: lookup => void (on && other.push(lookup)) })
      if (rig2 === undefined) return
      await rig2.call(tool, args([]))
      on = true
      await rig2.call(tool, args(['*.ts']))
      assert.equal(other.length, before, `${tool}: ${other}`)
    }
  })
})
