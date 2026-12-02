// Fix round 1 of the hint proposals: the writer and the reader of a proposal file agree on the flags, the raw frontmatter lines that
// a proposal never has, a lone surrogate, a name with an escape character in `hints list`, the retry of a blocked rename, the
// wording of the skill name, and a byte order mark in a hint file or a proposal.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hintFileName, newHintFlags, parseHint, withoutReview } from '../src/core/hints.ts'
import {
  checkProposal,
  inspectPending,
  pendingText,
  planApprove,
  type Fields,
  type Proposal,
} from '../src/core/proposal.ts'
import { skillsOf } from '../src/core/skills.ts'
import { hintsFolder, pendingHintsFolder } from '../src/core/paths.ts'
import { blockedRetry, writeConfig } from '../src/host/configfile.ts'
import { runHints } from '../src/host/hints.ts'
import { loadSkills } from '../src/host/skills.ts'

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-hints-fix-')))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))
let n = 0
const newHome = (): string => {
  const home = path.join(ROOT, `home${n++}`)
  fs.mkdirSync(home, { recursive: true })
  return home
}
const BOM = '﻿'
const KEYS = new Set(['atlassian'])
const fields = (over: Partial<Fields> = {}): Fields => ({
  server: 'atlassian',
  text: 'Use cloudId from getAccessibleAtlassianResources.',
  why: 'The call failed without it.',
  tools: [],
  ...over,
})
const fileOf = (f: Fields, id = 'abc123def456') => `${hintFileName(f.server, f.tools).replace(/\.md$/, '')}--${id}.md`
const proposal = (over: Partial<Fields> = {}): Proposal => {
  const f = fields(over)
  const r = inspectPending(fileOf(f), pendingText(f, []))
  assert.ok(r.ok)
  return r.proposal
}
const cli = async (home: string, ...args: string[]) => {
  const lines: string[] = []
  const code = await runHints(args, {
    env: {},
    platform: process.platform,
    home,
    version: '0',
    launch: { kind: 'node', main: '/x/main.js' },
    print: t => lines.push(t),
  })
  return { code, text: lines.join('\n') }
}

describe('finding 1: the writer and the reader agree on the flags', () => {
  const LONG =
    'See mcp__github-personal__list_pull_request_review_comments, mcp__github-personal__get_pull_request_review_threads and mcp__github-personal__create_pull_request_review_comment.'
  test('a text that names three long tools of another server is taken by checkProposal and read back by inspectPending', () => {
    const checked = checkProposal({ server: 'atlassian', text: LONG, why: 'w', tools: [] }, KEYS)
    assert.ok(checked.ok)
    const flags = newHintFlags(undefined, checked.fields.text, ['atlassian'], false, [])
    assert.ok(
      flags.some(f => f.length > 200),
      'the flag is over 200 characters',
    )
    const read = inspectPending(
      checked.fileName.replace(/\.md$/, '--abc123def456.md'),
      pendingText(checked.fields, flags),
    )
    assert.ok(read.ok, JSON.stringify(read))
    assert.ok(read.proposal.flags.every(f => f.length <= 200))
    assert.ok(read.proposal.flags.some(f => f.startsWith('It names a tool of another server')))
  })

  test('every flag that a proposal can carry round trips', () => {
    for (const text of [
      'See https://example.com/x and a@b.example and the password',
      'x'.repeat(40) + ' ' + 'k'.repeat(64),
      LONG,
    ]) {
      const f = fields({ text: text.slice(0, 400) })
      const flags = newHintFlags(undefined, f.text, ['atlassian'], false, ['mcp__other__some_long_tool_name'])
      assert.ok(inspectPending(fileOf(f), pendingText(f, flags)).ok, text.slice(0, 40))
    }
  })
})

