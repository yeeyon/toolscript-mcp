import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { OPEN_BY_AUTHOR, PULL_REQUESTS } from '../../demo/data.mjs'
import runWorkload from './workload.mjs'

const read = async name => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'))
const warm = await read('warm-results.json')
const cold = await read('cold-process-results.json')
const diagnostic = await read('dispatch-diagnostic.json')
const authors = Object.keys(OPEN_BY_AUTHOR)

function oracle(rows) {
  return {
    total: rows.length,
    numberSum: rows.reduce((sum, row) => sum + row.number, 0),
    states: Object.fromEntries(
      ['closed', 'merged', 'open'].map(state => [state, rows.filter(row => row.state === state).length]),
    ),
    openByAuthor: Object.fromEntries(
      authors.map(author => [author, rows.filter(row => row.state === 'open' && row.author === author).length]),
    ),
  }
}
const expected = {
  single: oracle([PULL_REQUESTS[0]]),
  'pagination-open': oracle(PULL_REQUESTS.filter(row => row.state === 'open')),
  'fanout-40': oracle(PULL_REQUESTS),
  'fanout-100': oracle(Array.from({ length: 100 }, (_, index) => PULL_REQUESTS[index % 40])),
}
assert.deepEqual(expected['pagination-open'].openByAuthor, OPEN_BY_AUTHOR)
assert.deepEqual(warm.expected, expected)
assert.equal(warm.toolscript, '1.1.0')
assert.equal(warm.droid, '1.24.0')
assert.equal(warm.samples.length, 98)
assert.equal(warm.samples.filter(row => row.phase === 'warm').length, 80)
assert.equal(warm.samples.filter(row => row.phase === 'warmup').length, 16)
assert.equal(warm.samples.filter(row => row.phase === 'first-request-after-registration').length, 2)
assert.equal(warm.summaries.length, 8)
assert.equal(warm.concurrency, 8)
assert.equal(warm.maxConcurrentBenchmarkArms, 1)

const payloads = new Map()
for (const spec of warm.specs) {
  const value = await runWorkload(async (name, args) => {
    if (name === 'mcp__demo__get_pull_request') return PULL_REQUESTS.find(row => row.number === args.number)
    assert.equal(name, 'mcp__demo__list_pull_requests')
    const matching = PULL_REQUESTS.filter(row => row.state === args.state)
    const start = Number(args.cursor ?? 0)
    const end = start + args.per_page
    return { pull_requests: matching.slice(start, end), next_cursor: end < matching.length ? String(end) : null }
  }, spec)
  assert.deepEqual(value.answer, expected[spec.name])
  assert.equal(value.calls, spec.calls)
  payloads.set(spec.name, value)
}
for (const row of warm.samples) {
  const payload = payloads.get(row.workload)
  assert.equal(row.correct, true)
  assert.equal(row.downstreamCalls, payload.calls)
  assert.equal(row.intermediateCharacters, payload.intermediateCharacters)
  assert.equal(row.formattedReturnCharacters, JSON.stringify(payload, null, 2).length)
  assert.ok(Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)
  if (row.arm === 'droid-script') assert.equal(row.toolBoundaryResponseCharacters, row.formattedReturnCharacters)
  else {
    assert.equal(row.arm, 'toolscript')
    assert.ok(row.toolBoundaryResponseCharacters > row.formattedReturnCharacters)
  }
}
for (const summary of warm.summaries) {
  const rows = warm.samples.filter(
    row => row.phase === 'warm' && row.workload === summary.workload && row.arm === summary.arm,
  )
  const times = rows.map(row => row.elapsedMs).sort((a, b) => a - b)
  assert.equal(rows.length, 10)
  assert.equal(summary.n, 10)
  assert.equal(summary.medianMs, (times[4] + times[5]) / 2)
  assert.equal(summary.minMs, times[0])
  assert.equal(summary.maxMs, times[9])
  assert.equal(summary.p95Ms, times[9])
  assert.equal(summary.meanMs, times.reduce((sum, time) => sum + time, 0) / times.length)
}
for (const [caseIndex, spec] of warm.specs.entries()) {
  for (let index = 0; index < 10; index++) {
    const arms = warm.samples
      .filter(row => row.phase === 'warm' && row.workload === spec.name && row.index === index)
      .map(row => row.arm)
    assert.deepEqual(
      arms,
      (index + caseIndex) % 2 === 0 ? ['droid-script', 'toolscript'] : ['toolscript', 'droid-script'],
    )
  }
}

assert.equal(cold.samples.length, 16)
assert.equal(cold.summaries.length, 4)
for (const row of cold.samples) {
  assert.equal(row.correct, true)
  assert.ok(row.initializeMs >= 0 && row.firstWorkloadMs >= 0)
  assert.ok(Math.abs(row.totalColdMs - row.initializeMs - row.firstWorkloadMs) < 1e-6)
}
for (const summary of cold.summaries) {
  const times = cold.samples
    .filter(row => row.workload === summary.workload && row.arm === summary.arm)
    .map(row => row.totalColdMs)
    .sort((a, b) => a - b)
  assert.equal(times.length, 4)
  assert.equal(summary.n, 4)
  assert.equal(summary.medianColdMs, (times[1] + times[2]) / 2)
  assert.equal(summary.minColdMs, times[0])
  assert.equal(summary.maxColdMs, times[3])
}
assert.equal(diagnostic.requestedConcurrency, 8)
assert.equal(diagnostic.nativeCalls.length, 8)
assert.equal(diagnostic.toolscript.calls.length, 8)
assert.deepEqual(
  diagnostic.nativeCalls.map(row => row.number),
  [1, 2, 3, 4, 5, 6, 7, 8],
)
assert.deepEqual(
  diagnostic.toolscript.calls.map(row => row.number),
  [1, 2, 3, 4, 5, 6, 7, 8],
)
console.log('Droid archive verified: 98 warm/first-request trials, 16 cold controls, 4 fixture answers, 12 summaries.')
