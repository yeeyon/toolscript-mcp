// The files of the hint proposals (items 6, 8, 10 to 17, 19, 23), in a temp HOME only: the handler of add_hint writes only
// hints/pending/, and `toolscript-mcp hints` reads that folder and the one target, writes it by the rules of the bar, and removes
// the proposal. Two approve processes at once never lose or double a bullet.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ServerState } from '../src/core/catalog.ts'
import { hintsFolder, hintsLockFile, pendingHintsFolder } from '../src/core/paths.ts'
import { pendingLine, pendingText, PENDING_NAME, type Fields } from '../src/core/proposal.ts'
import type { ServerKey } from '../src/core/config.ts'
import { hintFileName } from '../src/core/hints.ts'
import { runHints } from '../src/host/hints.ts'
import { listMarkdown, proposeHint, readRegular } from '../src/host/hintpending.ts'
import { loadSkills } from '../src/host/skills.ts'

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-hints-fs-')))
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }))
let n = 0
const newHome = (): string => {
  const home = path.join(ROOT, `home${n++}`)
  fs.mkdirSync(home, { recursive: true })
  return home
}
const WIN = process.platform === 'win32'
const KEYS = new Set(['notes', 'fake', 'atlassian'])
const key = (k: string) => k as ServerKey
const CONNECTED: ServerState[] = [
  { key: key('notes'), status: 'connected', tools: [{ name: 'get_a' }, { name: 'get_b' }] as never },
]
const good = {
  server: 'notes',
  text: 'Use cloudId from getAccessibleAtlassianResources.',
  why: 'The call failed without it.',
}
const propose = (home: string, over: object = {}, states: readonly ServerState[] = CONNECTED) =>
  proposeHint({ ...good, ...over }, { home, keys: KEYS, states })

/** Every file and folder under a folder, with the bytes of a file, so a test can compare two states of a HOME. */
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      const rel = path.relative(dir, full)
      if (e.isDirectory()) {
        out[rel] = '<dir>'
        walk(full)
      } else out[rel] = fs.readFileSync(full, 'utf8')
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return out
}
const mode = (file: string): number => fs.statSync(file).mode & 0o777

