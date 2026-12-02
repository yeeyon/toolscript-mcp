// The pure parts of `skills export` and `skills remove`: the set of skills, the manifest read as untrusted, the plan of a run as a table
// and the drift that doctor names. No file is read.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { formatFunction } from '../src/core/functions.ts'
import {
  EXPORT_PREFIX,
  FOLDER,
  MANIFEST_MAX_BYTES,
  actionLines,
  changes,
  driftOf,
  driftText,
  exportSet,
  manifestText,
  parseManifest,
  planExport,
  planRemove,
  type Disk,
  type ExportSkill,
  type ManifestEntry,
} from '../src/core/skillsexport.ts'
import { SKILL_BODY_CHARS } from '../src/core/skills.ts'
import { ASIDE, asideLines, checkManifest } from '../src/core/skillsexport.ts'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const file = (name: string, description: string, code = 'async ({ id }) => id') => ({
  file: `${name}.md`,
  text: formatFunction({ name, description, code }),
})
const DESCRIPTION = (n: string) => `Does the ${n} job of the release cut, with the fact that makes it hard.`

describe('the skills that functions give', () => {
  test('a function with skill: off gets no folder and is named as not exported, and it takes no skill name', () => {
    const off = {
      file: 'releaseTriage.md',
      text: formatFunction({
        name: 'releaseTriage',
        description: DESCRIPTION('x'),
        code: 'async () => 1',
        skill: 'off',
      }),
    }
    const { skills, notExported, functions } = exportSet(
      [off, file('release_triage', DESCRIPTION('y')), file('other', DESCRIPTION('z'))],
      sha,
    )
    assert.deepEqual(
      skills.map(s => s.folder),
      ['toolscript-other', 'toolscript-release-triage'],
    )
    assert.deepEqual(notExported, [{ name: 'releaseTriage', reason: 'skill off' }])
    assert.deepEqual([...functions].sort(), ['other', 'releaseTriage', 'release_triage'])
    assert.ok(skills.every(s => !s.text.includes('lib.releaseTriage')))
  })

  test('the four jobs of a playbook each get a folder, a pointer with the call block and no code', () => {
    const jobs = ['releaseTriage', 'slackDigest', 'deployAudit', 'logSummary'].map(n => file(n, DESCRIPTION(n)))
    const { skills, notExported } = exportSet(jobs, sha)
    assert.deepEqual(
      skills.map(s => s.folder),
      ['toolscript-deploy-audit', 'toolscript-log-summary', 'toolscript-release-triage', 'toolscript-slack-digest'],
    )
    assert.deepEqual(notExported, [])
    const one = skills.find(s => s.name === 'releaseTriage')!
    assert.equal(
      one.text,
      [
        '---',
        'name: toolscript-release-triage',
        `description: ${JSON.stringify(DESCRIPTION('releaseTriage'))}`,
        '---',
        'The person approved this program. Run it with the call below and do not retype it. It never asks for other actions.',
        '',
        `Use it when: ${DESCRIPTION('releaseTriage')}`,
        '',
        '```js',
        'return await lib.releaseTriage({ id: … })',
        '```',
        '',
        'Run it with the `run_code` tool of toolscript-mcp. With no such tool in this session, tell the person that toolscript-mcp is not connected and do the job without this skill. Never rebuild the program from memory.',
        '',
      ].join('\n'),
    )
    for (const s of skills) {
      assert.ok(!s.text.includes('async'), 'no code in the file')
      assert.ok(!/mcp__|\\|\/|~/.test(s.text.replace('toolscript-mcp', '')), 'no server key and no path')
      assert.equal(s.skillSha, sha(s.text))
      assert.match(s.folder, FOLDER)
      assert.ok(s.folder.startsWith(EXPORT_PREFIX))
    }
  })

  test('the source hash is the hash of the function file, and changes with it', () => {
    const a = exportSet([file('one', DESCRIPTION('one'))], sha).skills[0]!
    const b = exportSet([file('one', DESCRIPTION('one'), 'async ({ id }) => id + 1')], sha).skills[0]!
    assert.equal(a.sourceSha, sha(file('one', DESCRIPTION('one')).text))
    assert.notEqual(a.sourceSha, b.sourceSha)
    assert.equal(a.skillSha, b.skillSha, 'the pointer holds no code, so the same text')
  })

  test('a function with no description of its own is named as not exported, with the reason', () => {
    const { skills, notExported } = exportSet(
      [
        file('good', DESCRIPTION('good')),
        file('shorty', 'Too short.'),
        file('linky', 'Opens https://example.com for the whole team.'),
      ],
      sha,
    )
    assert.deepEqual(
      skills.map(s => s.name),
      ['good'],
    )
    assert.deepEqual(notExported, [
      { name: 'linky', reason: 'its description has a tag, a backtick or a URL' },
      { name: 'shorty', reason: 'its description is shorter than 20 characters' },
    ])
  })

  test('at most 8 skills, taken in name order, and the rest is named', () => {
    const files = Array.from({ length: 10 }, (_, i) =>
      file(`job${String(i).padStart(2, '0')}`, 'Short and fine for the cap.'),
    )
    const { skills, notExported } = exportSet(files, sha)
    assert.equal(skills.length, 8)
    assert.deepEqual(
      notExported.map(n => [n.name, n.reason]),
      [
        ['job08', 'over the cap of 8 skills'],
        ['job09', 'over the cap of 8 skills'],
      ],
    )
  })

  test('at most 1,000 characters of names and descriptions', () => {
    const long = 'x'.repeat(159) + '.'
    const { skills, notExported, chars } = exportSet(
      Array.from({ length: 7 }, (_, i) => file(`job${i}`, long)),
      sha,
    )
    assert.ok(chars <= 1000, String(chars))
    assert.equal(skills.length, 5)
    assert.equal(notExported.length, 2)
    assert.ok(notExported.every(n => n.reason.includes('1,000 characters')))
  })

  test('a long camel case name stays a folder name of 64 characters at most, and a repeat gets -2', () => {
    const name = 'aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJkLmN'
    assert.equal(name.length, 40)
    const { skills } = exportSet([file(name, DESCRIPTION('x')), file(`${name.slice(0, -1)}_`, DESCRIPTION('y'))], sha)
    for (const s of skills) {
      assert.ok(s.folder.length <= 64, s.folder)
      assert.match(s.folder, FOLDER)
    }
    assert.equal(new Set(skills.map(s => s.folder)).size, skills.length)
  })

  test('the exported text names parameters only: a default, a path or a server key of the code never goes in', () => {
    const code =
      'async ({ release, server = "mcp__atlassian__searchJiraIssuesUsingJql", out = "C:/Users/someone/secret/notes.txt", token = "abc123" }) => release'
    const [s] = exportSet([file('triage', DESCRIPTION('triage'), code)], sha).skills
    assert.equal(
      s!.text.includes('return await lib.triage({ release: …, server: …, out: …, token: … })'),
      true,
      s!.text,
    )
    for (const literal of [
      'mcp__',
      'atlassian',
      'C:/',
      'someone',
      'secret',
      'notes.txt',
      'abc123',
      '=',
      'async',
      'Signature',
    ])
      assert.equal(s!.text.includes(literal), false, literal)
  })

  test('for every shape of parameter list the exported text holds no default and no code', () => {
    const lists = [
      'async ({ a = "SECRET1", b = f(1, 2) }) => 1',
      'async (a = "SECRET2", { b } = { b: "SECRET3" }) => 1',
      'async ({ a, ...rest } = { a: "SECRET4" }) => 1',
      "async ({ a = '),SECRET5', b = `}SECRET6` }) => 1",
      'async ([x = "SECRET7"], y = (3, 4)) => 1',
      'async ({ [k]: v = "SECRET8" }) => 1',
      'async (/* SECRET9 */ a, // SECRET10\n b) => 1',
      'async function named(a = "SECRET11") { return 1 }',
      'async a => a',
      'async () => "SECRET12"',
      'async ({ a = /SECRET13,/ }) => 1',
      'async ({ a = `${x}SECRET14` }) => 1',
      'async ({ a, , b = "SECRET15" }) => 1',
    ]
    for (const code of lists) {
      const [s] = exportSet([file('f', DESCRIPTION('f'), code)], sha).skills
      assert.ok(s !== undefined, code)
      assert.equal(
        /SECRET|=|\/\*|\/\/|async|function|=>/.test(s.text.replace('toolscript-mcp', '')),
        false,
        `${code}: ${s.text}`,
      )
      assert.match(s.text, /```js\nreturn await lib\.f\([^\n]*\)\n```/)
    }
  })

  test('a description that names a server tool is not exported, with the reason', () => {
    const { skills, notExported } = exportSet(
      [
        file('good', DESCRIPTION('good')),
        file('naming', 'Calls mcp__atlassian__search for the release cut of the team.'),
      ],
      sha,
    )
    assert.deepEqual(
      skills.map(s => s.name),
      ['good'],
    )
    assert.deepEqual(notExported, [
      { name: 'naming', reason: 'its description names a server tool, and a shared folder must not' },
    ])
  })

  test('a hint file is never part of it: only function files go in', () => {
    const { skills } = exportSet([{ file: 'jira.md', text: '---\nservers: [atlassian]\n---\n- a hint\n' }], sha)
    assert.deepEqual(skills, [])
  })

  test('the body is under the cap of a skill', () => {
    const [s] = exportSet([file('big', DESCRIPTION('big'), `async () => '${'x'.repeat(7000)}'`)], sha).skills
    assert.ok(s!.text.length < SKILL_BODY_CHARS)
  })
})

