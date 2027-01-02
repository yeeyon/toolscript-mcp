import assert from 'node:assert/strict'
import { load } from './build.mjs'
import { suites } from './cases.mjs'

export const compare = async dirs => {
  const [old, ts, blood] = await Promise.all(dirs.map(dir => load(dir, 'src/core/catalog.ts')))
  const engine = await load(dirs[2], 'bench/blood/rank.mjs')
  const baseline = await load(dirs[0], 'src/core/protocol.ts')
  let checked = 0
  const extras = {
    states: [
      {
        key: 'demo',
        status: 'connected',
        tools: ['getPRComments', 'pull_request', '合计', 'café', 'getBranch', 'a', 'notes', 'list_ids'].map(name => ({
          name,
          description: 'Test merge request and PR. Cafe\u0301 costs. 你好',
          inputSchema: { properties: { action: { enum: ['update_item', 'read_review_threads'] } } },
        })),
      },
    ],
    queries: [
      'get PR comments',
      '合计',
      'cafe\u0301',
      'update the item',
      'read review threads',
      'branches',
      'PRs',
      'MR',
      'of by id',
      'pullrequest',
      'mcp__demo__a demo__notes',
      'a'.repeat(1100),
    ],
  }
  for (const { states, queries } of [...suites, extras]) {
    const tools = old.catalogOf(states).map(t => ({
      ...t,
      actions: old.actionWords(t.inputSchema),
      values: old.actionValues(t.inputSchema),
    }))
    const list = [...queries, '', states[0].key, 'unlisted', tools[0].name]
    for (const q of list) {
      // Compare the entire order, even beyond the normal 15-tool page.
      const expected = baseline.rankTools(tools, q, tools.length)
      const got = engine.rankTools(tools, q, tools.length)
      assert.deepEqual(
        got.map(t => t.name),
        expected.map(t => t.name),
        'rank mismatch ' + q,
      )
      for (const limit of [1, 15, 100]) {
        const args = [states, q, limit]
        const page = { text: old.searchResult(...args), names: old.foundNames(...args) }
        for (const candidate of [ts, blood]) assert.deepEqual(candidate.searchPage(...args), page)
        checked++
      }
    }
  }
  assert.ok(engine.scored > checked / 2)
  console.log('Parity OK', { pages: checked, wasmCalls: engine.scored })
}
