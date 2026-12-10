// Workspace `search` with `regex: true` (issue #332, slice 3). Real temp trees and the real worker thread.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { REGEX_FAILED, REGEX_SLOW } from '../src/core/workspace.ts'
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
  'notes/a.md': 'repo: alpha\nTODO(ann) fix foo and bar\nthe foo is not a FOO\nABC-123 and DEF-9\n',
  'notes/b.md': 'subrepo: beta\nrepo: beta\nfoobar foo bar\nfoo\r\nxfoox\n',
  'src/c.ts': 'const x = 1 // TODO(bob)\nfoo.bar\nGHI-456\n',
}

type Row = { path: string; line: number; column: number; text: string }
const places = (r: { matches: Row[] }) => r.matches.map(m => `${m.path}:${m.line}:${m.column}`)

describe('search regex: realistic patterns', () => {
  const cases: { name: string; query: string; ignoreCase?: boolean; want: string[] }[] = [
    { name: 'A|B', query: 'alpha|DEF', want: ['notes/a.md:1:7', 'notes/a.md:4:13'] },
    { name: '^repo:', query: '^repo:', want: ['notes/a.md:1:1', 'notes/b.md:2:1'] },
    {
      name: '\\bfoo\\b',
      query: '\\bfoo\\b',
      want: ['notes/a.md:2:15', 'notes/a.md:3:5', 'notes/b.md:3:8', 'notes/b.md:4:1', 'src/c.ts:2:1'],
    },
    { name: 'TODO\\((\\w+)\\)', query: 'TODO\\((\\w+)\\)', want: ['notes/a.md:2:1', 'src/c.ts:1:16'] },
    { name: '[A-Z]{3}-\\d+', query: '[A-Z]{3}-\\d+', want: ['notes/a.md:4:1', 'notes/a.md:4:13', 'src/c.ts:3:1'] },
    {
      name: 'foo.*bar with ignoreCase',
      query: 'foo.*BAR',
      ignoreCase: true,
      want: ['notes/a.md:2:15', 'notes/b.md:3:1', 'src/c.ts:2:1'],
    },
  ]
  for (const c of cases)
    test(c.name, async t => {
      const rig = await rigOf(t, tree)
      if (rig === undefined) return
      const r = await rig.call('search', { query: c.query, regex: true, ...(c.ignoreCase && { ignoreCase: true }) })
      assert.deepEqual(places(r), c.want)
      assert.equal(r.truncated, false)
    })

  test('a plain text gives what the literal search gives, byte for byte', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    for (const extra of [{}, { ignoreCase: true }, { maxMatches: 2 }, { mode: 'count' }, { mode: 'files' }]) {
      const lit = await rig.call('search', { query: ['foo', 'bar'], ...extra })
      const re = await rig.call('search', { query: ['foo', 'bar'], regex: true, ...extra })
      assert.deepEqual(re, lit, JSON.stringify(extra))
    }
  })
})

describe('search regex: line rules', () => {
  test('a match never spans lines, and the \\r of CRLF is cut before $', async t => {
    const rig = await rigOf(t, { 'a.txt': 'one\r\ntwo\r\nthree\n' })
    if (rig === undefined) return
    assert.deepEqual(places(await rig.call('search', { query: 'one.two', regex: true })), [])
    assert.deepEqual(places(await rig.call('search', { query: 'one\\ntwo', regex: true })), [])
    assert.deepEqual(places(await rig.call('search', { query: 'two$', regex: true })), ['a.txt:2:1'])
    assert.deepEqual(places(await rig.call('search', { query: '^t\\w+$', regex: true })), ['a.txt:2:1', 'a.txt:3:1'])
  })

  test('an empty match is no match, and the scan goes on', async t => {
    const rig = await rigOf(t, { 'a.txt': 'abc\nb\n\n' })
    if (rig === undefined) return
    assert.deepEqual(places(await rig.call('search', { query: 'x*', regex: true })), [])
    assert.deepEqual(places(await rig.call('search', { query: 'b*', regex: true })), ['a.txt:1:2', 'a.txt:2:1'])
    assert.deepEqual((await rig.call('search', { query: 'x*', regex: true, mode: 'count' })).counts, [])
  })

  test('the column counts UTF-16 units', async t => {
    const rig = await rigOf(t, { 'a.txt': '\u{1F600}x y\n' })
    if (rig === undefined) return
    assert.deepEqual(places(await rig.call('search', { query: 'y', regex: true })), ['a.txt:1:5'])
  })
})

describe('search regex: modes, arrays and caps', () => {
  test('files and count agree with matches', async t => {
    const rig = await rigOf(t, tree)
    if (rig === undefined) return
    const q = { query: ['\\bfoo\\b', 'TODO'], regex: true }
    assert.deepEqual((await rig.call('search', { ...q, mode: 'files' })).files, [
      'notes/a.md',
      'notes/b.md',
      'src/c.ts',
    ])
    const m = await rig.call('search', q)
    const c = (await rig.call('search', { ...q, mode: 'count' })).counts as {
      path: string
      count: number
      query: string
    }[]
    for (const row of c)
      assert.equal(
        m.matches.filter((x: Row & { query: string }) => x.path === row.path && x.query === row.query).length,
        row.count,
      )
    assert.deepEqual([...new Set(m.matches.map((x: { query: string }) => x.query))].sort(), ['TODO', '\\bfoo\\b'])
  })

  test('maxMatches caps each query, and a share above 2,000 is lowered', async t => {
    const rig = await rigOf(t, { 'a.txt': 'aa\naa\naa\n' })
    if (rig === undefined) return
    const r = await rig.call('search', { query: 'a', regex: true, maxMatches: 2 })
    assert.equal(r.matches.length, 2)
    assert.equal(r.truncated, true)
    const s = await rig.call('search', {
      query: Array.from({ length: 4 }, (_, i) => String(i === 0 ? 'a' : `b${i}`)),
      regex: true,
      maxMatches: 2000,
    })
    assert.equal(s.matches.length, 6)
    assert.equal(s.truncated, false)
  })

  test('a single file and an excluded file work as for literal text', async t => {
    const rig = await rigOf(t, { 'a.txt': 'hello\n', '.env': 'hello\n' })
    if (rig === undefined) return
    assert.deepEqual(places(await rig.call('search', { query: 'h.llo', regex: true, path: 'a.txt' })), ['a.txt:1:1'])
    assert.match(await rig.fail('search', { query: 'h.llo', regex: true, path: '.env' }), /^excluded/)
    assert.deepEqual(places(await rig.call('search', { query: 'h.llo', regex: true })), ['a.txt:1:1'])
  })
})

