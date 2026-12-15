// The sweep of an OAuth store file after a save that works: its handover files go, except the one named for the
// refresh token that the store now holds, and so do its old temp files. No other file is touched.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { handoverName } from '../src/core/handover.ts'
import { sweepHandovers } from '../src/host/oauth.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-sweep-test-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const STORE = 's-0123456789abcdef.json'
const nameFor = (base: string, token: string) => handoverName(base, createHash('sha256').update(token).digest('hex'))

test('a sweep keeps the handover file named for the refresh token that the store now holds', async () => {
  const folder = fs.mkdtempSync(path.join(dir, 'a-'))
  const live = nameFor(STORE, 'L')
  const dead = nameFor(STORE, 'old')
  const otherStore = nameFor('t-0123456789abcdef.json', 'old')
  for (const name of [STORE, live, dead, otherStore]) fs.writeFileSync(path.join(folder, name), '{}')
  await sweepHandovers(path.join(folder, STORE), 'L')
  assert.deepEqual(fs.readdirSync(folder).sort(), [STORE, live, otherStore].sort())
  await sweepHandovers(path.join(folder, STORE), undefined)
  assert.deepEqual(fs.readdirSync(folder).sort(), [STORE, otherStore].sort())
})