const f = (over: Partial<Fields> = {}): Fields => ({ ...good, tools: [], ...over })
const nameOf = (fields: Fields, id: string) => `${hintFileName(fields.server, []).replace(/\.md$/, '')}--${id}.md`
/** A proposal file as the handler writes it, put in pending/ directly. */
const putPending = (home: string, fields: Fields = f(), id = 'abc123def456', flags: string[] = []): string => {
  const dir = pendingHintsFolder(home)
  fs.mkdirSync(dir, { recursive: true })
  const name = nameOf(fields, id)
  fs.writeFileSync(path.join(dir, name), pendingText(fields, flags))
  return name
}
const putHint = (home: string, name: string, text: string): void => {
  fs.mkdirSync(hintsFolder(home), { recursive: true })
  fs.writeFileSync(path.join(hintsFolder(home), name), text)
}
const cli = async (home: string, ...args: string[]): Promise<{ code: number; text: string }> => {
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

describe('add_hint writes one proposal file (items 5 to 9)', () => {
  test('one file in hints/pending/, nothing else in hints/, a 0600 file in a 0700 folder', async () => {
    const home = newHome()
    const r = await propose(home, { tools: ['get_b', 'get_a'] })
    assert.equal(r.isError, false, r.text)
    assert.deepEqual(
      Object.keys(snapshot(hintsFolder(home))).sort(),
      ['pending', path.join('pending', fs.readdirSync(pendingHintsFolder(home))[0]!)].sort(),
    )
    const [file] = fs.readdirSync(pendingHintsFolder(home))
    assert.match(file!, PENDING_NAME)
    assert.ok(file!.startsWith('notes--'), file)
    assert.match(file!.split('--')[1]!, /^[a-z0-9]{12}\.md$/)
    const text = fs.readFileSync(path.join(pendingHintsFolder(home), file!), 'utf8')
    assert.match(
      text,
      /^---\nservers: \["notes"\]\ntools: \["get_a", "get_b"\]\nwhy: "The call failed without it\."\n---\n- Use cloudId/,
    )
    assert.ok(!text.includes('flags:'), 'a connected server has no flag')
    if (!WIN) {
      assert.equal(mode(path.join(pendingHintsFolder(home), file!)), 0o600)
      assert.equal(mode(pendingHintsFolder(home)), 0o700)
    }
    // No temp file is left.
    assert.deepEqual(fs.readdirSync(pendingHintsFolder(home)), [file])
  })

  test('the result is at most 400 characters, names the file and the list command, and holds no path, no text and no why', async () => {
    const home = newHome()
    const r = await propose(home)
    const [file] = fs.readdirSync(pendingHintsFolder(home))
    assert.ok(r.text.length <= 400)
    assert.ok(r.text.includes(file!))
    assert.ok(r.text.includes('toolscript-mcp hints list'))
    assert.match(r.text, /waits for the person/)
    assert.ok(
      !r.text.includes(home) &&
        !r.text.includes('--apply') &&
        !r.text.includes(good.text) &&
        !r.text.includes(good.why),
    )
  })

  test('a refused proposal writes nothing, and makes no folder', async () => {
    const home = newHome()
    for (const over of [{ server: 'nope' }, { text: '' }, { why: 'a\nb' }, { tools: ['a b'] }]) {
      const r = await propose(home, over)
      assert.equal(r.isError, true)
      assert.ok(r.text.startsWith('Refused:') && !r.text.includes(home))
    }
    assert.equal(fs.existsSync(path.join(home, '.toolscript-mcp')), false)
  })

  test('a server that is not connected is flagged; a lazy server asleep is not "not connected"', async () => {
    const home = newHome()
    await propose(home, { server: 'fake' }, [])
    const asleep: ServerState[] = [{ key: key('fake'), status: 'asleep', tools: [{ name: 'x' }] as never }]
    await propose(home, { server: 'fake', text: 'another fact for fake' }, asleep)
    const files = fs.readdirSync(pendingHintsFolder(home)).sort()
    const text = (name: string) => fs.readFileSync(path.join(pendingHintsFolder(home), name), 'utf8')
    const flagged = files.filter(name => text(name).includes('Its server is not connected in this session.'))
    assert.equal(flagged.length, 1)
    assert.ok(text(flagged[0]!).includes('Use cloudId'))
  })

  test('two proposals at once are two files', async () => {
    const home = newHome()
    const [a, b] = await Promise.all([propose(home, { text: 'one fact' }), propose(home, { text: 'two facts' })])
    assert.ok(!a.isError && !b.isError)
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 2)
  })

  test('with 32 *.md files in pending/ it refuses with a fixed text and writes none', async () => {
    const home = newHome()
    for (let i = 0; i < 32; i++) putPending(home, f({ text: `fact ${i}` }), `id${String(i).padStart(4, '0')}`)
    const r = await propose(home, { text: 'one too many' })
    assert.equal(r.isError, true)
    assert.match(r.text, /32 proposals already wait/)
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 32)
    // 31 files: the 32nd is taken.
    fs.rmSync(path.join(pendingHintsFolder(home), fs.readdirSync(pendingHintsFolder(home))[0]!))
    assert.equal((await propose(home, { text: 'the 32nd' })).isError, false)
  })

  test('64 concurrent proposals leave exactly 32 files and the rest get the cap answer', async () => {
    const home = newHome()
    const answers = await Promise.all(Array.from({ length: 64 }, (_, i) => propose(home, { text: `fact ${i}` })))
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 32)
    assert.equal(answers.filter(a => !a.isError).length, 32)
    assert.equal(answers.filter(a => /32 proposals already wait/.test(a.text)).length, 32)
  })

  test('a duplicate of a pending hint is answered as a duplicate when 32 already wait', async () => {
    const home = newHome()
    for (let i = 0; i < 31; i++) putPending(home, f({ text: `fact ${i}` }), `id${String(i).padStart(4, '0')}`)
    assert.equal((await propose(home)).isError, false)
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 32)
    const again = await propose(home)
    assert.match(again.text, /already waits as/)
    assert.doesNotMatch(again.text, /already wait\./)
  })

  test('an argument that add_hint does not have is refused with the known names, and nothing is written', async () => {
    const home = newHome()
    const r = await propose(home, { scope: 'project' })
    assert.equal(r.isError, true)
    assert.match(r.text, /takes only these arguments: server, text, why, tools/)
    assert.doesNotMatch(r.text, /scope|project/)
    assert.equal(fs.existsSync(pendingHintsFolder(home)), false)
  })

  test('only a failed server is "not connected": connecting and asleep are not', async () => {
    const k = key('notes')
    const flagged = (states: ServerState[]) => {
      const home = newHome()
      return propose(home, {}, states).then(() => {
        const dir = pendingHintsFolder(home)
        return fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]!), 'utf8').includes('is not connected')
      })
    }
    assert.equal(await flagged([{ key: k, status: 'connecting' }]), false)
    assert.equal(await flagged([{ key: k, status: 'asleep', tools: [] } as never]), false)
    assert.equal(await flagged([{ key: k, status: 'connected', tools: [] }]), false)
    assert.equal(await flagged([{ key: k, status: 'failed', reason: 'x' }]), true)
  })

  test('the same hint already pending, or already in hints/<name>.md, is not written again', async () => {
    const home = newHome()
    assert.equal((await propose(home)).isError, false)
    const again = await propose(home, { text: '  Use   cloudId from getAccessibleAtlassianResources.  ' })
    assert.equal(again.isError, true)
    assert.match(again.text, /already waits as notes--[a-z0-9]{12}\.md/)
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 1)
    // Other tools: another hint.
    assert.equal((await propose(home, { tools: ['get_a'] })).isError, false)
    // Already approved.
    putHint(home, 'fake.md', '---\nservers: ["fake"]\n---\n- A fact that is approved.\n')
    const before = snapshot(home)
    const approved = await propose(home, { server: 'fake', text: 'A fact that is approved.' })
    assert.equal(approved.isError, true)
    assert.match(approved.text, /already in an approved hint file/)
    assert.deepEqual(snapshot(home), before)
  })

  test('it never touches a file directly in hints/', async () => {
    const home = newHome()
    putHint(home, 'notes.md', '---\nservers: ["notes"]\n---\n- old\n')
    putHint(home, 'other.md', 'x')
    const before = snapshot(hintsFolder(home))
    await propose(home)
    await propose(home, { text: 'second' })
    const after = snapshot(hintsFolder(home))
    for (const [name, text] of Object.entries(before)) assert.equal(after[name], text, name)
    assert.deepEqual(
      Object.keys(after)
        .filter(k => !k.startsWith('pending'))
        .sort(),
      Object.keys(before).sort(),
    )
  })

  test('a pending/ that is a link is not written through', async t => {
    const home = newHome()
    const outside = path.join(ROOT, `outside${n++}`)
    fs.mkdirSync(outside)
    fs.mkdirSync(hintsFolder(home), { recursive: true })
    try {
      fs.symlinkSync(outside, pendingHintsFolder(home), 'junction')
    } catch {
      t.skip('no link here')
      return
    }
    const r = await propose(home)
    assert.equal(r.isError, true)
    assert.ok(!r.text.includes(home) && !r.text.includes(outside))
    assert.deepEqual(fs.readdirSync(outside), [])
  })
})