describe('finding 2: a raw identify, remove or replace line is never taken', () => {
  const base = pendingText(fields(), [])
  const file = fileOf(fields())
  for (const [name, line, pattern] of [
    ['a lone replace line', 'replace: "y"', /removes or changes/],
    ['an unquoted remove line', 'remove: x', /removes or changes/],
    ['an unquoted identify line', 'identify: x', /identify/],
    ['a remove line with spaces before the colon', 'remove : "x"', /removes or changes/],
  ] as const)
    test(`refuses ${name}`, () => {
      const r = inspectPending(file, base.replace('servers:', `${line}\nservers:`))
      assert.equal(r.ok, false)
      if (!r.ok) assert.match(r.reason, pattern)
    })
})

describe('finding 5: a lone surrogate', () => {
  test('is refused in text, why and flags, on the way in and on the way back', () => {
    const lone = 'a\ud800b'
    assert.equal(checkProposal({ server: 'atlassian', text: lone, why: 'w', tools: [] }, KEYS).ok, false)
    assert.equal(checkProposal({ server: 'atlassian', text: 't', why: lone, tools: [] }, KEYS).ok, false)
    const f = fields({ text: lone })
    assert.equal(inspectPending(fileOf(f), pendingText(f, [])).ok, false)
    const g = fields()
    assert.equal(inspectPending(fileOf(g), pendingText(g, [lone])).ok, false)
    // A whole pair is no lone surrogate.
    assert.ok(checkProposal({ server: 'atlassian', text: 'a \u{1F600} b', why: 'w', tools: [] }, KEYS).ok)
  })
})

