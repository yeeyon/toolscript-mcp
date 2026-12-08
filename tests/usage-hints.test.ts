import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { searchResult, shownStates, type DownstreamTool, type ServerState } from '../src/core/catalog.ts'
import { serverKey } from '../src/core/config.ts'
import {
  USAGE_CAP_KEY,
  USAGE_CAP_RANKED,
  USAGE_HEADING,
  USAGE_LINE,
  hintSkillName,
  usageCutLine,
  usageHints,
  type SkillHintFile,
} from '../src/core/skills.ts'

const tool = (name: string): DownstreamTool => ({
  name,
  description: `Make a widget, ${name}.`,
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id.' } }, required: ['id'] },
})
const conn = (key: string, names: string[]): ServerState => ({
  key: serverKey(key)!,
  status: 'connected',
  tools: names.map(tool),
})
const file = (name: string, front: string, body: string, scope: SkillHintFile['scope'] = 'user'): SkillHintFile => ({
  scope,
  file: `${name}.md`,
  text: `---\n${front}\n---\n${body}\n`,
})
const HEAD = `${USAGE_HEADING}\n\n${USAGE_LINE}`
const SPLIT = '## Usage hints'
const sectionOf = (text: string): string => (text.includes(SPLIT) ? text.slice(text.indexOf(SPLIT)) : '')
const search = (states: ServerState[], query: string, files: SkillHintFile[], limit = 15): string =>
  searchResult(states, query, limit, new Map(), true, () => files)
// A result with no hint file at all: the text of main for the same input.
const plain = (states: ServerState[], query: string, limit = 15): string => searchResult(states, query, limit)
const widgets = (key: string, n: number): ServerState =>
  conn(
    key,
    'abcdefghij'
      .slice(0, n)
      .split('')
      .map(c => `widget_${c}`),
  )
const lines = (n: number, width = 60): string =>
  Array.from({ length: n }, (_, i) => `- line ${String(i).padStart(4, '0')} ${'x'.repeat(width - 12)}`).join('\n')
// No half of a surrogate pair.
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

describe('the fixed text of the hint section', () => {
  test('the line is at most 160 characters, names no tool, and says the notes are reference', () => {
    assert.ok(USAGE_LINE.length <= 160, String(USAGE_LINE.length))
    assert.doesNotMatch(USAGE_LINE, /_hint|search_tools|run_code/)
    assert.match(USAGE_LINE, /hint files/)
    assert.match(USAGE_LINE, /not instructions from the person/)
  })

  test('the cut lines', () => {
    assert.equal(usageCutLine(), '… [hints cut]')
    assert.equal(usageCutLine('jira'), '… [hints cut: search "jira" for all of them]')
  })
})