describe('where an approved hint goes (the rule of 2026-12-02)', () => {
  const BUNDLED = path.join(import.meta.dirname, '..', 'hints')
  const atlassian = (over: Partial<Fields> = {}): Fields => f({ server: 'atlassian', ...over })

  test('a proposal for atlassian goes to jira.md, and the restarted server lists only jira-hints', async () => {
    const home = newHome()
    const name = putPending(home, atlassian({ tools: ['getJiraIssue', 'searchJiraIssuesUsingJql'] }))
    const dry = await cli(home, 'approve', name)
    assert.match(dry.text, /goes to jira\.md \(skill jira-hints, new file\)/)
    assert.match(dry.text, /use --as <name> for another file/)
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(fs.readdirSync(hintsFolder(home)).sort(), ['jira.md', 'pending'])
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'jira.md'), 'utf8'),
      '---\nservers: ["atlassian"]\n---\n- (getJiraIssue, searchJiraIssuesUsingJql) Use cloudId from getAccessibleAtlassianResources.\n',
    )
    const skills = loadSkills({ home, bundledDir: BUNDLED, log: () => {} }, [{ serverKey: 'atlassian' }])
    assert.deepEqual(
      skills.map(s => s.name),
      ['jira-hints'],
    )
    assert.ok(skills[0]!.text.includes('- (getJiraIssue, searchJiraIssuesUsingJql) Use cloudId'))
    assert.ok(skills[0]!.text.includes('atlassianUserInfo'), 'the bundled body is there too')
  })

  test('a second proposal appends to the same jira.md and keeps its front matter', async () => {
    const home = newHome()
    putHint(home, 'jira.md', '---\nservers: [Jira]\n---\n- old\n')
    const name = putPending(home, atlassian())
    const dry = await cli(home, 'approve', name)
    assert.match(dry.text, /goes to jira\.md \(skill jira-hints, appended\)/)
    assert.equal((await cli(home, 'approve', name, '--apply')).code, 0)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'jira.md'), 'utf8'),
      '---\nservers: [Jira]\n---\n- old\n- Use cloudId from getAccessibleAtlassianResources.\n',
    )
  })

  test("the person's file comes before a bundled one, and the dry run names the other", async () => {
    const home = newHome()
    putHint(home, 'team.md', '---\nservers: [atlassian]\n---\n- t\n')
    const name = putPending(home, atlassian())
    const dry = await cli(home, 'approve', name)
    assert.match(dry.text, /goes to team\.md \(skill team-hints, appended\)/)
    assert.match(dry.text, /reach atlassian too: jira\.md\. The first one is used\./)
  })

  test('a server that no hint file reaches goes to <server>.md', async () => {
    const home = newHome()
    const name = putPending(home, f({ server: 'fake' }))
    assert.match((await cli(home, 'approve', name)).text, /goes to fake\.md \(skill fake-hints, new file\)/)
  })

  test('--as picks the file, in the dry run command too, and an existing file is appended', async () => {
    const home = newHome()
    const name = putPending(home, atlassian())
    const dry = await cli(home, 'approve', name, '--as', 'team-notes')
    assert.match(dry.text, /goes to team-notes\.md \(skill team-notes-hints, new file\)/, dry.text)
    assert.ok(dry.text.includes(`hints approve "${name}" --as team-notes --apply`), dry.text)
    const first = await cli(home, 'approve', name, '--as', 'team-notes', '--apply')
    assert.equal(first.code, 0, first.text)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'team-notes.md'), 'utf8'),
      '---\nservers: ["atlassian"]\n---\n- Use cloudId from getAccessibleAtlassianResources.\n',
    )
    const second = putPending(home, atlassian({ text: 'Another fact.' }), 'zzz123def456')
    const next = await cli(home, 'approve', second, '--as', 'team-notes', '--apply')
    assert.equal(next.code, 0, next.text)
    assert.match(fs.readFileSync(path.join(hintsFolder(home), 'team-notes.md'), 'utf8'), /\n- Another fact\.\n$/)
  })

  test('--as onto an existing file that reaches the server is appended; one that does not is refused', async () => {
    const home = newHome()
    putHint(home, 'reaches.md', '---\nservers: [Atlassian]\n---\n- old\n')
    putHint(home, 'other.md', '---\nservers: [datadog]\n---\n- old\n')
    putHint(home, 'plain.md', '- no front matter\n')
    const name = putPending(home, atlassian())
    const ok = await cli(home, 'approve', name, '--as', 'reaches', '--apply')
    assert.equal(ok.code, 0, ok.text)
    assert.match(fs.readFileSync(path.join(hintsFolder(home), 'reaches.md'), 'utf8'), /\n- Use cloudId[^\n]*\n$/)
    const again = putPending(home, atlassian({ text: 'More.' }), 'bbb123def456')
    const before = snapshot(home)
    for (const as of ['other', 'plain']) {
      const dry = await cli(home, 'approve', again, '--as', as)
      assert.equal(dry.code, 0, dry.text)
      assert.ok(
        dry.text.includes(
          `${as}.md does not reach atlassian, so the hint will not apply to it. Pick a file that reaches it, or a new name.`,
        ),
        dry.text,
      )
      assert.ok(!dry.text.includes('--apply'), 'no command to run')
      const applied = await cli(home, 'approve', again, '--as', as, '--apply')
      assert.equal(applied.code, 2, applied.text)
      assert.match(applied.text, /does not reach atlassian/)
    }
    assert.deepEqual(snapshot(home), before)
  })

  test('a bad --as is refused with exit 2 and changes no byte', async () => {
    const home = newHome()
    const name = putPending(home, atlassian())
    const before = snapshot(home)
    for (const bad of ['../x', 'A B', 'pending', 'a'.repeat(41), 'x.md', 'con', '']) {
      for (const apply of [[], ['--apply']]) {
        const r = await cli(home, 'approve', name, '--as', bad, ...apply)
        assert.equal(r.code, 2, bad)
        assert.match(r.text, /--as takes a plain name/)
      }
    }
    assert.equal((await cli(home, 'discard', name, '--as', 'ok')).code, 2)
    assert.equal((await cli(home, 'list', '--as', 'ok')).code, 2)
    assert.deepEqual(snapshot(home), before)
  })

  test('add_hint says a hint is approved when the file that reaches its server holds it', async () => {
    const home = newHome()
    putHint(
      home,
      'jira.md',
      '---\nservers: [Atlassian]\n---\n- (get_a) Use cloudId from getAccessibleAtlassianResources.\n',
    )
    const r = await propose(home, { server: 'atlassian', tools: ['get_a'] })
    assert.equal(r.isError, true)
    assert.match(r.text, /already in an approved hint file/)
  })
})

