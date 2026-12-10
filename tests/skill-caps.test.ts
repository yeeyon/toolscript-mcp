import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseConfig, type Env } from '../src/core/config.ts'

const parse = (env: Env) => parseConfig('{"mcpServers":{}}', env, '/usr/bin/node', 'linux')
const caps = (env: Env) => {
  const parsed = parse(env)
  assert.ok(parsed.ok, JSON.stringify(parsed))
  return parsed.config.skillCaps
}

test('skill caps are environment-only and each unset cap keeps its default', () => {
  assert.equal(caps({}), undefined)
  assert.deepEqual(caps({ TOOLSCRIPT_SKILLS_MAX: '20' }), { max: 20, chars: 1000 })
  assert.deepEqual(caps({ TOOLSCRIPT_SKILLS_CHARS: '3000' }), { max: 8, chars: 3000 })
  assert.deepEqual(caps({ TOOLSCRIPT_SKILLS_MAX: '1', TOOLSCRIPT_SKILLS_CHARS: '200' }), { max: 1, chars: 200 })
  assert.deepEqual(caps({ TOOLSCRIPT_SKILLS_MAX: '100', TOOLSCRIPT_SKILLS_CHARS: '8000' }), {
    max: 100,
    chars: 8000,
  })
  assert.equal(parseConfig('{"mcpServers":{},"skillCaps":{"max":20}}', {}, '/usr/bin/node', 'linux').ok, false)
})

test('invalid skill caps give fixed errors without echoing their values', () => {
  for (const raw of ['0', '101', '1.5', '1e1', '0x10', '', ' 8', '8\n', 'fake-private-value'])
    assert.deepEqual(parse({ TOOLSCRIPT_SKILLS_MAX: raw }), {
      ok: false,
      errors: ['TOOLSCRIPT_SKILLS_MAX: must be an integer from 1 to 100'],
    })
  for (const raw of ['199', '8001', '200.5', '200.0', '-300', '', 'fake-private-value'])
    assert.deepEqual(parse({ TOOLSCRIPT_SKILLS_CHARS: raw }), {
      ok: false,
      errors: ['TOOLSCRIPT_SKILLS_CHARS: must be an integer from 200 to 8000'],
    })
  assert.deepEqual(parse({ TOOLSCRIPT_SKILLS_MAX: 'x', TOOLSCRIPT_SKILLS_CHARS: 'y' }), {
    ok: false,
    errors: [
      'TOOLSCRIPT_SKILLS_MAX: must be an integer from 1 to 100',
      'TOOLSCRIPT_SKILLS_CHARS: must be an integer from 200 to 8000',
    ],
  })
})