// A scan that never settles must fail, not run forever: node:test has no default timeout.
describe('search regex: terms and concurrency', { timeout: 60_000 }, () => {
  test('with ignoreCase, \\d+ and \\D+ are two terms, and an exact repeat is refused', async t => {
    const rig = await rigOf(t, { 'a.txt': 'ab 12\n' })
    if (rig === undefined) return
    for (const pair of [
      ['\\d+', '\\D+'],
      ['\\w', '\\W'],
      ['\\s', '\\S'],
      ['\\b', '\\B'],
    ]) {
      const r = await rig.call('search', { query: pair, regex: true, ignoreCase: true, mode: 'count' })
      assert.ok(Array.isArray(r.counts), pair.join(' '))
    }
    assert.match(
      await rig.fail('search', { query: ['a+', 'a+'], regex: true, ignoreCase: true }),
      /^bad-input: query\[1\] repeats an earlier text/,
    )
    assert.match(
      await rig.fail('search', { query: ['Ab', 'ab'], ignoreCase: true }),
      /^bad-input: query\[1\] repeats an earlier text/,
    )
  })

  test('two regex searches at once with two walk slots both answer', async t => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 40; i++) files[`d${i % 4}/f${i}.txt`] = `line a\n${'x'.repeat(2000)} b\nend\n`
    const rig = await rigOf(t, files, { limits: { walkSlots: 2 } })
    if (rig === undefined) return
    const [a, b] = await Promise.all([
      rig.call('search', { query: 'line \\w', regex: true }),
      rig.call('search', { query: 'x+ b', regex: true, mode: 'count' }),
    ])
    assert.equal(a.matches.length, 40)
    assert.equal(b.counts.length, 40)
  })
})

describe('search regex: bad input', () => {
  test('a pattern that does not compile fails before the walk and takes no slot', async t => {
    let lookups = 0
    const rig = await rigOf(t, tree, { hook: () => void lookups++ })
    if (rig === undefined) return
    const before = lookups
    const text = await rig.fail('search', { query: ['ok', '(unclosed'], regex: true })
    assert.match(text, /^bad-input: query\[1\] is not a valid regular expression: /)
    assert.ok(text.length < 400)
    assert.match(await rig.fail('search', { query: '[', regex: true }), /^bad-input/)
    assert.match(await rig.fail('search', { query: 'a', regex: 'yes' }), /^bad-input: regex must be true or false/)
    assert.equal(lookups, before)
  })

  test('an identity escape that the u flag refuses works: no u flag', async t => {
    const rig = await rigOf(t, { 'a.txt': 'a-b\n' })
    if (rig === undefined) return
    assert.deepEqual(places(await rig.call('search', { query: 'a\\-b', regex: true })), ['a.txt:1:1'])
  })
})

describe('search regex: a slow pattern', { timeout: 60_000 }, () => {
  const bad = { 'a.txt': `${'a'.repeat(40)}b\n` }

  const run = async (t: TestContext, query: string | string[]) => {
    // A 5 s scan deadline, not 1 s: the stat below must reach the server while the scan still runs, also on a slow runner.
    const rig = await rigOf(t, bad, { limits: { regexFileMs: 5_000 } })
    if (rig === undefined) return
    let settled = false
    const call = rig.fail('search', { query, regex: true }).finally(() => void (settled = true))
    await new Promise(go => setTimeout(go, 200))
    // Proof by order, not by clock: the stat answers while the scan has not ended, so the scan did not block it.
    // The describe timeout fails a scan that never ends.
    const stat = await rig.call('stat', { path: 'a.txt' })
    assert.equal(settled, false, 'the scan ended before the stat answered')
    assert.equal(stat.type, 'file')
    assert.equal(await call, `bad-input: ${REGEX_SLOW}`)
    // The next regex search starts a new worker and works.
    assert.deepEqual(places(await rig.call('search', { query: 'b$', regex: true })), ['a.txt:1:41'])
  }

  test('(a+)+$ on 40 a and a b: the call fails, a stat answers at once, the next search works', async t => {
    await run(t, '(a+)+$')
  })

  test('20 such patterns in one array', async t => {
    await run(
      t,
      Array.from({ length: 20 }, (_, i) => `(a+)+${'c'.repeat(i + 1)}`),
    )
  })

  test('the fixed texts hold no path or file text', () => {
    for (const text of [REGEX_SLOW, REGEX_FAILED])
      assert.match(text, /^the regular expression [a-z ]+: simplify it or search literal text$/)
  })
})