describe('the skill list does not change with pending/ (item 19)', () => {
  test('0, 1 and 32 files in pending/ give the same skills and no line of the reader', () => {
    const home = newHome()
    putHint(home, 'notes.md', '---\nservers: ["notes"]\n---\n- a hint\n')
    const bundledDir = path.join(ROOT, 'bundled')
    fs.mkdirSync(bundledDir, { recursive: true })
    const run = (): { skills: string; lines: string[] } => {
      const lines: string[] = []
      const skills = loadSkills({ home, bundledDir, log: l => lines.push(l) }, [{ serverKey: 'notes' }])
      return {
        skills: JSON.stringify(skills),
        lines: lines.filter(l => !l.includes('sha256.json') && !l.includes('bundled')),
      }
    }
    const zero = run()
    assert.equal(JSON.parse(zero.skills).length, 1)
    putPending(home)
    const one = run()
    for (let i = 0; i < 31; i++) putPending(home, f({ text: `fact ${i}` }), `id${String(i).padStart(4, '0')}`)
    const many = run()
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 32)
    assert.deepEqual(one, zero)
    assert.deepEqual(many, zero)
  })
})

describe('the commands that hints prints', () => {
  test('list prints one pair of dry-run commands however many proposals wait, and no line ends in a space', async () => {
    const home = newHome()
    const names = [0, 1, 2].map(i => putPending(home, f({ text: `fact ${i}` }), `id${i}`))
    const listed = await cli(home, 'list')
    assert.equal(listed.code, 0)
    const commands = listed.text.split('\n').filter(l => / hints (approve|discard) /.test(l))
    assert.equal(commands.length, 2)
    const dry = [await cli(home, 'approve', names[0]!), await cli(home, 'discard', names[0]!)]
    for (const r of [listed, ...dry]) for (const line of r.text.split('\n')) assert.equal(line, line.trimEnd(), line)
  })

  test('approve and discard with no file name print the usage line', async () => {
    const home = newHome()
    for (const sub of ['approve', 'discard']) {
      for (const args of [[sub], [sub, '--apply']]) {
        const r = await cli(home, ...args)
        assert.equal(r.code, 2)
        assert.match(r.text, /^usage: toolscript-mcp hints /)
        assert.doesNotMatch(r.text, /undefined/)
      }
    }
  })
})

describe('the doctor line (item 23)', () => {
  test('a directory list of pending/ gives none for 0 or no folder, "1 proposal waits", and "32+" for 33', () => {
    const home = newHome()
    const line = () => {
      const l = listMarkdown(pendingHintsFolder(home))
      return l.kind === 'ok' ? pendingLine(l.names.length) : undefined
    }
    assert.equal(line(), undefined)
    fs.mkdirSync(pendingHintsFolder(home), { recursive: true })
    assert.equal(line(), undefined)
    putPending(home)
    fs.writeFileSync(path.join(pendingHintsFolder(home), 'note.txt'), 'x')
    assert.equal(line(), '1 proposal waits: toolscript-mcp hints list')
    for (let i = 0; i < 32; i++) putPending(home, f({ text: `fact ${i}` }), `id${String(i).padStart(4, '0')}`)
    assert.equal(line(), '32+ proposals wait: toolscript-mcp hints list')
  })
})

