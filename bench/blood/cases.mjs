import { readFileSync } from 'node:fs'
const fixture = name => {
  const json = readFileSync(new URL('../../tests/fixtures/rank-' + name + '.json', import.meta.url), 'utf8')
  const { servers, queries } = JSON.parse(json)
  const states = Object.entries(servers).map(([key, tools]) => ({
    key,
    status: 'connected',
    tools: tools.map(([name, description, inputSchema]) => ({ name, description, inputSchema })),
  }))
  return { states, queries: queries.map(([query]) => query) }
}
const cases = ['catalog', 'heldout-b', 'github-readme'].map(fixture)
const pool = [...new Set(cases.flatMap(c => c.states.flatMap(s => s.tools.map(t => t.name))))]
// The same server sizes and names as the 640-tool case of tests/catalog.test.ts.
const large = [210, 48, 48, 48, 48, 48, 48, 48, 48, 46].map((n, i) => ({
  key: 'k' + i,
  status: 'connected',
  tools: Array.from({ length: n }, (_, j) => ({
    name: pool[j % pool.length] + (j >= pool.length ? '_' + Math.floor(j / pool.length) : ''),
    description: 'Does the thing ' + j + '.',
  })),
}))
export const suites = [...cases, { states: large, queries: cases[1].queries }]