describe('finding 3: list prints a name that fails the pattern as JSON', () => {
  test('an escape character in a name never reaches the output raw', async t => {
    if (process.platform === 'win32') {
      t.skip('Windows has no escape character in a name')
      return
    }
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'a\u001b[31mred\rb.md'), 'x')
    const r = await cli(home, 'list')
    assert.equal(r.code, 0)
    assert.ok(!r.text.includes('\u001b') && !r.text.includes('\r'), JSON.stringify(r.text))
    assert.ok(r.text.includes('\\u001b'))
  })

  test('a long name is cut to 80 characters', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${'N'.repeat(100)}.md`), 'x')
    const r = await cli(home, 'list')
    assert.ok(r.text.includes('N'.repeat(80)) && !r.text.includes('N'.repeat(81)))
  })
})

describe('finding 4: the rename onto a hint file is tried again when another process blocks it', () => {
  const blocked = (code: string) => Object.assign(new Error('x'), { code })
  test('EPERM, EACCES and EBUSY are tried again, and the result is the one of the try that works', async () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0
      const value = await blockedRetry(
        async () => {
          if (++calls < 3) throw blocked(code)
          return 'done'
        },
        10,
        1,
      )
      assert.equal(value, 'done')
      assert.equal(calls, 3)
    }
  })
  test('another error is thrown at once, and a block that stays is thrown after the tries', async () => {
    let calls = 0
    await assert.rejects(
      blockedRetry(
        async () => {
          calls++
          throw blocked('ENOSPC')
        },
        10,
        1,
      ),
      { code: 'ENOSPC' },
    )
    assert.equal(calls, 1)
    calls = 0
    await assert.rejects(
      blockedRetry(
        async () => {
          calls++
          throw blocked('EBUSY')
        },
        3,
        1,
      ),
      { code: 'EBUSY' },
    )
    assert.equal(calls, 4)
  })
})

describe('round 2: writeConfig with retryBlocked', () => {
  test('replaces an existing file, makes a new one, and leaves no temp file; a new file that exists is still EEXIST', async () => {
    const dir = path.join(ROOT, `wc${n++}`)
    fs.mkdirSync(dir)
    const file = path.join(dir, 'a.md')
    await writeConfig(file, 'one', false, true)
    await writeConfig(file, 'two', true, true)
    assert.equal(fs.readFileSync(file, 'utf8'), 'two')
    await assert.rejects(writeConfig(file, 'three', false, true), { code: 'EEXIST' })
    assert.equal(fs.readFileSync(file, 'utf8'), 'two')
    assert.deepEqual(fs.readdirSync(dir), ['a.md'])
  })
})

describe('finding 6: approve says the skill name is the usual one', () => {
  test('the dry run and the apply say that the name can differ', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    const f = fields()
    fs.writeFileSync(path.join(dir, fileOf(f)), pendingText(f, []))
    for (const args of [[], ['--apply']]) {
      const r = await cli(home, 'approve', fileOf(f), ...args)
      assert.equal(r.code, 0, r.text)
      assert.match(r.text, /skill: toolscript:atlassian-hints \(the usual name; it can differ/)
    }
  })
})

describe('finding 9: a byte order mark in a hint file or a proposal', () => {
  const approved = `${BOM}---\nservers: ["atlassian"]\n---\n- old fact\n`
  test('parseHint reads a hint file with a BOM: servers, tools and body', () => {
    const hint = parseHint(`${BOM}---\nservers: ["atlassian"]\ntools: ["get_a"]\n---\n- a fact\n`, 'a.md', 'user')
    assert.deepEqual(hint.servers, ['atlassian'])
    assert.deepEqual(hint.tools, ['get_a'])
    assert.equal(hint.body, '- a fact')
    assert.equal(parseHint(`${BOM}- bare\n`, 'a.md', 'user').body, '- bare')
  })

  test('withoutReview keeps the frontmatter of a text with a BOM', () => {
    const text = withoutReview(`${BOM}---\nservers: ["a"]\nwhy: "w"\n---\n- x\n`)
    assert.ok(!text.includes('why:') && text.includes('servers: ["a"]'))
  })

  test('skillsOf gives a skill for a user hint file with a BOM', () => {
    const [skill] = skillsOf({
      hints: [{ scope: 'user', file: 'atlassian.md', text: approved }],
      functions: [],
      targets: [{ serverKey: 'atlassian' }],
    })
    assert.equal(skill?.name, 'atlassian-hints')
    assert.ok(skill.text.includes('old fact'))
  })

  test('the reader of the files gives the skill of a BOM file on the disk', () => {
    const home = newHome()
    fs.mkdirSync(hintsFolder(home), { recursive: true })
    fs.writeFileSync(path.join(hintsFolder(home), 'atlassian.md'), approved)
    const bundledDir = path.join(ROOT, 'bundled')
    fs.mkdirSync(bundledDir, { recursive: true })
    const skills = loadSkills({ home, bundledDir, log: () => {} }, [{ serverKey: 'atlassian' }])
    assert.deepEqual(
      skills.map(s => s.name),
      ['atlassian-hints'],
    )
  })

  test('approve onto a target with a BOM adds one bullet and keeps every other byte, the BOM too', () => {
    const plan = planApprove(proposal(), { kind: 'file', text: approved }, 1)
    assert.ok(plan.ok)
    assert.equal(plan.changed, true)
    assert.equal(plan.text, `${approved}- Use cloudId from getAccessibleAtlassianResources.\n`)
    // And again: the bullet that the file holds is not added twice.
    const again = planApprove(proposal(), { kind: 'file', text: plan.text }, 1)
    assert.ok(again.ok && !again.changed)
  })

  test('a proposal with a BOM is taken', () => {
    const f = fields()
    const r = inspectPending(fileOf(f), `${BOM}${pendingText(f, [])}`)
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.proposal.server, 'atlassian')
  })

  test('approve --apply onto a BOM target on the disk', async () => {
    const home = newHome()
    fs.mkdirSync(pendingHintsFolder(home), { recursive: true })
    fs.mkdirSync(hintsFolder(home), { recursive: true })
    fs.writeFileSync(path.join(hintsFolder(home), 'atlassian.md'), approved)
    const f = fields()
    fs.writeFileSync(path.join(pendingHintsFolder(home), fileOf(f)), `${BOM}${pendingText(f, [])}`)
    const r = await cli(home, 'approve', fileOf(f), '--apply')
    assert.equal(r.code, 0, r.text)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'atlassian.md'), 'utf8'),
      `${approved}- Use cloudId from getAccessibleAtlassianResources.\n`,
    )
  })
})