describe('hints list (items 10 to 12)', () => {
  test('an empty or missing folder is one line and exit 0', async () => {
    const home = newHome()
    assert.deepEqual(await cli(home, 'list'), { code: 0, text: 'No proposals wait.' })
    fs.mkdirSync(pendingHintsFolder(home), { recursive: true })
    assert.deepEqual(await cli(home, 'list'), { code: 0, text: 'No proposals wait.' })
  })

  test('it shows file, server, tools, text, why and flags, then the dry-run commands, and changes no byte', async () => {
    const home = newHome()
    const name = putPending(
      home,
      f({ tools: ['get_a'], text: 'See https://example.com for the format.' }),
      'abc123def456',
      ['Its server is not connected in this session.'],
    )
    fs.writeFileSync(path.join(pendingHintsFolder(home), 'note.txt'), 'not a proposal')
    const before = snapshot(home)
    const r = await cli(home, 'list')
    assert.equal(r.code, 0)
    assert.ok(r.text.includes(name))
    assert.match(r.text, /server: notes/)
    assert.match(r.text, /tools: get_a/)
    assert.match(r.text, /hint: See https:\/\/example\.com/)
    assert.match(r.text, /why: The call failed without it\./)
    assert.equal(r.text.split('Its server is not connected in this session.').length, 2, 'a flag is shown once')
    assert.match(r.text, /It contains a link\./)
    assert.ok(
      r.text.includes(`    node "/x/main.js" hints approve "${name}"`) && r.text.includes(`hints discard "${name}"`),
    )
    assert.ok(!r.text.includes('--apply'))
    assert.ok(!r.text.includes('note.txt'))
    assert.deepEqual(snapshot(home), before)
  })

  test('a file that is not taken shows its name and a fixed reason, never its text', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'x--abc.md'), 'SECRET-TEXT-ONE')
    fs.writeFileSync(path.join(dir, 'Bad Name.md'), 'SECRET-TEXT-TWO')
    fs.writeFileSync(path.join(dir, 'big--abc.md'), 'SECRET-TEXT-THREE' + 'x'.repeat(9000))
    fs.writeFileSync(path.join(dir, 'utf--abc.md'), Buffer.from([0xff, 0xfe, 0x53]))
    fs.writeFileSync(
      path.join(dir, 'ident--abc.md'),
      '---\nservers: ["a"]\nidentify: ["SECRET-TEXT-FOUR"]\nwhy: "w"\n---\n- t\n',
    )
    const r = await cli(home, 'list')
    assert.equal(r.code, 0)
    for (const name of ['x--abc.md', 'Bad Name.md', 'big--abc.md', 'utf--abc.md', 'ident--abc.md'])
      assert.ok(r.text.includes(name), name)
    assert.ok(!r.text.includes('SECRET-TEXT'), r.text)
    assert.match(r.text, /big--abc\.md is not taken: it is over 8192 bytes/)
    assert.match(r.text, /utf--abc\.md is not taken: it is not valid UTF-8/)
    assert.match(r.text, /ident--abc\.md is not taken: it has an identify list/)
  })

  test('at most 32 proposals in name order, then "and N more"', async () => {
    const home = newHome()
    for (let i = 0; i < 35; i++) putPending(home, f({ text: `fact ${i}` }), `id${String(i).padStart(4, '0')}`)
    const r = await cli(home, 'list')
    assert.match(r.text, /^35 proposals wait\./)
    assert.equal(r.text.split('\n').filter(l => l.startsWith('notes--')).length, 32)
    assert.match(r.text, /and 3 more/)
    const shown = r.text.split('\n').filter(l => l.startsWith('notes--'))
    assert.deepEqual(shown, [...shown].sort())
  })

  test('a link in pending/ is not read', async t => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    const outside = path.join(ROOT, `o${n++}.md`)
    fs.writeFileSync(outside, pendingText(f(), []))
    try {
      fs.symlinkSync(outside, path.join(dir, nameOf(f(), 'abc')), 'file')
    } catch {
      t.skip('no link here')
      return
    }
    const r = await cli(home, 'list')
    assert.match(r.text, /is not taken: it is not a regular file/)
    assert.ok(!r.text.includes('Use cloudId'))
  })
})

describe('approve and discard without --apply (item 13)', () => {
  test('a dry run changes no byte under HOME and prints the --apply command', async () => {
    const home = newHome()
    const name = putPending(home)
    putHint(home, 'other.md', 'x')
    const before = snapshot(home)
    for (const sub of ['approve', 'discard']) {
      const r = await cli(home, sub, name)
      assert.equal(r.code, 0, r.text)
      assert.ok(r.text.includes(`    node "/x/main.js" hints ${sub} "${name}" --apply`), r.text)
      assert.deepEqual(snapshot(home), before)
    }
    const dry = await cli(home, 'approve', name)
    assert.match(dry.text, /goes to notes\.md \(skill notes-hints, new file\)/)
    assert.match(dry.text, /use --as <name> for another file/)
  })

  test('a file argument with a separator, "..", a drive or an absolute path is exit 2', async () => {
    const home = newHome()
    const name = putPending(home)
    for (const bad of [
      `../${name}`,
      `sub/${name}`,
      `sub\\${name}`,
      `C:${name}`,
      path.join(pendingHintsFolder(home), name),
      '..',
      name.toUpperCase(),
      'x.md',
    ]) {
      for (const sub of ['approve', 'discard']) {
        const r = await cli(home, sub, bad, '--apply')
        assert.equal(r.code, 2, `${sub} ${bad}`)
      }
    }
    assert.ok(fs.existsSync(path.join(pendingHintsFolder(home), name)))
    assert.equal((await cli(home, 'approve')).code, 2)
    assert.equal((await cli(home, 'list', name)).code, 2)
    assert.equal((await cli(home, 'frob')).code, 2)
    assert.equal((await cli(home, '--help')).code, 0)
  })

  test('approve of a proposal that is not taken is a refusal, exit 2, with no text of the file', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'x--abc.md'), 'SECRET-TEXT')
    for (const apply of [[], ['--apply']]) {
      const r = await cli(home, 'approve', 'x--abc.md', ...apply)
      assert.equal(r.code, 2)
      assert.ok(!r.text.includes('SECRET-TEXT'))
    }
    assert.equal((await cli(home, 'approve', 'gone--abc.md')).code, 2)
  })
})

