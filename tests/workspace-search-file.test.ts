// Workspace `search` with a file in `path`: one file is searched, with the refusals of `read`. Real temp trees.

import { describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { LIMITS } from '../src/core/workspace.ts'
import { codeOf, marker, open, rm, tempDir, trySymlink, write, type Rig, type RigOptions } from './workspace-rig.ts'

const win = process.platform === 'win32'
const mac = process.platform === 'darwin'

const folders = (t: TestContext) => {
  const dirs: string[] = []
  t.after(() => dirs.forEach(rm))
  return (): string => {
    const dir = tempDir()
    dirs.push(dir)
    return dir
  }
}

const rigOf = async (t: TestContext, root: string, options: RigOptions = {}): Promise<Rig | undefined> => {
  const opened = await open(root, options)
  if ('unavailable' in opened) {
    if (mac) return void t.skip(`Workspace is unavailable on macOS: ${opened.unavailable}`)
    assert.fail(`Workspace is unavailable: ${opened.unavailable}`)
  }
  t.after(() => opened.rig.close())
  return opened.rig
}

const tree = (root: string) =>
  write(root, {
    'a.ts': 'needle one\nnothing\nNeedle two needle three\n',
    'src/core/hints.ts': 'export const hint = 1 // needle\n',
    'src/other.ts': 'needle\n',
    'notes.md': 'needle in notes\n',
    'long.txt': `needle ${'x'.repeat(1000)}\n`,
  })

describe('search with a file in path', () => {
  test('searches that one file with the result of a folder search of its parent, and options hold', async t => {
    const root = folders(t)()
    tree(root)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const one = await rig.call('search', { query: 'needle', path: 'src/core/hints.ts' })
    const parent = await rig.call('search', { query: 'needle', path: 'src/core', include: ['src/core/hints.ts'] })
    assert.deepEqual(one, parent)
    assert.deepEqual(one, {
      matches: [{ path: 'src/core/hints.ts', line: 1, column: 26, text: 'export const hint = 1 // needle' }],
      truncated: false,
      filesScanned: 1,
      skipped: 0,
    })
    const cutText = await rig.call('search', { query: 'needle', path: 'long.txt' })
    assert.equal(cutText.matches[0].text.length, LIMITS.lineChars)
    const none = await rig.call('search', { query: 'absent', path: 'a.ts' })
    assert.deepEqual(none, { matches: [], truncated: false, filesScanned: 1, skipped: 0 })
    const many = await rig.call('search', { query: ['needle', 'one'], path: 'a.ts', ignoreCase: true })
    assert.deepEqual(
      many.matches.map((m: { query: string; line: number; column: number }) => [m.query, m.line, m.column]),
      [
        ['needle', 1, 1],
        ['one', 1, 8],
        ['needle', 3, 1],
        ['needle', 3, 12],
      ],
    )
    const limited = await rig.call('search', { query: 'needle', path: 'a.ts', ignoreCase: true, maxMatches: 1 })
    assert.equal(limited.matches.length, 1)
    assert.equal(limited.truncated, true)
    assert.equal(limited.filesScanned, 1)
  })

  test('an excluded file is refused as read refuses it, never an empty result', async t => {
    const root = folders(t)()
    const secret = marker()
    write(root, { '.env': secret, 'private.txt': secret, '.git/config': secret })
    const rig = await rigOf(t, root, { exclude: ['private.txt'] })
    if (rig === undefined) return
    for (const p of ['.env', 'private.txt', '.git/config']) {
      const message = await rig.fail('search', { query: 'SECRET', path: p })
      assert.equal(codeOf(message), 'excluded', p)
      assert.equal(message, await rig.fail('read', { path: p }), p)
      assert.ok(!message.includes(secret))
    }
    const upper = path.join(root, '.ENV')
    if (fs.existsSync(upper))
      assert.equal(codeOf(await rig.fail('search', { query: 'SECRET', path: '.ENV' })), 'excluded')
  })

  test('a file hidden by .gitignore or inside a skipped folder is searched when named', async t => {
    const root = folders(t)()
    write(root, { '.gitignore': 'ignored.txt\n', 'ignored.txt': 'needle\n', 'node_modules/p/i.js': 'needle\n' })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.equal((await rig.call('search', { query: 'needle' })).matches.length, 0)
    for (const p of ['ignored.txt', 'node_modules/p/i.js']) {
      const r = await rig.call('search', { query: 'needle', path: p })
      assert.equal(r.matches.length, 1, p)
      assert.equal(r.filesScanned, 1, p)
    }
  })

  // The `max + 1` cap of readCapped, for a file that grows after its size check, is proved in workspace-fs.test.ts.
  test('a file over 1 MiB, with a NUL byte or not UTF-8 is skipped', async t => {
    const root = folders(t)()
    write(root, {
      'big.txt': `needle${'y'.repeat(LIMITS.searchFileBytes)}`,
      'bin.dat': Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0, 1]),
      'bad.txt': Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0xff, 0xfe]),
    })
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    for (const p of ['big.txt', 'bin.dat', 'bad.txt']) {
      assert.deepEqual(await rig.call('search', { query: 'needle', path: p }), {
        matches: [],
        truncated: false,
        filesScanned: 0,
        skipped: 1,
      })
    }
  })

  test('a link, a hard link, a link in a parent part and a link outside are refused as read refuses them', async t => {
    const dirs = folders(t)
    const root = dirs()
    const outside = dirs()
    const secret = marker()
    write(root, { 'real.txt': 'needle\n', 'inside/f.txt': 'needle\n' })
    write(outside, { 'secret.txt': secret })
    const made = {
      file: trySymlink(path.join(outside, 'secret.txt'), path.join(root, 'lnk-file'), 'file'),
      inner: trySymlink(path.join(root, 'real.txt'), path.join(root, 'lnk-real'), 'file'),
      dir: trySymlink(outside, path.join(root, 'lnk-dir'), win ? 'junction' : 'dir'),
    }
    fs.linkSync(path.join(root, 'real.txt'), path.join(root, 'hard.txt'))
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const paths = ['hard.txt', 'real.txt']
    if (made.file) paths.push('lnk-file')
    if (made.inner) paths.push('lnk-real')
    if (made.dir) paths.push('lnk-dir/secret.txt')
    for (const p of paths) {
      const read = await rig.fail('read', { path: p }).catch(() => undefined)
      const searched = await rig.client.callTool({ name: 'search', arguments: { query: 'needle', path: p } })
      const text = JSON.stringify(searched)
      assert.ok(!text.includes(secret), p)
      if (read === undefined) continue
      assert.equal(searched.isError, true, p)
      assert.equal((searched.content as { text: string }[])[0]!.text, read, p)
    }
    assert.equal(codeOf(await rig.fail('search', { query: 'needle', path: 'hard.txt' })), 'hard-link')
  })

  test('a file swapped for a link between the opens is refused or missing, never followed', async t => {
    const dirs = folders(t)
    const root = dirs()
    const outside = dirs()
    const secret = marker()
    write(root, { 'f.txt': 'needle\n' })
    write(outside, { 'secret.txt': secret })
    let step = -1
    let at = 0
    let swapped = false
    const rig = await rigOf(t, root, {
      hook: () => {
        if (at++ !== step || swapped) return
        swapped = true
        fs.rmSync(path.join(root, 'f.txt'))
        if (!trySymlink(path.join(outside, 'secret.txt'), path.join(root, 'f.txt'), 'file'))
          fs.writeFileSync(path.join(root, 'f.txt'), 'needle\n')
      },
    })
    if (rig === undefined) return
    for (step = 0; step < 8; step++) {
      at = 0
      swapped = false
      fs.rmSync(path.join(root, 'f.txt'), { force: true })
      fs.writeFileSync(path.join(root, 'f.txt'), 'needle\n')
      const r = await rig.client.callTool({ name: 'search', arguments: { query: 'SECRET', path: 'f.txt' } })
      assert.ok(!JSON.stringify(r).includes(secret), `step ${step}`)
      if (r.isError === true)
        assert.match(
          codeOf((r.content as { text: string }[])[0]!.text),
          /^(link|not-found|not-file|not-folder|root-changed|io)$/,
        )
    }
  })

  test('a path outside the root, a missing path, a path below a file and the root answer as a folder path does', async t => {
    const root = folders(t)()
    tree(root)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const bad = ['../x', win ? 'C:\\x' : '/x', 'missing.ts', 'a.ts/x']
    for (const p of bad) {
      const searched = await rig.fail('search', { query: 'needle', path: p })
      assert.equal(searched, await rig.fail('list', { path: p }), p)
    }
    assert.equal(codeOf(await rig.fail('search', { query: 'needle', path: '../x' })), 'bad-path')
    const rootRun = await rig.call('search', { query: 'needle', path: '.' })
    assert.ok(rootRun.filesScanned > 1)
  })

  test('include that matches the file searches it, and one that does not gives an empty result', async t => {
    const root = folders(t)()
    tree(root)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const yes = await rig.call('search', { query: 'needle', path: 'src/core/hints.ts', include: ['src/**/*.ts'] })
    assert.equal(yes.filesScanned, 1)
    for (const include of [['*.md'], ['hints.ts']]) {
      assert.deepEqual(await rig.call('search', { query: 'needle', path: 'src/core/hints.ts', include }), {
        matches: [],
        truncated: false,
        filesScanned: 0,
        skipped: 0,
      })
    }
  })

  test('other spellings of the path follow the folder path check', async t => {
    const root = folders(t)()
    tree(root)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    const plain = await rig.call('search', { query: 'needle', path: 'src/core/hints.ts' })
    const spellings = ['src/core/hints.ts/', './src/core/hints.ts', ...(win ? ['src\\core\\hints.ts'] : [])]
    for (const s of spellings) {
      const folderLike = s.replace('hints.ts', '').replace(/\/?\\?$/, '') || '.'
      const asFolder = await rig.client.callTool({
        name: 'search',
        arguments: { query: 'needle', path: folderLike + (s.endsWith('/') ? '/' : '') },
      })
      const got = await rig.client.callTool({ name: 'search', arguments: { query: 'needle', path: s } })
      if (got.isError !== true) assert.deepEqual(got.structuredContent, plain, s)
      else
        assert.equal(
          codeOf((got.content as { text: string }[])[0]!.text),
          codeOf(asFolder.isError === true ? (asFolder.content as { text: string }[])[0]!.text : 'ok'),
          s,
        )
    }
  })

  test('a FIFO named in path is not-file', async t => {
    if (win) return void t.skip('no FIFO on Windows')
    const root = folders(t)()
    try {
      execFileSync('mkfifo', [path.join(root, 'pipe')], { windowsHide: true })
    } catch {
      return void t.skip('mkfifo is not available')
    }
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.equal(codeOf(await rig.fail('search', { query: 'needle', path: 'pipe' })), 'not-file')
  })

  test('list with a file path is not-folder', async t => {
    const root = folders(t)()
    tree(root)
    const rig = await rigOf(t, root)
    if (rig === undefined) return
    assert.equal(codeOf(await rig.fail('list', { path: 'a.ts' })), 'not-folder')
  })
})
