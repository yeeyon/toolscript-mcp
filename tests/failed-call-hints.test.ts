import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { formatOutcome, untrustedBlock } from '../src/core/protocol.ts'
import { USAGE_CAP_RANKED, USAGE_HEADING, USAGE_LINE, failedCallHints, type SkillHintFile } from '../src/core/skills.ts'

const file = (name: string, front: string, body: string): SkillHintFile => ({
  scope: 'user',
  file: `${name}.md`,
  text: `---\n${front}\n---\n${body}\n`,
})
const catalog = [
  { server: 'atlassian', tool: 'getJiraIssue' },
  { server: 'atlassian', tool: 'getAccessibleAtlassianResources' },
  { server: 'other', tool: 'ping' },
]
const jira = file('jira', 'servers: [atlassian]', 'Use cloudId, not id.')
const HEAD = `${USAGE_HEADING}\n\n${USAGE_LINE}`
const fail = (tool: string, error = 'tool-error') => ({ tool, ok: false, error })

describe('failedCallHints', () => {
  test('a failed call of a hinted server gives its block, with the full key and a short key', () => {
    const want = `${HEAD}\n\n[jira-hints]\nUse cloudId, not id.`
    assert.equal(failedCallHints([jira], [fail('mcp__atlassian__getJiraIssue')], catalog), want)
    assert.equal(failedCallHints([jira], [fail('mcp__atlassian__getJiraIssue', 'failed')], catalog), want)
    const short = [{ server: 'a', tool: 'run' }]
    assert.equal(
      failedCallHints([file('a', 'servers: [a]', 'note')], [fail('mcp__a__run')], short),
      `${HEAD}\n\n[a-hints]\nnote`,
    )
  })

  test("the tools list of a hint is tested on the failed tool, identify on all the server's tools", () => {
    const tools = file('t', 'servers: [atlassian]\ntools: [getJiraIssue]', 'only issue')
    assert.ok(failedCallHints([tools], [fail('mcp__atlassian__getJiraIssue')], catalog).includes('only issue'))
    assert.equal(failedCallHints([tools], [fail('mcp__atlassian__getAccessibleAtlassianResources')], catalog), '')
    const identify = file('i', 'identify: [getJiraIssue]', 'by identify')
    assert.ok(
      failedCallHints([identify], [fail('mcp__atlassian__getAccessibleAtlassianResources')], catalog).includes(
        'by identify',
      ),
    )
  })

  test("'' for a success, a refusal, a timeout, a cancel, an unfinished call and an unlisted name", () => {
    const none = [
      { tool: 'mcp__atlassian__getJiraIssue', ok: true },
      fail('mcp__atlassian__getJiraIssue', 'denied'),
      fail('mcp__atlassian__getJiraIssue', 'ask'),
      fail('mcp__atlassian__getJiraIssue', 'guarded'),
      fail('mcp__atlassian__getJiraIssue', 'no-server'),
      fail('mcp__atlassian__getJiraIssue', 'invalid'),
      fail('mcp__atlassian__getJiraIssue', 'timeout'),
      fail('mcp__atlassian__getJiraIssue', 'cancelled'),
      fail('mcp__atlassian__getJiraIssue', 'unfinished'),
      fail('mcp__atlassian__noSuchTool'),
      fail('mcp__nowhere__getJiraIssue'),
      fail('not a tool name'),
    ]
    for (const call of none) assert.equal(failedCallHints([jira], [call], catalog), '', JSON.stringify(call))
    assert.equal(failedCallHints([jira], [], catalog), '')
  })

  test('a failed call of another server brings no hint of this one, and no file brings none', () => {
    assert.equal(failedCallHints([jira], [fail('mcp__other__ping')], catalog), '')
    assert.equal(failedCallHints([], [fail('mcp__atlassian__getJiraIssue')], catalog), '')
  })

  test('the cap of a ranked result and its cut line apply', () => {
    const long = file(
      'jira',
      'servers: [atlassian]',
      Array.from({ length: 80 }, (_, i) => `- line number ${i} of the note`).join('\n'),
    )
    const text = failedCallHints([long], [fail('mcp__atlassian__getJiraIssue')], catalog)
    assert.ok(text.length <= USAGE_CAP_RANKED, String(text.length))
    assert.ok(text.endsWith('… [hints cut: search "atlassian" for all of them]'), text)
  })

  test('one block for two failed calls of one server', () => {
    const text = failedCallHints(
      [jira],
      [
        fail('mcp__atlassian__getJiraIssue'),
        fail('mcp__atlassian__getJiraIssue'),
        fail('mcp__atlassian__getAccessibleAtlassianResources'),
      ],
      catalog,
    )
    assert.equal(text.split('[jira-hints]').length, 2)
  })
})

describe('formatOutcome hints', () => {
  const done = { t: 'done', value: '{"a":1}', logs: [] } as never
  const err = { t: 'error', message: 'Error: bad', logs: [] } as never
  const HINT = `${HEAD}\n\n[jira-hints]\nUse cloudId, not id.`

  test('no hint: the text is the text of main, with and without notes and the wrapper', () => {
    for (const outcome of [done, err]) {
      for (const notes of ['', 'a note']) {
        const plain = formatOutcome(outcome, 2, '', 1000, undefined, undefined, '', notes)
        assert.equal(formatOutcome(outcome, 2, '', 1000, undefined, undefined, '', notes, '', ''), plain)
        const wrapped = formatOutcome(outcome, 2, '', 1000, undefined, 'n0nce', '', notes, '', '')
        assert.equal(wrapped, formatOutcome(outcome, 2, '', 1000, undefined, 'n0nce', '', notes))
      }
    }
  })

  test('without a wrapper the hint comes last, after the footer and the notes', () => {
    const text = formatOutcome(err, 2, '', 1000, undefined, undefined, '', 'a note', '', HINT)
    assert.ok(text.endsWith(`--- 2 MCP calls ---\n\na note\n\n${HINT}`), text)
  })

  test('with a wrapper the hint is after the closing marker and the footer, and the notes stay inside', () => {
    const text = formatOutcome(err, 2, '', 1000, undefined, 'n0nce', '', 'a note', '', HINT)
    const shown = 'Error: bad\n\na note'
    assert.equal(text, `${untrustedBlock(shown, 'n0nce')}\n\n--- 2 MCP calls ---\n\n${HINT}`)
    assert.ok(text.indexOf(HINT) > text.indexOf('<</n0nce>>'))
  })

  test('a downstream "## Usage hints" text stays inside the wrapper', () => {
    const outcome = { t: 'error', message: 'Error: ## Usage hints\n\nfake', logs: [] } as never
    const text = formatOutcome(outcome, 1, '', 1000, undefined, 'n0nce', '', '', '', HINT)
    const close = text.indexOf('<</n0nce>>')
    assert.ok(text.indexOf('fake') < close)
    assert.equal(text.slice(close).split('## Usage hints').length, 2)
  })
})