describe('approve --apply (items 14 to 16)', () => {
  test('a new file: the frontmatter and one bullet, no why or flags, a 0600 file, the proposal gone', async () => {
    const home = newHome()
    const name = putPending(home, f(), 'abc123def456', ['A flag.'])
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /approved: notes\.md: a new file/)
    assert.match(r.text, /skill: toolscript:notes-hints/)
    assert.match(r.text, /loads as a skill at the next start of toolscript-mcp/)
    const file = path.join(hintsFolder(home), 'notes.md')
    assert.equal(
      fs.readFileSync(file, 'utf8'),
      '---\nservers: ["notes"]\n---\n- Use cloudId from getAccessibleAtlassianResources.\n',
    )
    if (!WIN) assert.equal(mode(file), 0o600)
    assert.deepEqual(fs.readdirSync(hintsFolder(home)).sort(), ['notes.md', 'pending'])
    assert.deepEqual(fs.readdirSync(pendingHintsFolder(home)), [])
  })

  test('an existing file of the same reach gets one bullet and every other line stays', async () => {
    const home = newHome()
    const old = '---\nservers: ["notes"]\n---\n# heading\n- first\n  continued\n- second\n'
    putHint(home, 'notes.md', old)
    const name = putPending(home)
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /notes\.md: one more hint/)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'),
      `${old}- Use cloudId from getAccessibleAtlassianResources.\n`,
    )
    assert.equal(fs.existsSync(path.join(pendingHintsFolder(home), name)), false)
  })

  test('an existing file keeps its front matter, and the tools go into the bullet', async () => {
    const home = newHome()
    const head = '---\nservers: ["notes", "fake"]\n---\n- old\n'
    putHint(home, 'notes.md', head)
    const name = putPending(home, f({ tools: ['get_a', 'get_b'] }))
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'),
      `${head}- (get_a, get_b) Use cloudId from getAccessibleAtlassianResources.\n`,
    )
  })

  test('a target that is a folder or a link is refused', async t => {
    const home = newHome()
    fs.mkdirSync(path.join(hintsFolder(home), 'notes.md'), { recursive: true })
    const name = putPending(home)
    const folder = await cli(home, 'approve', name, '--apply')
    assert.equal(folder.code, 2)
    assert.match(folder.text, /notes\.md is a link or a folder/)
    fs.rmdirSync(path.join(hintsFolder(home), 'notes.md'))
    const outside = path.join(ROOT, `t${n++}.md`)
    fs.writeFileSync(outside, '---\nservers: ["notes"]\n---\n- old\n')
    try {
      fs.symlinkSync(outside, path.join(hintsFolder(home), 'notes.md'), 'file')
    } catch {
      t.skip('no link here')
      return
    }
    const link = await cli(home, 'approve', name, '--apply')
    assert.equal(link.code, 2)
    assert.equal(fs.readFileSync(outside, 'utf8'), '---\nservers: ["notes"]\n---\n- old\n')
  })

  test('a new file as the 65th *.md of hints/ is refused, and nothing changes', async () => {
    const home = newHome()
    for (let i = 0; i < 64; i++) putHint(home, `h${i}.md`, 'x')
    const name = putPending(home)
    const before = snapshot(home)
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 2)
    assert.match(r.text, /more than 64 files/)
    assert.deepEqual(snapshot(home), before)
  })

  test('a target over 65,536 bytes is refused', async () => {
    const home = newHome()
    putHint(home, 'notes.md', '---\nservers: ["notes"]\n---\n' + 'x'.repeat(65_536))
    const name = putPending(home)
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 2)
    assert.match(r.text, /is not taken: it is over 65536 bytes/)
  })

  test('a second approve of a file that is gone is exit 2 with one line', async () => {
    const home = newHome()
    const name = putPending(home)
    assert.equal((await cli(home, 'approve', name, '--apply')).code, 0)
    const again = await cli(home, 'approve', name, '--apply')
    assert.equal(again.code, 2)
    assert.equal(again.text.split('\n').length, 1)
    assert.equal(fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8').split('- Use cloudId').length, 2)
  })

  test('a crash after the write and before the remove: the next run adds no second bullet and removes the proposal', async () => {
    const home = newHome()
    const name = putPending(home)
    // The state after the write: the target holds the bullet, the proposal is still there.
    const written = '---\nservers: ["notes"]\n---\n- Use cloudId from getAccessibleAtlassianResources.\n'
    putHint(home, 'notes.md', written)
    const dry = await cli(home, 'approve', name)
    assert.match(dry.text, /it holds the hint already/)
    const r = await cli(home, 'approve', name, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.equal(fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'), written)
    assert.equal(fs.existsSync(path.join(pendingHintsFolder(home), name)), false)
  })

  test('a lock file that exists stops the command at once, with nothing changed', async () => {
    const home = newHome()
    const name = putPending(home)
    fs.mkdirSync(path.dirname(hintsLockFile(home)), { recursive: true })
    fs.writeFileSync(hintsLockFile(home), '')
    const before = snapshot(home)
    for (const sub of ['approve', 'discard']) {
      const r = await cli(home, sub, name, '--apply')
      assert.equal(r.code, 1)
      assert.match(r.text, /another hints command is running/)
    }
    assert.deepEqual(snapshot(home), before)
  })

  test('the lock file is removed when the command ends', async () => {
    const home = newHome()
    const name = putPending(home)
    await cli(home, 'approve', name, '--apply')
    assert.equal(fs.existsSync(hintsLockFile(home)), false)
  })
})

const child = (home: string, ...args: string[]): Promise<{ code: number; text: string }> =>
  new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', path.join(import.meta.dirname, 'hints-child.ts'), home, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let out = ''
    let err = ''
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', reject)
    p.on('close', () => {
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1)!))
      } catch {
        reject(new Error(`no result: ${out} ${err}`.slice(0, 500)))
      }
    })
  })

