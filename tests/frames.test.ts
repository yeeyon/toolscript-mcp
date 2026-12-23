// Frame polling with no new API (issue #287, criteria 6 and 7): the program of docs/configuration.md over a mock that
// gives frames, and the caps that end a loop of snapshots.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_RUN_ATTACHMENTS } from '../src/core/protocol.ts'
import { ROOT, docProgram, host, png, sha256, shown, valueOf } from './images-rig.ts'

const mockWith = (frames: readonly Buffer[]): string => {
  const mock = fs.mkdtempSync(path.join(ROOT, 'mock-'))
  fs.writeFileSync(path.join(mock, 'frames.json'), JSON.stringify(frames.map(f => f.toString('base64'))))
  return mock
}

describe('frames', () => {
  test('6: the docs program keeps each changed frame with its time, and they all show', async () => {
    // Six frames: 2 equals 3 and 4 equals 5, so four differ from the one before.
    const [a, b, c, d] = [png(1), png(2), png(3), png(4)]
    const h = await host({ mock: mockWith([a, b, b, c, c, d]) })
    const ran = await h.run(docProgram('mcp__cam__snapshot'))
    const picked = valueOf(ran) as { at: string }[]
    assert.equal(picked.length, 4)
    const times = picked.map(p => p.at)
    assert.deepEqual(times, [...times].sort())
    assert.ok(times.every(t => !Number.isNaN(Date.parse(t))))
    assert.deepEqual(shown(ran), [a, b, c, d].map(sha256))
  })

  test('7: after 64 frames the next ones have an error, and the run ends', async () => {
    const h = await host({ mock: mockWith([png(5)]) })
    const out = valueOf(
      await h.run(
        'const got = []\nfor (let i = 0; i < 70; i++) got.push((await call("mcp__cam__snapshot", {})).attachments[0])\nreturn got.map(f => f.error === undefined)',
      ),
    )
    assert.deepEqual(out, [...Array(MAX_RUN_ATTACHMENTS).fill(true), ...Array(70 - MAX_RUN_ATTACHMENTS).fill(false)])
    assert.equal(h.made().length, MAX_RUN_ATTACHMENTS)
  })

  test('7: the time limit ends a slow poll, and every written file is whole', async () => {
    const frame = png(6, 4000)
    const h = await host({ mock: mockWith([frame]), timeoutSeconds: 5 })
    const ran = await h.run('for (;;) {\n  await call("mcp__cam__snapshot", {})\n  await sleep(1000)\n}')
    assert.equal(ran.isError, true)
    assert.match(ran.text, /^Error: timeout after 5000 ms/)
    const made = h.made()
    assert.ok(made.length >= 1)
    for (const file of made) assert.equal(sha256(fs.readFileSync(file)), sha256(frame))
  })
})
