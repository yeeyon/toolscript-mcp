// The lines and errors that the 1.1.0 docs quote (docs/skills.md, docs/protocol.md, FAQ.md) are the strings of the code, so a change of
// a word in the code fails here until the docs follow. tests/docs.check.mjs checks the form of the docs, not these facts.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parseConfig } from '../src/core/config.ts'
import { skillsFindings } from '../src/core/doctor.ts'
import { NO_WORKSPACE_LINE } from '../src/host/workspace/rootsround.ts'

const ROOT = path.join(import.meta.dirname, '..')
const page = (name: string) => fs.readFileSync(path.join(ROOT, name), 'utf8')
const skills = page('docs/skills.md')
const protocol = page('docs/protocol.md')
const faq = page('FAQ.md')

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
  test('the four lines of the skills check in docs/skills.md', () => {
    const lines = [
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'auto' }), ['jira-hints']),
      skillsFindings(config({ TOOLSCRIPT_PROTOCOL: 'auto', TOOLSCRIPT_SKILLS: '0' }), ['jira-hints']),
      skillsFindings(config({}), []),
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
    assert.ok(faq.includes(`\`${NO_WORKSPACE_LINE}\``))
  })

  test('the fixed description of a skill that docs/skills.md quotes', () => {
    const quoted = 'How to call the jira tools through run_code: arguments, result formats and limits.'
    assert.ok(skills.includes(`"${quoted}"`))
  })
})
