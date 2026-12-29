// The lines and errors that the 1.1.0 docs quote (docs/skills.md, docs/protocol.md, FAQ.md) are the strings of the code, so a change of
// a word in the code fails here until the docs follow. tests/docs.check.mjs checks the form of the docs, not these facts.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parseConfig } from '../src/core/config.ts'
import { skillsFindings } from '../src/core/doctor.ts'
import {
  PENDING_BYTES,
  PENDING_MAX,
  PROPOSE_TEXT_MAX,
  PROPOSE_TOOLS_MAX,
  PROPOSE_WHY_MAX,
  pendingLine,
} from '../src/core/proposal.ts'
import { HINTS_USAGE } from '../src/host/hints.ts'
import { USAGE_CAP_KEY, USAGE_CAP_RANKED, USAGE_HEADING, USAGE_LINE, usageCutLine } from '../src/core/skills.ts'
import { SKILL_OFF, SKILL_REASON } from '../src/core/functions.ts'
import { markerLine, missLines, newCheckpoint, ONBOARD_USAGE, UNVERIFIED_LINE } from '../src/core/onboard.ts'
import { NO_ROOTS_DECLARED_LINE, NO_WORKSPACE_LINE } from '../src/host/workspace/rootsround.ts'

const ROOT = path.join(import.meta.dirname, '..')
const page = (name: string) => fs.readFileSync(path.join(ROOT, name), 'utf8')
const skills = page('docs/skills.md')
const protocol = page('docs/protocol.md')
const faq = page('FAQ.md')
const cli = page('docs/cli.md')
const readme = page('README.md')

const configOf = (env: Record<string, string>) => {
  const parsed = parseConfig(
    JSON.stringify({ mcpServers: { a: { command: 'node', args: ['a.js'] } } }),
    env,
    '/usr/bin/node',
    'linux',
  )
  return parsed
}
const errorsOf = (env: Record<string, string>) => {
  const parsed = configOf(env)
  assert.ok(!parsed.ok)
  return parsed.errors
}
const config = (env: Record<string, string>) => {
  const parsed = configOf(env)
  assert.ok(parsed.ok)
  return parsed.config
}

