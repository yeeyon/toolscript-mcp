import assert from 'node:assert/strict'
import test from 'node:test'
import { createProgress } from '../src/host/progress.ts'

test('parallel calls share one increasing counter and one rate limit, with no downstream text', async () => {
  const sent: [number, string][] = []
  let time = 0
  const signal = new AbortController().signal
  const stream = createProgress(
    async (n, message) => {
      sent.push([n, message])
    },
    signal,
    () => time,
  )
  const first = stream.listen(1, signal)!
  const second = stream.listen(2, signal)!
  first({ progress: NaN })
  first({ progress: Infinity })
  first({ progress: -1 })
  const sample = { progress: 20, total: 40, message: 'private server text' }
  first(sample)
  await Promise.resolve()
  time = 249
  second({ progress: 0 })
  time = 250
  second({ progress: 1, total: Infinity })
  await Promise.resolve()
  time = 500
  first({ progress: 21, total: 10 })
  assert.deepEqual(sent, [
    [1, 'Nested call 1 reported 20 of 40'],
    [2, 'Nested call 2 reported 1'],
    [3, 'Nested call 1 reported 21'],
  ])
})

test('a slow transport queues no updates and a rejected notification leaves the run usable', async () => {
  const signal = new AbortController().signal
  const sent: number[] = []
  let time = 0
  const blocked = Promise.withResolvers<void>()
  const stream = createProgress(
    n => {
      sent.push(n)
      return blocked.promise
    },
    signal,
    () => time,
  )
  const report = stream.listen(1, signal)!
  report({ progress: 1 })
  time = 500
  report({ progress: 2 })
  blocked.reject(new Error('transport failed'))
  await Promise.resolve()
  assert.deepEqual(sent, [1])
  report({ progress: 3 })
  assert.deepEqual(sent, [1, 2])
})

test('a cancelled child stops only its own updates, while cancel or close ends the whole request', async () => {
  for (const ending of ['close', 'abort']) {
    const parent = new AbortController()
    const child = new AbortController()
    const sent: number[] = []
    let time = 0
    const stream = createProgress(
      async n => {
        sent.push(n)
      },
      parent.signal,
      () => time,
    )
    const first = stream.listen(1, child.signal)!
    const second = stream.listen(2, parent.signal)!
    child.abort()
    first({ progress: 1 })
    assert.equal(stream.listen(3, child.signal), undefined)
    second({ progress: 1 })
    await Promise.resolve()
    time = 500
    if (ending === 'close') stream.close()
    else parent.abort()
    second({ progress: 2 })
    assert.equal(stream.listen(4, new AbortController().signal), undefined)
    assert.deepEqual(sent, [1])
  }
})