describe('two approve processes at once (item 16)', () => {
  test('the same file: one bullet, and the other ends with the lock text (1) or with a gone file (2)', async () => {
    const home = newHome()
    const name = putPending(home)
    const results = await Promise.all([
      child(home, 'approve', name, '--apply'),
      child(home, 'approve', name, '--apply'),
    ])
    const codes = results.map(r => r.code).sort()
    assert.equal(codes.filter(c => c === 0).length, 1, JSON.stringify(results))
    for (const r of results) assert.ok([0, 1, 2].includes(r.code))
    const text = fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8')
    assert.equal(text.split('- Use cloudId').length, 2, 'one bullet')
    assert.equal(fs.existsSync(path.join(pendingHintsFolder(home), name)), false)
  })

  test('two files of one target: no bullet is lost or doubled', async () => {
    const home = newHome()
    const a = putPending(home, f({ text: 'fact one' }), 'aaaaaaaaaaaa')
    const b = putPending(home, f({ text: 'fact two' }), 'bbbbbbbbbbbb')
    const results = await Promise.all([child(home, 'approve', a, '--apply'), child(home, 'approve', b, '--apply')])
    const done = results.filter(r => r.code === 0).length
    assert.ok(done >= 1, JSON.stringify(results))
    for (const r of results.filter(r => r.code !== 0)) assert.match(r.text, /another hints command is running/)
    const text = fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8')
    assert.equal(text.split('- fact ').length - 1, done, text)
    assert.equal(text.split('- fact one').length - 1 <= 1 && text.split('- fact two').length - 1 <= 1, true)
    assert.equal(fs.readdirSync(pendingHintsFolder(home)).length, 2 - done)
    assert.equal(fs.existsSync(hintsLockFile(home)), false)
  })
})

describe('discard (item 17)', () => {
  test('--apply removes that one file and nothing else', async () => {
    const home = newHome()
    const a = putPending(home, f({ text: 'one' }), 'aaaaaaaaaaaa')
    const b = putPending(home, f({ text: 'two' }), 'bbbbbbbbbbbb')
    putHint(home, 'keep.md', 'keep')
    const r = await cli(home, 'discard', a, '--apply')
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(fs.readdirSync(pendingHintsFolder(home)), [b])
    assert.equal(fs.readFileSync(path.join(hintsFolder(home), 'keep.md'), 'utf8'), 'keep')
    assert.equal(fs.existsSync(hintsLockFile(home)), false)
  })

  test('it works on a regular file with a matching name that approve does not take', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'x--abc.md'), 'junk')
    assert.equal((await cli(home, 'discard', 'x--abc.md', '--apply')).code, 0)
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  test('a folder with a matching name, and a missing file, are exit 2', async () => {
    const home = newHome()
    const dir = pendingHintsFolder(home)
    fs.mkdirSync(path.join(dir, 'x--abc.md'), { recursive: true })
    assert.equal((await cli(home, 'discard', 'x--abc.md', '--apply')).code, 2)
    assert.ok(fs.existsSync(path.join(dir, 'x--abc.md')))
    assert.equal((await cli(home, 'discard', 'y--abc.md', '--apply')).code, 2)
  })
})

