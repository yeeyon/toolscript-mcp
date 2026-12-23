// `read_image` of the built-in Workspace (issue #287, criteria 1 to 5): the exact bytes of an image file of the
// project reach a program, a downstream tool and the model, and each refusal writes no file.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { LIMITS } from '../src/core/workspace.ts'
import { GIF, JPEG, WEBP, docProgram, host, png, sha256, shown, valueOf } from './images-rig.ts'

const PNG = png(7, 64)
const READ = (name: string) => `await call("mcp__workspace__read_image", { path: ${JSON.stringify(name)} })`
const caught = (name: string) => `try { ${READ(name)}; return "read" } catch (e) { return e.message }`

describe('read_image', () => {
  test('1: a PNG, JPEG, GIF and WebP file come back with their exact bytes, type and size', async () => {
    const files = { 'a.png': PNG, 'b.jpg': JPEG, 'c.gif': GIF, 'd.webp': WEBP, 'named.txt': PNG }
    const h = await host({ files })
    const types = { 'a.png': 'png', 'b.jpg': 'jpeg', 'c.gif': 'gif', 'd.webp': 'webp', 'named.txt': 'png' }
    for (const [name, type] of Object.entries(types)) {
      const bytes = files[name as keyof typeof files]
      const got = valueOf(
        await h.run(
          `const s = ${READ(name)}\nconst f = s.attachments[0]\nreturn { v: s.value, f: { ...f, file: 0 }, data: await readFile(f.file, "base64") }`,
        ),
      )
      const mimeType = `image/${type}`
      assert.equal(sha256(Buffer.from(got.data, 'base64')), sha256(bytes), name)
      assert.deepEqual(got.v, { path: name, mimeType, bytes: bytes.length, hash: `sha256:${sha256(bytes)}` })
      assert.deepEqual(got.f, { type: 'image', mimeType, bytes: bytes.length, file: 0 })
    }
  })

  test('search_tools finds it for a screenshot', async () => {
    const h = await host({})
    for (const query of ['show a screenshot', 'read image png']) {
      const found = await h.client.callTool({ name: 'search_tools', arguments: { query } })
      assert.match((found.content as { text: string }[])[0]!.text, /mcp__workspace__read_image/, query)
    }
  })

  test('2: the docs program passes a project PNG to a tool and shows it, with no base64 in the text', async () => {
    const h = await host({ files: { 'docs/diagram.png': PNG } })
    const code = docProgram('mcp__workspace__read_image').replaceAll('mcp__vision__ocr', 'mcp__cam__ocr')
    const ran = await h.run(code)
    assert.equal(ran.isError, false, ran.text)
    assert.equal(h.mockLog().find(l => l.sha256 !== undefined)?.sha256, sha256(PNG))
    assert.ok(!ran.text.includes(PNG.toString('base64').slice(0, 24)), ran.text)
    assert.deepEqual(shown(ran), [sha256(PNG)])
    assert.ok(!h.logs.join('\n').includes(PNG.toString('base64').slice(0, 24)), 'none on stderr')
  })

  test('3: each refusal has its code and writes no file', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(LIMITS.readBytes + 1 - PNG.length)])
    const h = await host({
      files: {
        'big.png': big,
        'text.png': 'not an image',
        'a.bmp': Buffer.from('BM\x36\x00\x00\x00', 'latin1'),
        'empty.png': '',
        '.env': PNG,
        '.toolscript-mcp/hints/x.png': PNG,
        'ok/a.png': PNG,
      },
    })
    const outside = path.join(path.dirname(h.project), 'outside.png')
    fs.writeFileSync(outside, PNG)
    fs.symlinkSync(path.join(h.project, 'ok'), path.join(h.project, 'link'), 'junction')
    const refused: [string, RegExp][] = [
      ['big.png', /^too-large:/],
      ['text.png', /^not-image:/],
      ['a.bmp', /^not-image:/],
      ['empty.png', /^not-image:/],
      ['../outside.png', /^bad-path:/],
      [outside, /^bad-path:/],
      ['link/a.png', /^link:/],
      ['.env', /^excluded:/],
      ['.toolscript-mcp/hints/x.png', /^refused: .*toolscript-mcp/s],
    ]
    for (const [name, expected] of refused) assert.match(valueOf(await h.run(caught(name))), expected, name)
    assert.deepEqual(h.made(), [])
  })

  test('4: a deny rule refuses read_image, and one on the next tool refuses the forward with no call', async () => {
    const denied = await host({
      files: { 'a.png': PNG },
      policy: [{ match: 'mcp__workspace__read_image', action: 'deny' }],
    })
    const first = await denied.run(caught('a.png'))
    assert.match(first.text, /mcp__workspace__read_image/)
    assert.deepEqual(denied.made(), [])

    const h = await host({ files: { 'a.png': PNG }, policy: [{ match: 'mcp__cam__ocr', action: 'deny' }] })
    const out = await h.run(
      `const s = ${READ('a.png')}\nconst image = await readFile(s.attachments[0].file, "base64")\ntry { await call("mcp__cam__" + "ocr", { image }); return "sent" } catch (e) { return e.message }`,
    )
    assert.match(valueOf(out), /mcp__cam__ocr/)
    assert.deepEqual(h.mockLog(), [], 'no call reached the mock')
  })

  test('5: read on a PNG names read_image, and another binary file keeps its text', async () => {
    const h = await host({ files: { 'a.png': PNG, 'a.bin': Buffer.from([1, 0, 2]) } })
    const read = (name: string) =>
      h.run(`try { await call("mcp__workspace__read", { path: "${name}" }) } catch (e) { return e.message }`)
    const text = 'binary: the file has a NUL byte, so it is not text'
    assert.equal(valueOf(await read('a.bin')), text)
    assert.equal(valueOf(await read('a.png')), `${text}. For an image, call mcp__workspace__read_image`)
  })
})
