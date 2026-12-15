// The lock of an OAuth refresh across processes: rounds of 2 and 6 processes over one and two stores, slow and silent endpoints.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { HANDOVER_HOPS } from '../src/core/handover.ts'
import { REFRESH_TIMEOUT_MS } from '../src/host/oauth.ts'
import {
  PONG,
  cleanup,
  until,
  setup,
  group,
  round,
  requests,
  revocations,
  stop,
  type Fake,
  type Setup,
} from './oauth-lock-util.ts'

after(cleanup)

// The races of a takeover are proven in tests/oauthlock.test.ts with no process. Here a round is the plain contention
// of N live processes, so a few rounds show it.
const ROUNDS = 4

/** Every name in the store folder. */
const readdirNames = (s: Setup): string[] => fs.readdirSync(path.dirname(s.files[0] ?? '')).sort()

describe('processes that share one store', { timeout: 180_000 }, () => {
  for (const n of [2, 6]) {
    test(`${n} processes, ${ROUNDS} rounds: one refresh request each round, no revocation, the store keeps the newest tokens`, async () => {
      const s = await setup()
      const [fake] = s.fakes as [Fake]
      const children = await group(s, n)
      for (let i = 0; i < ROUNDS; i++) {
        const before = requests(fake)
        const { lines } = await round(s, children)
        assert.equal(revocations(s), 0, `round ${i}: the server revoked the grant ${revocations(s)} times`)
        assert.deepEqual(
          lines.map(l => l.text),
          Array(n).fill(PONG),
          `round ${i}`,
        )
        assert.equal(requests(fake) - before, 1, `round ${i}: one refresh request`)
        assert.equal(s.storedRefresh(), fake.seen.lastRefresh, `round ${i}: the store holds the newest tokens`)
        assert.deepEqual(s.leftovers(), [], `round ${i}: a lock file stayed`)
      }
      await stop(children)
    })
  }

  test('6 processes, the store refuses every rename: the tokens go on in handover files, and no used refresh token is sent twice', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    let children = await group(s, 6)
    for (const c of children) c.block()
    const pongs = Array(6).fill(PONG)
    const why = () => children.map(c => c.stderr()).join('')
    // The proof is by order: each round ends only when all 6 processes have their answer, and each assert reads what the
    // fake recorded. No wait and no time bound is asserted.
    // a. Round 1, store blocked in all 6.
    const used = s.fileRefresh()
    let before = requests(fake)
    let { lines } = await round(s, children)
    assert.deepEqual(
      lines.map(l => l.text),
      pongs,
      why(),
    )
    assert.equal(requests(fake) - before, 1, 'a: one refresh request')
    assert.equal(revocations(s), 0, 'a: no revocation')
    assert.equal(s.fileRefresh(), used, 'a: the store file still holds the used token')
    assert.equal(s.storedRefresh(), fake.seen.lastRefresh, 'a: the resolver gives the token that the fake issued last')
    assert.deepEqual(s.leftovers(), [], 'a: only the handover chain is beside the store')
    // b. Round 2, still blocked: the chain has two files.
    before = requests(fake)
    ;({ lines } = await round(s, children))
    assert.deepEqual(
      lines.map(l => l.text),
      pongs,
      why(),
    )
    assert.equal(requests(fake) - before, 1, 'b: one refresh request')
    assert.equal(revocations(s), 0, 'b: no revocation')
    assert.equal(s.fileRefresh(), used, 'b: the store file still holds the used token')
    assert.equal(s.storedRefresh(), fake.seen.lastRefresh, 'b: the resolver follows the chain')
    assert.equal(s.handovers().length, 2, 'b: a handover file for each used token')
    // c. All 6 stop, 6 new ones start with the store still blocked: the tokens outlive the holder.
    await stop(children)
    before = requests(fake)
    children = await group(s, 6)
    for (const c of children) c.block()
    for (const c of children) c.go()
    await Promise.all(children.map(c => c.ended()))
    assert.deepEqual(
      children.flatMap(c => c.lines().map(l => l.text)),
      pongs,
      why(),
    )
    assert.equal(requests(fake) - before, 0, 'c: no refresh request')
    // d. The store is free again: the next refresh saves the newest tokens and removes the handover files. This is the one
    // save of the test that is not refused by the injection, so a real program that blocks the store at that moment
    // fails d, as it did in the original CI run. The messages say so: d is the only step with that exposure.
    const exposed =
      ' (step d makes the one save that the test does not refuse: a real program that held the store open then fails it, not the handover)'
    for (const c of children) c.block(false)
    before = requests(fake)
    ;({ lines } = await round(s, children))
    assert.deepEqual(
      lines.map(l => l.text),
      pongs,
      why(),
    )
    assert.equal(requests(fake) - before, 1, `d: one refresh request${exposed}`)
    assert.equal(s.fileRefresh(), fake.seen.lastRefresh, `d: the store file holds the newest token${exposed}`)
    assert.deepEqual(
      readdirNames(s),
      s.files.map(f => path.basename(f)),
      `d: no handover, lock, claim or temp file${exposed}`,
    )
    // e. The fake saw each refresh token in at most one request, and revoked nothing.
    const sent = fake.seen.tokens.filter(f => f.get('grant_type') === 'refresh_token').map(f => f.get('refresh_token'))
    assert.equal(new Set(sent).size, sent.length, 'e: a refresh token was sent twice')
    assert.equal(revocations(s), 0, 'e: no revocation')
    await stop(children)
  })

  test('6 processes, the store refuses every rename through more refreshes than the chain follows: none is lost or sent twice', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    const children = await group(s, 6)
    for (const c of children) c.block()
    const why = () => children.map(c => c.stderr()).join('')
    // Rounds 1 to HANDOVER_HOPS fill the chain, one refresh request each. By order: each round ends when all 6 have their answer.
    for (let i = 1; i <= HANDOVER_HOPS; i++) {
      const before = requests(fake)
      const { lines } = await round(s, children)
      assert.deepEqual(
        lines.map(l => l.text),
        Array(6).fill(PONG),
        `round ${i}: ${why()}`,
      )
      assert.equal(requests(fake) - before, 1, `round ${i}: one refresh request`)
    }
    assert.equal(s.handovers().length, HANDOVER_HOPS)
    // Two more rounds with the chain full: no refresh starts, so no refresh token is used up, and the reason is named.
    for (const i of [1, 2]) {
      const before = requests(fake)
      const { lines } = await round(s, children)
      assert.equal(lines.length, 6)
      for (const l of lines)
        assert.match(l.text, /could not refresh the OAuth token: .*blocked by another program/, l.text)
      assert.equal(requests(fake) - before, 0, `full round ${i}: no refresh request`)
    }
    assert.equal(revocations(s), 0, 'no revocation')
    // The store is free again: the chain folds, the refresh goes on, and every process is on the newest tokens.
    for (const c of children) c.block(false)
    const before = requests(fake)
    const { lines } = await round(s, children)
    assert.deepEqual(
      lines.map(l => l.text),
      Array(6).fill(PONG),
      why(),
    )
    assert.equal(requests(fake) - before, 1, 'one refresh request once the store takes the tokens')
    assert.equal(s.fileRefresh(), fake.seen.lastRefresh, 'the store file holds the newest token')
    assert.deepEqual(s.handovers(), [], 'no handover file is left')
    const sent = fake.seen.tokens.filter(f => f.get('grant_type') === 'refresh_token').map(f => f.get('refresh_token'))
    assert.equal(new Set(sent).size, sent.length, 'a refresh token was sent twice')
    assert.equal(revocations(s), 0, 'no revocation')
    await stop(children)
  })

  test('a call with a working token sends no refresh and makes no lock file', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    const children = await group(s, 2)
    for (const c of children) c.go()
    await Promise.all(children.map(c => c.ended()))
    assert.equal(requests(fake), 0)
    assert.deepEqual(s.leftovers(), [])
    await stop(children)
  })

  test('6 processes over 2 stores: one request for each store, and a store never waits for the other', async () => {
    const s = await setup(2)
    const [a, b] = s.fakes as [Fake, Fake]
    const children = await group(s, 6)
    for (let i = 0; i < 3; i++) {
      const before = [requests(a), requests(b)]
      const { lines } = await round(s, children)
      assert.deepEqual(
        lines.map(l => l.text),
        Array(12).fill(PONG),
      )
      assert.deepEqual([requests(a) - before[0]!, requests(b) - before[1]!], [1, 1])
    }
    assert.equal(revocations(s), 0)
    let release = () => {}
    a.change.gate = new Promise<void>(resolve => (release = resolve))
    for (const f of s.fakes) f.expire()
    for (const c of children) c.go()
    await until(
      'the 6 calls of store b',
      () => children.flatMap(c => c.lines()).filter(l => l.key === 'b').length === 6,
    )
    assert.equal(children.flatMap(c => c.lines()).filter(l => l.key === 'a').length, 0, 'store a waits for its answer')
    release()
    await Promise.all(children.map(c => c.ended()))
    assert.deepEqual(
      children.flatMap(c => c.lines().map(l => l.text)),
      Array(12).fill(PONG),
    )
    assert.equal(revocations(s), 0)
    await stop(children)
  })

  test('an endpoint that answers after half of the refresh time gets one request, and all 6 go on', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    // A proof by order, with no clock: the endpoint holds its answer until the holder's request is in it and all 6 processes have
    // been refused (the others are then in the wait for the lock, or about to be), and only then answers. The processes keep the
    // time of the server (20 s), which here is a guard against a hang and nothing else.
    const children = await group(s, 6)
    let release = () => {}
    fake.change.gate = new Promise<void>(resolve => (release = resolve))
    const before = fake.unauthorized()
    const running = round(s, children)
    await until(
      "the holder's request and 6 refused calls",
      () => requests(fake) === 1 && fake.unauthorized() - before >= 6,
    )
    release()
    const { lines } = await running
    assert.deepEqual(
      lines.map(l => l.text),
      Array(6).fill(PONG),
    )
    assert.equal(requests(fake), 1)
    assert.equal(revocations(s), 0)
    await stop(children)
  })

  test('an endpoint that never answers fails all 6 within the refresh time, and the next use goes on', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    const children = await group(s, 6, 2000)
    fake.change.stallRefreshes = true
    const failed = await round(s, children)
    assert.equal(failed.lines.length, 6)
    // `requests(fake) <= 2` below proves that the waiters did not send one request after another. The bound of the time
    // that each waiter had is proven in tests/oauthlock.test.ts.
    for (const l of failed.lines)
      assert.match(l.text, /could not refresh the OAuth token: .*No login is needed/, l.text)
    assert.ok(requests(fake) <= 2, `${requests(fake)} requests`)
    assert.deepEqual(s.leftovers(), [])
    fake.change.stallRefreshes = false
    // The short time only made the hang end quickly. The next use has the time of the server, as the slow endpoint
    // case above: with 2 s, a waiter on a busy runner can give up before a live holder's refresh ends.
    for (const c of children) c.refreshTime(REFRESH_TIMEOUT_MS)
    const before = requests(fake)
    const { lines } = await round(s, children)
    const why = () => children.map(c => c.stderr()).join('')
    assert.deepEqual(
      lines.map(l => l.text),
      Array(6).fill(PONG),
      why(),
    )
    assert.equal(requests(fake) - before, 1, why())
    assert.equal(revocations(s), 0, why())
    await stop(children)
  })

  test('the holder gets 503: it fails with the reason, and a waiter may send its own request', async () => {
    const s = await setup()
    const [fake] = s.fakes as [Fake]
    const children = await group(s, 3, 5000)
    fake.change.refreshAnswer = { status: 503, type: 'text/plain', body: 'down' }
    const { lines } = await round(s, children)
    for (const l of lines)
      assert.match(l.text, /could not refresh the OAuth token: HTTP 503\. No login is needed/, l.text)
    assert.ok(requests(fake) <= 3)
    fake.change.refreshAnswer = undefined
    const { lines: after } = await round(s, children)
    assert.deepEqual(
      after.map(l => l.text),
      Array(3).fill(PONG),
    )
    assert.equal(revocations(s), 0)
    await stop(children)
  })
})