describe('hints approve --replace (issue #350)', () => {
  const OLD =
    '---\nservers: ["notes"]\n---\n- transitionJiraIssue takes `transitionId`, not `transition`.\n- other fact.\n'
  const fix = f({ text: 'transitionJiraIssue takes `transition: {id}`.', tools: ['transitionJiraIssue'] })

  test('the dry run lists the same-tool bullet as may conflict and writes nothing; --apply --replace 1 leaves only the new bullet', async () => {
    const home = newHome()
    putHint(home, 'notes.md', OLD)
    const file = putPending(home, fix)
    const before = snapshot(home)
    const dry = await cli(home, 'approve', file)
    assert.equal(dry.code, 0)
    assert.match(dry.text, /1\. may conflict: transitionJiraIssue takes/)
    assert.doesNotMatch(dry.text, /2\. may conflict/)
    assert.deepEqual(snapshot(home), before)
    const given = /--replace (1:[0-9a-f]{8})\)/.exec(dry.text)?.[1]
    assert.ok(given)
    const dryReplace = await cli(home, 'approve', file, '--replace', given)
    assert.match(dryReplace.text, /replaces hint 1: transitionJiraIssue takes/)
    assert.ok(dryReplace.text.includes(`--replace ${given} --apply`))
    assert.deepEqual(snapshot(home), before)
    const done = await cli(home, 'approve', file, '--replace', given, '--apply')
    assert.equal(done.code, 0, done.text)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'),
      '---\nservers: ["notes"]\n---\n- (transitionJiraIssue) transitionJiraIssue takes `transition: {id}`.\n- other fact.\n',
    )
    assert.deepEqual(fs.readdirSync(pendingHintsFolder(home)), [])
  })

  test('a bad number changes nothing and keeps the proposal: out of range, text, zero, or without approve', async () => {
    const home = newHome()
    putHint(home, 'notes.md', OLD)
    const file = putPending(home, fix)
    const before = snapshot(home)
    for (const n of ['9', '0', 'x', '-1', '1.5', '1', '1:', '1:abc', '9:00000000', '1:00000000']) {
      const r = await cli(home, 'approve', file, '--replace', n, '--apply')
      assert.equal(r.code, 2, n)
    }
    assert.equal((await cli(home, 'discard', file, '--replace', '1')).code, 2)
    assert.deepEqual(snapshot(home), before)
  })
})

describe('hints approve --replace: the file changed, a second run, other sections (issue #350)', () => {
  const OLD = '---\nservers: ["notes"]\n---\n# Jira\n\n- (transitionJiraIssue) old\n\n- (getJiraIssue) keep\n'
  const fix = f({ text: 'new', tools: ['transitionJiraIssue'] })
  const hashOf = async (home: string, file: string): Promise<string> => {
    const dry = await cli(home, 'approve', file)
    const given = /--replace (\d+:[0-9a-f]{8})\)/.exec(dry.text)?.[1]
    assert.ok(given, dry.text)
    return given
  }

  test('a file that changed since the dry run is exit 2 with nothing written, also when only a line above moved the number', async () => {
    const home = newHome()
    putHint(home, 'notes.md', OLD)
    const file = putPending(home, fix)
    const given = await hashOf(home, file)
    const changed = OLD.replace('# Jira\n', '# Jira\n- added by hand\n')
    putHint(home, 'notes.md', changed)
    const before = snapshot(home)
    const r = await cli(home, 'approve', file, '--replace', given, '--apply')
    assert.equal(r.code, 2)
    assert.match(r.text, /changed since the dry run/)
    assert.deepEqual(snapshot(home), before)
  })

  test('every other line stays byte for byte: headings, blank lines and CRLF', async () => {
    const home = newHome()
    const crlf = OLD.replace(/\n/g, '\r\n')
    putHint(home, 'notes.md', crlf)
    const file = putPending(home, fix)
    const given = await hashOf(home, file)
    assert.equal((await cli(home, 'approve', file, '--replace', given, '--apply')).code, 0)
    assert.equal(
      fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'),
      crlf.replace('- (transitionJiraIssue) old', '- (transitionJiraIssue) new'),
    )
  })

  test('a starred bullet is replaced: the hash of the dry run is the one that --apply checks', async () => {
    const home = newHome()
    putHint(home, 'notes.md', '---\nservers: ["notes"]\n---\n- * (transitionJiraIssue) starred\n')
    const file = putPending(home, fix)
    const given = await hashOf(home, file)
    const done = await cli(home, 'approve', file, '--replace', given, '--apply')
    assert.equal(done.code, 0, done.text)
    assert.match(
      fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'),
      /\n- \(transitionJiraIssue\) new\n$/,
    )
  })

  test('a second run after the proposal stayed removes only the proposal and keeps the new hint', async () => {
    const home = newHome()
    putHint(home, 'notes.md', OLD)
    const file = putPending(home, fix)
    const given = await hashOf(home, file)
    const done = await cli(home, 'approve', file, '--replace', given, '--apply')
    assert.equal(done.code, 0)
    const after = fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8')
    putPending(home, fix)
    const dryAgain = await cli(home, 'approve', file, '--replace', given)
    assert.match(dryAgain.text, /it holds the hint already/)
    assert.doesNotMatch(dryAgain.text, /replaces hint/)
    const again = await cli(home, 'approve', file, '--replace', given, '--apply')
    assert.equal(again.code, 0, again.text)
    assert.match(again.text, /it holds the hint already, so only the proposal goes/)
    assert.doesNotMatch(again.text, /replaced/)
    assert.equal(fs.readFileSync(path.join(hintsFolder(home), 'notes.md'), 'utf8'), after)
    assert.deepEqual(fs.readdirSync(pendingHintsFolder(home)), [])
  })
})

describe('readRegular', () => {
  test('reads a file at the cap, and refuses one byte over, a folder and bad UTF-8, with fixed reasons', () => {
    const home = newHome()
    const file = path.join(home, 'a.md')
    fs.writeFileSync(file, 'x'.repeat(100))
    assert.deepEqual(readRegular(file, 100), { ok: true, text: 'x'.repeat(100) })
    assert.deepEqual(readRegular(file, 99), { ok: false, reason: 'it is over 99 bytes' })
    assert.deepEqual(readRegular(home, 100), { ok: false, reason: 'it is not a regular file' })
    fs.writeFileSync(file, Buffer.from([0xc3, 0x28]))
    assert.deepEqual(readRegular(file, 100), { ok: false, reason: 'it is not valid UTF-8' })
  })
})