const entry = (name: string, text: string, source = 'a'.repeat(64)): ManifestEntry => ({
  function: name,
  skill: sha(text),
  source,
})
const good = {
  version: 1,
  targets: { '/t': { 'toolscript-a': { function: 'a', skill: 'a'.repeat(64), source: 'b'.repeat(64) } } },
}

describe('the manifest is read as untrusted', () => {
  test('a manifest in the form of ours reads, and writes the same bytes again', () => {
    const read = parseManifest(JSON.stringify(good))
    assert.ok(read.ok)
    assert.equal(parseManifest(manifestText(read.manifest)).ok, true)
    assert.equal(
      manifestText(read.manifest),
      manifestText((parseManifest(manifestText(read.manifest)) as { manifest: never }).manifest),
    )
    assert.equal(read.manifest.get('/t')!.get('toolscript-a')!.function, 'a')
  })

  const hostile: [string, string][] = [
    ['cut', JSON.stringify(good).slice(0, 40)],
    ['too long', JSON.stringify({ ...good, pad: 'x'.repeat(MANIFEST_MAX_BYTES) })],
    ['not an object', '[]'],
    ['version 2', JSON.stringify({ ...good, version: 2 })],
    ['no targets', JSON.stringify({ version: 1 })],
    ['targets is a list', JSON.stringify({ version: 1, targets: [] })],
    ['a target that is a list', JSON.stringify({ version: 1, targets: { '/t': [] } })],
    ['an empty target', JSON.stringify({ version: 1, targets: { '': {} } })],
    ['a NUL in a target', JSON.stringify({ version: 1, targets: { '/t\u0000x': {} } })],
    [
      'a folder with ..',
      JSON.stringify({ version: 1, targets: { '/t': { '..': good.targets['/t']['toolscript-a'] } } }),
    ],
    [
      'a folder with a slash',
      JSON.stringify({ version: 1, targets: { '/t': { 'toolscript-a/../../x': good.targets['/t']['toolscript-a'] } } }),
    ],
    [
      'a folder with a backslash',
      JSON.stringify({ version: 1, targets: { '/t': { 'toolscript-a\\x': good.targets['/t']['toolscript-a'] } } }),
    ],
    [
      'another prefix',
      JSON.stringify({ version: 1, targets: { '/t': { 'mine-a': good.targets['/t']['toolscript-a'] } } }),
    ],
    [
      'an upper case folder',
      JSON.stringify({ version: 1, targets: { '/t': { 'toolscript-A': good.targets['/t']['toolscript-a'] } } }),
    ],
    [
      'a folder of 65 characters',
      JSON.stringify({
        version: 1,
        targets: { '/t': { [`toolscript-${'a'.repeat(54)}`]: good.targets['/t']['toolscript-a'] } },
      }),
    ],
    [
      'a short hash',
      JSON.stringify({
        version: 1,
        targets: { '/t': { 'toolscript-a': { function: 'a', skill: 'a'.repeat(63), source: 'b'.repeat(64) } } },
      }),
    ],
    [
      'an upper case hash',
      JSON.stringify({
        version: 1,
        targets: { '/t': { 'toolscript-a': { function: 'a', skill: 'A'.repeat(64), source: 'b'.repeat(64) } } },
      }),
    ],
    [
      'a function name that is not a name',
      JSON.stringify({
        version: 1,
        targets: { '/t': { 'toolscript-a': { function: '../x', skill: 'a'.repeat(64), source: 'b'.repeat(64) } } },
      }),
    ],
    [
      'a missing source',
      JSON.stringify({ version: 1, targets: { '/t': { 'toolscript-a': { function: 'a', skill: 'a'.repeat(64) } } } }),
    ],
    [
      'more than 64 skills',
      JSON.stringify({
        version: 1,
        targets: {
          '/t': Object.fromEntries(
            Array.from({ length: 65 }, (_, i) => [`toolscript-a${i}`, good.targets['/t']['toolscript-a']]),
          ),
        },
      }),
    ],
  ]
  for (const [label, text] of hostile)
    test(label, () => {
      assert.equal(parseManifest(text).ok, false)
    })

  const madeText = (made: unknown) => JSON.stringify({ version: 1, targets: {}, made })
  for (const [label, made] of [
    ['made that is a list', []],
    ['made with a target that is a string', { '/t': '/t/x' }],
    ['a made folder that is relative', { '/t': ['../x'] }],
    ['a made folder with a NUL', { '/t': ['/t\u0000x'] }],
    ['a made folder that is not a string', { '/t': [1] }],
    ['more than 16 made folders', { '/t': Array.from({ length: 17 }, (_, i) => `/t${i}`) }],
  ] as [string, unknown][])
    test(label, () => {
      assert.equal(parseManifest(madeText(made)).ok, false)
    })

  test('made folders read and write back', () => {
    const read = parseManifest(madeText({ '/t': ['/a', '/a/b'] }))
    assert.ok(read.ok)
    assert.deepEqual(read.made.get('/t'), ['/a', '/a/b'])
    assert.equal(parseManifest(manifestText(read.manifest, read.made)).ok, true)
    assert.ok(manifestText(read.manifest, read.made).includes('"/a/b"'))
    assert.equal(manifestText(new Map(), new Map()).includes('made'), false)
  })

  test('a key that looks like a prototype is a plain key', () => {
    const read = parseManifest('{"version":1,"targets":{"__proto__":{}}}')
    assert.ok(read.ok)
    assert.equal(({} as { polluted?: unknown }).polluted, undefined)
  })
})