describe('the quoted strings of the 1.1.0 docs', () => {
  test('the reason of a skill line that is not off, in docs/skills.md and docs/configuration.md', () => {
    assert.ok(skills.includes(`\`${SKILL_REASON}\``))
    assert.ok(page('docs/configuration.md').includes(`\`${SKILL_REASON}\``))
    // The reason that export and doctor give for a function with the line.
    assert.equal(SKILL_OFF, 'skill off')
    assert.ok(skills.includes(`the reason \`${SKILL_OFF}\``))
    assert.ok(cli.includes(`the reason \`${SKILL_OFF}\``))
  })

  test('the four lines of the skills check in docs/skills.md', () => {
    const lines = [
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'auto' }), ['jira-hints']),
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SKILLS: '0' }), ['jira-hints']),
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'legacy' }), []),
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'auto' }), []),
    ].map(f => f[0]!.detail)
    assert.deepEqual(lines, [
      'on: 1 skill on a 2026-07-28 connection: jira-hints',
      'off: TOOLSCRIPT_SKILLS=0',
      'off: TOOLSCRIPT_PROTOCOL is not auto, so every connection uses the old protocol',
      'off: no hint file and no saved function applies to a server of this config',
    ])
    for (const line of lines) assert.ok(skills.includes(`\n${line}\n`), line)
  })

  test('the config errors and the stderr line of the Workspace', () => {
    const [protocolError] = errorsOf({ TOOLSCRIPT_PROTOCOL: 'SECRETVALUE' })
    assert.ok(protocol.includes(`\`${protocolError}\``), protocolError)
    const [skillsError] = errorsOf({ TOOLSCRIPT_SKILLS: 'SECRETVALUE' })
    assert.ok(skills.includes(`\`${skillsError}\``), skillsError)
    assert.ok(
      !protocolError!.includes('SECRETVALUE') && !skillsError!.includes('SECRETVALUE'),
      'the value is not repeated',
    )
    assert.ok(protocol.includes(`\`${NO_WORKSPACE_LINE}\``))
    assert.ok(protocol.includes(`\`${NO_ROOTS_DECLARED_LINE}\``))
    assert.ok(faq.includes(`\`${NO_WORKSPACE_LINE}\``))
  })

  test('the lines of onboard that docs/cli.md quotes, and the prompt of the README', () => {
    const ID = '3f2b8c1e-5a4d-4e6f-8a7b-9c0d1e2f3a4b'
    const cp = {
      ...newCheckpoint(ID, '/c.json', new Date()),
      state: 'configured' as const,
      server: 'demo',
      scope: 'user' as const,
    }
    // The docs write <id> where the code prints the attempt id.
    const none = missLines({ kind: 'none' }, cp, undefined).join('\n').replaceAll(ID, '<id>')
    assert.ok(cli.includes('```text\n' + none + '\n```'), none)
    assert.ok(cli.includes('`' + markerLine('<id>') + '`'))
    assert.ok(cli.includes('```text\n' + UNVERIFIED_LINE + '\n```'))
    // Each command of the prompt exists: the usage line of the code names verify and reset.
    assert.match(ONBOARD_USAGE, /onboard \[verify \| reset\]/u)
    const section = readme.slice(readme.indexOf('## Quick start'), readme.indexOf('## Client setup in brief'))
    const blocks = [...section.matchAll(/```text\n([\s\S]*?)\n```/gu)].map(m => m[1]!)
    const [prompt, second] = blocks
    assert.ok(prompt!.split('\n').length <= 12, 'the prompt has at most 12 lines')
    assert.ok(
      prompt!.includes('npx -y toolscript-mcp@latest --version') && prompt!.includes('toolscript-mcp@latest onboard'),
    )
    assert.ok(second!.includes('onboard') && second!.includes('onboard verify'))
    assert.ok(
      section.indexOf(prompt!) < section.indexOf('### Install with the plugin'),
      'the prompt is the first block',
    )
  })

  test('the fixed description of a skill that docs/skills.md quotes', () => {
    const quoted = 'How to call the jira tools through run_code: arguments, result formats and limits.'
    assert.ok(skills.includes(`"${quoted}"`))
  })
})

describe('hint proposals (docs/skills.md and docs/cli.md quote the code)', () => {
  test('the doctor line, the usage and the limits are the ones of the code', () => {
    assert.equal(pendingLine(2), '2 proposals wait: toolscript-mcp hints list')
    assert.ok(cli.includes('`2 proposals wait: toolscript-mcp hints list`'))
    assert.ok(HINTS_USAGE.startsWith('usage: toolscript-mcp hints list|approve <file>|discard <file>'))
    for (const sub of [
      'hints list',
      'hints approve <file> [--as <name>] [--replace <n>:<hash>] [--apply]',
      'hints discard <file> [--apply]',
    ])
      assert.ok(cli.includes(`toolscript-mcp ${sub}`), sub)
    assert.ok(cli.includes('`another hints command is running`'))
    assert.ok(
      skills.includes(`1 to ${PROPOSE_TEXT_MAX} characters`) && skills.includes(`1 to ${PROPOSE_WHY_MAX} characters`),
    )
    assert.ok(
      skills.includes(`at most ${PROPOSE_TOOLS_MAX} names`) && skills.includes(`at most ${PENDING_MAX} proposals wait`),
    )
    assert.ok(cli.includes(`at most ${PENDING_BYTES.toLocaleString('en-US')} bytes`))
    assert.ok(cli.includes(`at most ${PENDING_MAX} proposals`))
  })

  test('the hints in search_tools: the heading, the fixed line, both cut lines and both caps', () => {
    const rank = USAGE_CAP_RANKED.toLocaleString('en-US')
    assert.ok(skills.includes(`\`${USAGE_HEADING}\``))
    assert.ok(skills.includes(USAGE_LINE))
    assert.ok(skills.includes(`\`${usageCutLine('<key>')}\``))
    assert.ok(skills.includes(`\`${usageCutLine()}\``))
    assert.ok(skills.includes(`at most ${rank} characters for a search with words`))
    assert.ok(skills.includes(`${USAGE_CAP_KEY.toLocaleString('en-US')} for a search for a server key`))
    assert.ok(page('docs/configuration.md').includes(`at most ${rank} characters`))
  })
})
