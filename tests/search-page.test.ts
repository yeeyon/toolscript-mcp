import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundNames, searchPage, searchResult, type ServerState } from '../src/core/catalog.ts'
import { serverKey } from '../src/core/config.ts'

test('one search supplies both the displayed result and the names for saved functions', () => {
  const states: ServerState[] = [
    { key: serverKey('demo')!, status: 'connected', tools: [{ name: 'get_item' }, { name: 'list_items' }] },
    { key: serverKey('offline')!, status: 'failed', reason: 'offline' },
  ]
  for (const query of ['', 'item', 'demo', 'demo__get_item', 'nothing', 'offline']) {
    for (const alias of [undefined, 'mcp__demo__get_item', 'mcp__demo__missing']) {
      for (const limit of [1, 15]) {
        const page = searchPage(states, query, limit, undefined, false, undefined, alias)
        assert.deepEqual(page.names, foundNames(states, query, limit, alias))
        assert.equal(page.text, searchResult(states, query, limit, undefined, false, undefined, alias))
      }
    }
  }
})