const skill = (folder: string, name: string, text: string): ExportSkill => ({
  folder,
  name,
  description: `Description of ${name} here.`,
  text,
  skillSha: sha(text),
  sourceSha: 'c'.repeat(64),
})
const OLD = 'old text'
const NEW = 'new text'
const dirOnly: Disk = { dir: 'dir', file: 'missing' }
const withFile = (text: string): Disk => ({ dir: 'dir', file: 'file', sha: sha(text) })
const entries = (...list: [string, ManifestEntry][]) => new Map(list)

describe('the plan of an export, one row for each action', () => {
  const a = skill('toolscript-a', 'a', NEW)
  const rows: [string, Disk, ManifestEntry | undefined, string, string?][] = [
    ['no folder: create', { dir: 'missing', file: 'missing' }, undefined, 'create'],
    ['no folder, an entry of ours: create', { dir: 'missing', file: 'missing' }, entry('a', OLD), 'create'],
    ['our folder, the file is gone: create', dirOnly, entry('a', OLD), 'create'],
    ['our file with the old text: update', withFile(OLD), entry('a', OLD), 'update'],
    ['our file with the same text: unchanged', withFile(NEW), entry('a', NEW), 'unchanged'],
    ['a folder of the person: skip', withFile(OLD), undefined, 'skip', 'the folder exists and is not ours'],
    ['an empty folder of the person: skip', dirOnly, undefined, 'skip', 'the folder exists and is not ours'],
    ['a file changed by hand: skip', withFile('by hand'), entry('a', OLD), 'skip', 'was changed by hand'],
    ['a file too large to hash: skip', { dir: 'dir', file: 'file' }, entry('a', OLD), 'skip', 'was changed by hand'],
    ['the folder is a link: skip', { dir: 'link', file: 'missing' }, entry('a', OLD), 'skip', 'a link'],
    ['the folder is a file: skip', { dir: 'other', file: 'missing' }, undefined, 'skip', 'a link or not a folder'],
    ['SKILL.md is a link: skip', { dir: 'dir', file: 'link' }, entry('a', OLD), 'skip', 'SKILL.md is a link'],
    ['SKILL.md is a folder: skip', { dir: 'dir', file: 'other' }, entry('a', OLD), 'skip', 'not a file'],
  ]
  for (const [label, disk, e, kind, why] of rows)
    test(label, () => {
      const [action] = planExport([a], e === undefined ? entries() : entries(['toolscript-a', e]), () => disk)
      assert.equal(action!.kind, kind)
      if (why !== undefined) assert.ok(action!.kind === 'skip' && action.reason.includes(why), JSON.stringify(action))
    })

  test('a skill of ours that no function gives any more is removed, when its file is ours', () => {
    const actions = planExport([], entries(['toolscript-gone', entry('gone', OLD)]), () => withFile(OLD))
    assert.deepEqual(
      actions.map(x => x.kind),
      ['remove'],
    )
    assert.equal(actions[0]!.kind === 'remove' && actions[0]!.fileGone, false)
  })

  test('removal rows: the file is gone, the folder is gone, changed by hand, a link', () => {
    const e = entries(['toolscript-gone', entry('gone', OLD)])
    const kinds = (d: Disk) =>
      planRemove(e, () => d).map(x =>
        x.kind === 'remove' ? `remove${x.fileGone ? ' (entry only)' : ''}` : `skip: ${x.reason}`,
      )
    assert.deepEqual(kinds(dirOnly), ['remove (entry only)'])
    assert.deepEqual(kinds({ dir: 'missing', file: 'missing' }), ['remove (entry only)'])
    assert.deepEqual(kinds(withFile('by hand')), ['skip: its SKILL.md was changed by hand, so it is kept'])
    assert.deepEqual(kinds({ dir: 'link', file: 'missing' }), ['skip: it is a link or not a folder'])
    assert.deepEqual(kinds({ dir: 'dir', file: 'link' }), ['skip: its SKILL.md is a link or not a file'])
    assert.deepEqual(kinds(withFile(OLD)), ['remove'])
  })

  test('a plan is in name order: wanted skills, then the removals', () => {
    const b = skill('toolscript-b', 'b', NEW)
    const actions = planExport([a, b], entries(['toolscript-z', entry('z', OLD)]), f =>
      f === 'toolscript-z' ? withFile(OLD) : { dir: 'missing', file: 'missing' },
    )
    assert.deepEqual(
      actions.map(x => `${x.kind} ${x.folder}`),
      ['create toolscript-a', 'create toolscript-b', 'remove toolscript-z'],
    )
    assert.equal(changes(actions), true)
    assert.equal(changes(planExport([a], entries(['toolscript-a', entry('a', NEW)]), () => withFile(NEW))), false)
  })

  test('the lines show the whole description of each skill', () => {
    const lines = actionLines(planExport([a], entries(), () => ({ dir: 'missing', file: 'missing' })))
    assert.deepEqual(lines, ['  create    toolscript-a', '            description: Description of a here.'])
  })
})