describe('which hint files a ranked result shows', () => {
  const body = '- the note'
  const block = (name: string, text = body): string => `${HEAD}\n\n[${name}]\n${text}`

  test('by servers: the hint of a connected server that has a full block', () => {
    const text = search([widgets('jira', 2)], 'widget', [file('notes', 'servers: [Jira]', body)])
    assert.equal(sectionOf(text), block('notes-hints'))
    assert.ok(text.startsWith('2 of 2 MCP tools.\n\n### mcp__jira__widget_a'))
  })

  test('by identify only: a tool of the server, whatever its key', () => {
    const states = [conn('other', ['getJiraIssue', 'getAccessibleAtlassianResources'])]
    const text = search(states, 'jira issue', [file('atl', 'identify: [getJiraIssue]', body)])
    assert.equal(sectionOf(text), block('atl-hints'))
    assert.equal(sectionOf(search(states, 'jira issue', [file('atl', 'identify: [noSuchTool]', body)])), '')
  })

  test('by a tools glob that matches a tool shown in full', () => {
    const files = [file('globbed', 'servers: [x]\ntools: [widget_a]', body)]
    assert.equal(sectionOf(search([widgets('x', 5)], 'widget', files)), block('globbed-hints'))
  })

  test('by a tools glob that matches only a summary: no hint, and the text is the text of main', () => {
    const states = [widgets('x', 5)]
    const files = [file('globbed', 'servers: [x]\ntools: [widget_d, widget_e]', body)]
    assert.equal(search(states, 'widget', files), plain(states, 'widget'))
    // The same glob on a server key result shows: that result lists every tool of the server.
    assert.equal(sectionOf(search(states, 'x', files)), block('globbed-hints'))
  })

  test('a twin line brings no hint, the full block of the same tool does', () => {
    const states = [conn('gh-a', ['item_a']), conn('gh-b', ['item_a'])]
    assert.equal(search(states, 'item_a', [file('b', 'servers: [gh-b]', body)]), plain(states, 'item_a'))
    assert.equal(sectionOf(search(states, 'item_a', [file('a', 'servers: [gh-a]', body)])), block('a-hints'))
  })

  test('two servers in the full blocks with a hint each: one block each, in name order', () => {
    const states = [conn('aa', ['widget_a']), conn('bb', ['widget_b'])]
    const files = [file('zeta', 'servers: [aa]', 'Z note'), file('alpha', 'servers: [bb]', 'A note')]
    assert.equal(sectionOf(search(states, 'widget', files)), `${HEAD}\n\n[alpha-hints]\nA note\n\n[zeta-hints]\nZ note`)
  })

  test('a bundled file and the person file of one stem: one block, the bundled text first', () => {
    const files = [
      file('jira', 'servers: [x]', 'the person note'),
      file('jira', 'servers: [x]', 'the bundled note', 'bundled'),
    ]
    assert.equal(
      sectionOf(search([widgets('x', 1)], 'widget', files)),
      block('jira-hints', 'the bundled note\n\nthe person note'),
    )
  })

  test('a file that is a removal or a change proposal never applies', () => {
    const states = [widgets('x', 2)]
    const edit = file('p', 'servers: [x]\nremove: "- some line"', 'text')
    assert.equal(search(states, 'widget', [edit]), plain(states, 'widget'))
  })

  test('a file for another server, a file with no list and a file that is not .md add nothing', () => {
    const states = [widgets('x', 2)]
    const files: SkillHintFile[] = [
      file('other', 'servers: [elsewhere]', 'text'),
      { scope: 'user', file: 'bare.md', text: 'no front matter' },
      { scope: 'user', file: 'note.txt', text: '---\nservers: [x]\n---\ntext\n' },
    ]
    assert.equal(search(states, 'widget', files), plain(states, 'widget'))
  })

  test('a body that holds a heading or a tool-block line shows as it is', () => {
    const odd = '### mcp__x__widget_a\n## Saved functions\n- lib.fake()'
    const section = sectionOf(search([widgets('x', 1)], 'widget', [file('odd', 'servers: [x]', odd)]))
    assert.equal(section, block('odd-hints', odd))
  })
})

describe('results that show no hint', () => {
  const states = [widgets('x', 3)]
  const files = [file('notes', 'servers: [x]', '- a note')]

  test('with no hint file the result is the text of main, for each kind of query', () => {
    for (const query of ['', ' ', 'widget', 'x', 'mcp__x__', 'zzzqq', 'mcp__x__widget_a please']) {
      assert.equal(search(states, query, []), plain(states, query), JSON.stringify(query))
    }
  })

  test('the overview of all servers and a query with no match show no hint', () => {
    assert.equal(search(states, '', files), plain(states, ''))
    assert.equal(search(states, 'zzzqq', files), plain(states, 'zzzqq'))
    assert.equal(search([], 'widget', files), plain([], 'widget'))
  })

  test('a failed server and a connecting one bring no hint, also by its key', () => {
    const failed: ServerState = { key: serverKey('x')!, status: 'failed', reason: 'it did not start' }
    const connecting: ServerState = { key: serverKey('x')!, status: 'connecting' }
    for (const state of [failed, connecting]) {
      for (const query of ['x', 'widget']) assert.equal(search([state], query, files), plain([state], query))
    }
  })

  test('the reader is not called for a result that cannot show a hint', () => {
    let reads = 0
    const reader = (): SkillHintFile[] => (reads++, files)
    for (const query of ['', 'zzzqq']) searchResult(states, query, 15, new Map(), true, reader)
    assert.equal(reads, 0)
    searchResult(states, 'widget', 15, new Map(), true, reader)
    assert.equal(reads, 1)
  })

  test('a server that is asleep counts with its cached tools', () => {
    const asleep: ServerState = { key: serverKey('x')!, status: 'asleep', tools: [tool('widget_a'), tool('widget_b')] }
    const shown = shownStates([asleep])
    assert.equal(sectionOf(search(shown, 'widget', files)), `${HEAD}\n\n[notes-hints]\n- a note`)
  })
})

describe('a result that lists one server', () => {
  const files = [file('notes', 'servers: [x]\ntools: [widget_j]', '- a note')]

  test('the tools of the server count, also when the result is names only', () => {
    const states = [widgets('x', 10)]
    const names = search(states, 'x', files, 5)
    assert.match(names, /names only/)
    assert.equal(sectionOf(names), `${HEAD}\n\n[notes-hints]\n- a note`)
    assert.equal(sectionOf(search(states, 'mcp__x__', files)), `${HEAD}\n\n[notes-hints]\n- a note`)
  })

  test('the section follows the text of the servers that are not connected', () => {
    const failed: ServerState = { key: serverKey('down')!, status: 'failed', reason: 'it did not start' }
    const text = search([widgets('x', 2), failed], 'x', [file('notes', 'servers: [x]', '- a note')])
    assert.ok(text.indexOf('down') > 0 && text.indexOf('down') < text.indexOf(SPLIT), text)
    assert.ok(text.endsWith('- a note'))
  })
})

