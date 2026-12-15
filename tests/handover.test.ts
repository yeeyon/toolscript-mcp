// The pure parts of the OAuth handover file: its name and the chain of tokens that count.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HANDOVER_HOPS, followChain, handoverName, isHandoverName, isTempName } from '../src/core/handover.ts'

const DIGEST = 'a'.repeat(64)

test('the name is the store file, 16 hex digits of the digest and .next', () => {
  assert.equal(handoverName('s-0123456789abcdef.json', DIGEST), `s-0123456789abcdef.json.${'a'.repeat(16)}.next`)
})

test('isHandoverName accepts the handover files of one store file and nothing else', () => {
  const base = 's-0123456789abcdef.json'
  assert.equal(isHandoverName(base, handoverName(base, DIGEST)), true)
  for (const name of [
    base,
    `${base}.lock`,
    `${base}.${'a'.repeat(15)}.next`,
    `${base}.${'A'.repeat(16)}.next`,
    `other.json.${'a'.repeat(16)}.next`,
  ])
    assert.equal(isHandoverName(base, name), false, name)
})

const files = (map: Record<string, string>) => async (refresh: string) =>
  map[refresh] === undefined ? undefined : { refresh_token: map[refresh] }

test('followChain follows the files from the store tokens and ends at the first step with no file', async () => {
  const chain = await followChain({ refresh_token: 'a' }, files({ a: 'b', b: 'c' }))
  assert.deepEqual(
    chain.map(t => t.refresh_token),
    ['a', 'b', 'c'],
  )
  assert.deepEqual(await followChain({ refresh_token: 'a' }, files({})), [{ refresh_token: 'a' }])
})

test('followChain stops at tokens with no refresh token, at a file that names its own token and at the hop cap', async () => {
  assert.deepEqual(await followChain({}, files({ a: 'b' })), [{}])
  assert.deepEqual(await followChain({ refresh_token: 'a' }, files({ a: 'a' })), [{ refresh_token: 'a' }])
  const long = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`t${i}`, `t${i + 1}`]))
  const chain = await followChain({ refresh_token: 't0' }, files(long))
  assert.equal(chain.length, HANDOVER_HOPS + 1)
})

test('followChain ends at a refresh token that is already in the chain', async () => {
  const chain = await followChain({ refresh_token: 'a' }, files({ a: 'b', b: 'a' }))
  assert.deepEqual(
    chain.map(t => t.refresh_token),
    ['a', 'b'],
  )
})

test('isTempName takes the temp files of one store file and of its handover files only', () => {
  const base = 's-0123456789abcdef.json'
  const id = '0f0f0f0f-0f0f-0f0f-0f0f-0f0f0f0f0f0f'
  assert.equal(isTempName(base, `${base}.${id}.tmp`), true)
  assert.equal(isTempName(base, `${base}.${'a'.repeat(16)}.next.${id}.tmp`), true)
  for (const name of [base, `${base}.lock`, `${base}.${id}`, `${base}.x.tmp`, `t-0123456789abcdef.json.${id}.tmp`])
    assert.equal(isTempName(base, name), false, name)
})