describe('a manifest that a later command would refuse is not written', () => {
  const e = (n: string): ManifestEntry => ({ function: n, skill: 'a'.repeat(64), source: 'b'.repeat(64) })
  const targets = (n: number, perTarget = 1, base = '/t') =>
    new Map(
      Array.from({ length: n }, (_, i) => [
        `${base}${i}`,
        new Map(Array.from({ length: perTarget }, (_, k) => [`toolscript-a${k}`, e('a')] as const)),
      ]),
    )

  test('the limits of the reader are the limits of the writer', () => {
    assert.equal(checkManifest(targets(64), new Map()), undefined)
    assert.match(checkManifest(targets(65), new Map()) ?? '', /65 targets, more than the 64/)
    assert.match(checkManifest(targets(1, 65), new Map()) ?? '', /65 skills for one target, more than the 64/)
    assert.match(checkManifest(targets(40, 1, `/${'x'.repeat(3000)}`), new Map()) ?? '', /bytes, more than the 65536/)
    const made = new Map([['/t', Array.from({ length: 17 }, (_, i) => `/t${i}`)]])
    assert.match(checkManifest(targets(1), made) ?? '', /17 made folders for one target, more than the 16/)
    assert.match(
      checkManifest(targets(1), new Map(Array.from({ length: 65 }, (_, i) => [`/m${i}`, ['/x']]))) ?? '',
      /65 targets with made folders/,
    )
  })

  test('what it accepts, the reader accepts', () => {
    const manifest = targets(64)
    const text = manifestText(manifest)
    assert.equal(parseManifest(text).ok, true)
  })
})

