// The negative cases of images in run_code (issue #287, criteria 8 to 12): a wrong type, a forged or changed file,
// another session, the untrusted mark and a cancel. Criterion 13 is tests/attachments.test.ts and the golden bytes of
// tests/upstream-golden.test.ts.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { JPEG, ROOT, host, png, sha256, shown, valueOf } from './images-rig.ts'

const PNG = png(9, 32)
const READ = '(await call("mcp__workspace__read_image", { path: "a.png" })).attachments[0].file'
const wrapped = (text: string): boolean => /^<<[0-9a-f]{32}>> \[UNTRUSTED /.test(text)
const mockWith = (name: string, value: unknown): string => {
  const mock = fs.mkdtempSync(path.join(ROOT, 'mock-'))
  fs.writeFileSync(path.join(mock, name), JSON.stringify(value))
  return mock
}

describe('images, negative cases', () => {
  test('8: a block of a wrong or unknown type is a file, does not show, and says why', async () => {
    const blocks = [
      {
        type: 'image',
        mimeType: 'image/png',
        data: JPEG.toString('base64'),
        why: /does not hold an image of its type/,
      },
      { type: 'image', mimeType: 'text/html', data: Buffer.from('<b>x</b>').toString('base64'), why: /only PNG/ },
    ]
    for (const { why, ...block } of blocks) {
      const h = await host({ mock: mockWith('block.json', block) })
      const ran = await h.run('return (await call("mcp__cam__block", {})).attachments[0]')
      assert.equal(valueOf(ran).bytes, Buffer.from(block.data, 'base64').length)
      assert.deepEqual(shown(ran), [])
      assert.match(ran.text, why)
    }
  })

  test('9: readFile refuses a forged or changed file, and a forged reference does not show', async () => {
    const h = await host({ files: { 'a.png': PNG } })
    const forged = await h.run(
      [
        `const file = ${READ}`,
        'const saved = await saveFile("fake.png", "\\x89PNG")',
        `const project = ${JSON.stringify('PROJECT')}`,
        'const dir = file.slice(0, -file.split(/[\\\\/]/).pop().length)',
        'const tries = [saved, project, dir + ".." + "/" + "x.png", "/etc/hosts"]',
        'const refused = []',
        'for (const t of tries) try { await readFile(t, "base64"); refused.push("read") } catch (e) { refused.push("no") }',
        'await saveFile(file.split(/[\\\\/]/).pop(), "written over")',
        'try { await readFile(file, "base64"); refused.push("read") } catch (e) { refused.push(e.message.includes("no longer holds") ? "changed" : e.message) }',
        'return { refused, images: [saved, project, file].map(f => ({ type: "image", mimeType: "image/png", file: f })) }',
      ]
        .join('\n')
        .replace('"PROJECT"', JSON.stringify(path.join(h.project, 'a.png'))),
    )
    assert.deepEqual(valueOf(forged).refused, ['no', 'no', 'no', 'no', 'changed'])
    assert.deepEqual(shown(forged), [])
    assert.match(forged.text, /3 returned images are not shown/)
  })

  test('10: a second session cannot read or show the file of the first', async () => {
    const first = await host({ files: { 'a.png': PNG } })
    const file = valueOf(await first.run(`return ${READ}`))
    assert.equal(sha256(fs.readFileSync(file)), sha256(PNG))
    const second = await host({ files: { 'a.png': PNG } })
    const out = await second.run(
      [
        `const file = ${JSON.stringify(file)}`,
        'const got = []',
        'for (const enc of [undefined, "base64"]) try { await readFile(file, enc); got.push("read") } catch { got.push("no") }',
        'return { got, image: { type: "image", mimeType: "image/png", file } }',
      ].join('\n'),
    )
    assert.deepEqual(valueOf(out).got, ['no', 'no'])
    assert.deepEqual(shown(out), [])
  })

  test('11: an image of an untrusted source keeps its mark in a later run', async () => {
    const h = await host({
      files: { 'a.png': PNG },
      mock: mockWith('frames.json', [PNG.toString('base64')]),
      untrustedServer: true,
    })
    // The later run calls no server, so only the mark of the file can wrap its result.
    const reread = (file: string) => h.run(`return (await readFile(${JSON.stringify(file)}, "base64")).length`)
    for (const source of ['(await call("mcp__cam__snapshot", {})).attachments[0].file', READ]) {
      const got = await h.run(`return ${source}`)
      assert.ok(wrapped(got.text), got.text)
      const later = await reread(valueOf(got))
      assert.ok(wrapped(later.text), later.text)
    }
  })

  test('11: read_image gets the mark that read gets', async () => {
    const h = await host({ files: { 'a.png': PNG, 'a.txt': 'x' } })
    const read = await h.run('await call("mcp__workspace__read", { path: "a.txt" })\nreturn 1')
    const image = await h.run('await call("mcp__workspace__read_image", { path: "a.png" })\nreturn 1')
    assert.equal(wrapped(image.text), wrapped(read.text))
    assert.ok(wrapped(image.text))
  })

  test(
    '12: a cancel ends the run, the mock gets it, and no file differs from its record',
    { timeout: 30_000 },
    async t => {
      const h = await host({ files: { 'a.png': PNG } })
      const stop = new AbortController()
      const running = h.run(
        `await Promise.all([call("mcp__workspace__read_image", { path: "a.png" }), call("mcp__cam__slow", {})])`,
        stop.signal,
      )
      // Each wait also ends when the test is out of time, so a missing event fails the test and leaves no timer.
      const until = async (seen: () => boolean) => {
        while (!seen()) {
          assert.ok(!t.signal.aborted, 'out of time')
          await new Promise(r => setTimeout(r, 20))
        }
      }
      // Cancel once the mock holds the slow call and the image is written.
      await until(() => h.mockLog().some(l => l.tool === 'slow') && h.made().length > 0)
      stop.abort()
      await assert.rejects(running)
      await until(() => h.mockLog().some(l => l.event === 'cancelled'))
      for (const file of h.made()) assert.equal(sha256(fs.readFileSync(file)), sha256(PNG))
    },
  )
})