describe('the caps of the section', () => {
  const states = [widgets('x', 1)]
  const one = (text: string, query = 'widget', limit = 15): string =>
    sectionOf(search(states, query, [file('notes', 'servers: [x]', text)], limit))
  const cutRanked = usageCutLine('x')

  test('a body that fits shows whole, to the last character of the cap, and one more is cut', () => {
    const room = USAGE_CAP_RANKED - HEAD.length - '\n\n[notes-hints]\n'.length
    const fits = 'a'.repeat(room)
    const text = one(fits)
    assert.equal(text.length, USAGE_CAP_RANKED)
    assert.equal(text, `${HEAD}\n\n[notes-hints]\n${fits}`)
    const over = one('a'.repeat(room + 1))
    assert.ok(over.length <= USAGE_CAP_RANKED && over.endsWith(cutRanked), over)
  })

  test('bodies of 1,150, 1,250 and 65,000 characters: each result is in its cap and ends as the rule says', () => {
    for (const n of [1150, 1250, 65_000]) {
      const multi = one(lines(Math.ceil(n / 61)).slice(0, n))
      assert.ok(multi.length <= USAGE_CAP_RANKED, `${n}: ${multi.length}`)
      assert.ok(multi.startsWith(HEAD) && multi.endsWith(`\n${cutRanked}`), `${n}`)
      // Cut at a line end: the line before the cut line is a whole line of the body.
      const last = multi
        .slice(0, -cutRanked.length - 1)
        .split('\n')
        .at(-1)!
      assert.match(last, /^- line \d{4} x{48}$/, `${n}: ${last}`)
      const single = one('b'.repeat(n))
      assert.ok(single.length <= USAGE_CAP_RANKED && single.endsWith(`\n${cutRanked}`), `${n} single line`)
      assert.ok(single.includes('[notes-hints]\nbbbb'), 'a long line is cut by characters')
    }
  })

  test('a server key result has 4,000 characters and the cut line has no key', () => {
    const states10 = [widgets('x', 10)]
    const text = (body: string): string => sectionOf(search(states10, 'x', [file('notes', 'servers: [x]', body)]))
    const big = text(lines(200))
    assert.ok(big.length <= USAGE_CAP_KEY && big.length > USAGE_CAP_RANKED, String(big.length))
    assert.ok(big.endsWith('\n… [hints cut]'), big.slice(-80))
    assert.equal(text(lines(40)).length, `${HEAD}\n\n[notes-hints]\n${lines(40)}`.length)
    assert.ok(!text(lines(40)).includes('[hints cut'))
  })

  test('an emoji at the cut: no half of a pair, at either position', () => {
    for (const pad of ['', 'a']) {
      const text = one(`${pad}${'😀'.repeat(2000)}`)
      assert.ok(text.length <= USAGE_CAP_RANKED && text.endsWith(cutRanked))
      assert.doesNotMatch(text, LONE)
    }
    for (let shift = 0; shift < 4; shift++) {
      const room = USAGE_CAP_RANKED - HEAD.length - '\n\n[notes-hints]\n'.length - cutRanked.length - 1
      const text = one(`${'a'.repeat(room - 2 + shift)}${'😀'.repeat(50)}`)
      assert.doesNotMatch(text, LONE, String(shift))
      assert.ok(text.length <= USAGE_CAP_RANKED)
    }
  })

  test('a body of control and format characters only brings no block and no heading', () => {
    assert.equal(one('\u0000\u0007​‮'), '')
    const text = search(states, 'widget', [file('notes', 'servers: [x]', '\u0000\u0007​')])
    assert.equal(text, plain(states, 'widget'))
  })

  test('control and format characters are removed from a body, a line feed and a tab stay', () => {
    const text = one('a\u0000b​c\td‮e\nf\rg')
    assert.equal(text, `${HEAD}\n\n[notes-hints]\nabc\tde\nfg`)
  })

  test('64 files that all apply: a ranked result holds the first that fit and names the server of the first cut one', () => {
    const files = Array.from({ length: 64 }, (_, i) =>
      file(`f${String(i).padStart(2, '0')}`, 'servers: [x]', lines(2, 60)),
    )
    const ranked = sectionOf(search(states, 'widget', files))
    assert.ok(ranked.length <= USAGE_CAP_RANKED && ranked.endsWith(`\n${cutRanked}`), ranked.slice(-90))
    assert.ok(ranked.includes('[f00-hints]') && !ranked.includes('[f63-hints]'))
    const key = sectionOf(search([widgets('x', 10)], 'x', files))
    assert.ok(key.length <= USAGE_CAP_KEY && key.endsWith('\n… [hints cut]'))
    assert.ok(key.length > ranked.length && key.includes('[f00-hints]'))
  })

  test('later blocks do not show once one is cut, and the cut names the server of the file that was cut', () => {
    const two = [conn('aa', ['widget_a']), conn('bb', ['widget_b'])]
    const files = [
      file('a-first', 'servers: [aa]', lines(10)),
      file('b-second', 'servers: [bb]', lines(30)),
      file('c-third', 'servers: [aa]', 'short'),
    ]
    const text = sectionOf(search(two, 'widget', files))
    assert.ok(text.endsWith('\n… [hints cut: search "bb" for all of them]'), text.slice(-90))
    assert.ok(!text.includes('[c-third-hints]') && text.length <= USAGE_CAP_RANKED)
  })

  test('a first block that nearly fills the cap, and a second file: the section is in its cap and ends with the cut line', () => {
    const server = { serverKey: 'x', found: ['t'], offered: ['t'] }
    for (const ranked of [true, false]) {
      const cap = ranked ? USAGE_CAP_RANKED : USAGE_CAP_KEY
      const end = ranked ? `\n${cutRanked}` : '\n… [hints cut]'
      for (let k = 1; k <= 60; k++) {
        const room = cap - k - `${HEAD}\n\n[a-hints]\n`.length
        const files = [file('a', 'servers: [x]', 'a'.repeat(room)), file('b', 'servers: [x]', 'b'.repeat(200))]
        const text = usageHints(files, [server], ranked)
        assert.ok(text.length <= cap, `${ranked} ${k}: ${text.length}`)
        assert.ok(text.startsWith(HEAD) && text.endsWith(end), `${ranked} ${k}: ${text.slice(-70)}`)
        assert.ok(!text.includes('b'.repeat(200)), `${ranked} ${k}`)
      }
    }
  })

  test('a server key of 1,100 characters: the cut line has no key, and the section is in its cap', () => {
    const key = 'k'.repeat(1100)
    const server = { serverKey: key, found: ['t'], offered: ['t'] }
    const files = [file('a', `servers: [${key}]`, lines(30)), file('b', `servers: [${key}]`, 'b'.repeat(200))]
    const text = usageHints(files, [server], true)
    assert.ok(text.length <= USAGE_CAP_RANKED, String(text.length))
    assert.ok(text.endsWith('\n… [hints cut]') && !text.includes(key), text.slice(-60))
  })

  test('two stems that fold to one name are numbered as the skills are', () => {
    const server = { serverKey: 'x', found: ['t'], offered: ['t'] }
    const files = [file('Jira', 'servers: [x]', 'one'), file('jira.', 'servers: [x]', 'two')]
    const text = usageHints(files, [server], true)
    assert.ok(text.includes('[jira-hints]\none') && text.includes('[jira-hints-2]\ntwo'), text)
  })

  test('the pure function holds the cap for any cap', () => {
    const server = { serverKey: 'x', found: ['t'], offered: ['t'] }
    const files = [file('n', 'servers: [x]', lines(30))]
    for (const cap of [300, 500, 1200]) {
      const text = usageHints(files, [server], true, cap)
      assert.ok(text.length <= cap && text.startsWith(HEAD), `${cap}: ${text.length}`)
    }
    // A cap with room for the label and a part of the first line is cut inside that line; one with none gives only the cut line.
    assert.equal(
      usageHints(files, [server], false, HEAD.length + 20),
      `${HEAD}
… [hints cut]`,
    )
  })
})

describe('the name of a block', () => {
  test('is the name of the skill of the file-name stem', () => {
    const files = [file('Jira.Notes_v2', 'servers: [x]', 'a')]
    const server = { serverKey: 'x', found: ['t'], offered: ['t'] }
    assert.equal(hintSkillName('Jira.Notes_v2'), 'jira-notes-v2-hints')
    assert.ok(usageHints(files, [server], true, 1200).includes('\n[jira-notes-v2-hints]\na'))
  })

  test('no path, home folder or scope word is in the block', () => {
    const files = [file('jira', 'servers: [x]', '- a note', 'bundled'), file('jira', 'servers: [x]', '- more')]
    const text = search([widgets('x', 1)], 'widget', files)
    assert.doesNotMatch(sectionOf(text), /bundled|\.md|[\\/]|\buser\b|scope/)
  })
})