describe('the file that a stopped command leaves', () => {
  test('the name form, and one line that names the files and says they are not deleted', () => {
    assert.match('SKILL.md.4242.3f2504e0-4f89-41d3-9a0c-0305e82c3301.aside', ASIDE)
    for (const name of [
      'SKILL.md',
      'SKILL.md.aside',
      'SKILL.md.x.y.aside',
      'notes.aside',
      '../SKILL.md.1.3f2504e0-4f89-41d3-9a0c-0305e82c3301.aside',
    ])
      assert.doesNotMatch(name, ASIDE)
    assert.deepEqual(asideLines([]), [])
    const [line] = asideLines([
      { folder: 'toolscript-a', name: 'SKILL.md.1.3f2504e0-4f89-41d3-9a0c-0305e82c3301.aside' },
    ])
    assert.ok(line!.includes('toolscript-a/SKILL.md.1.3f2504e0') && line!.includes('not deleted here'))
  })
})

describe('the drift that doctor names', () => {
  const current = new Map([
    ['toolscript-a', skill('toolscript-a', 'a', NEW)],
    ['toolscript-b', skill('toolscript-b', 'b', NEW)],
    ['toolscript-c', skill('toolscript-c', 'c', NEW)],
    ['toolscript-d', skill('toolscript-d', 'd', NEW)],
    ['toolscript-e', skill('toolscript-e', 'e', NEW)],
  ])
  const all = entries(
    ['toolscript-a', entry('a', NEW)],
    ['toolscript-b', entry('b', OLD)],
    ['toolscript-c', entry('c', OLD)],
    ['toolscript-d', entry('d', OLD)],
    ['toolscript-gone', entry('gone', OLD)],
    ['toolscript-e', entry('e', NEW)],
  )
  const disk = (folder: string): Disk =>
    folder === 'toolscript-a' || folder === 'toolscript-e'
      ? withFile(NEW)
      : folder === 'toolscript-b'
        ? withFile(OLD)
        : folder === 'toolscript-c'
          ? withFile('by hand')
          : folder === 'toolscript-d'
            ? { dir: 'missing', file: 'missing' }
            : withFile(OLD)

  test('stale, changed by hand, missing and orphan, by name', () => {
    const drift = driftOf(all, current, disk)
    assert.deepEqual(drift, {
      stale: ['toolscript-b'],
      changedByHand: ['toolscript-c'],
      missing: ['toolscript-d'],
      orphan: ['toolscript-gone'],
      lost: [],
    })
    assert.equal(
      driftText(drift),
      'stale: toolscript-b; changed by hand: toolscript-c; missing: toolscript-d; orphan: toolscript-gone',
    )
  })

  test('a function that is still there but has no skill of its own is not an orphan', () => {
    const drift = driftOf(
      entries(['toolscript-gone', entry('gone', OLD)], ['toolscript-real', entry('real', OLD)]),
      new Map(),
      () => withFile(OLD),
      new Set(['gone']),
    )
    assert.deepEqual(drift.lost, ['toolscript-gone'])
    assert.deepEqual(drift.orphan, ['toolscript-real'])
    assert.equal(driftText(drift), 'orphan: toolscript-real; no longer its own skill: toolscript-gone')
  })

  test('a function that was exported and then got skill: off is planned for remove, and drifts as no longer its own skill', () => {
    const off = {
      file: 'gone.md',
      text: formatFunction({ name: 'gone', description: DESCRIPTION('gone'), code: 'async () => 1', skill: 'off' }),
    }
    const set = exportSet([off], sha)
    assert.deepEqual(set.skills, [])
    assert.deepEqual(set.notExported, [{ name: 'gone', reason: 'skill off' }])
    assert.deepEqual(set.functions, ['gone'])
    const actions = planExport(set.skills, entries(['toolscript-gone', entry('gone', OLD)]), () => withFile(OLD))
    assert.deepEqual(
      actions.map(a => a.kind),
      ['remove'],
    )
    const drift = driftOf(
      entries(['toolscript-gone', entry('gone', OLD)]),
      new Map(),
      () => withFile(OLD),
      new Set(set.functions),
    )
    assert.deepEqual(drift.lost, ['toolscript-gone'])
    assert.equal(driftText(drift), 'no longer its own skill: toolscript-gone')
  })

  test('no drift is no text', () => {
    assert.equal(
      driftText(driftOf(entries(['toolscript-a', entry('a', NEW)]), current, () => withFile(NEW))),
      undefined,
    )
  })
})
