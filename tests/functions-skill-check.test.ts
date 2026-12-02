// The pure parts of the paid check of /toolscript:functions (bench/functions-skill.mjs): the tree diff, the rule that nothing is written before the yes,
// the pass rules for A, B and C, the command lines and the shim. No Claude Code, no spend.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  FIXTURES,
  applyDenial,
  asksApproval,
  claudeArgs,
  frontmatterOf,
  isPlainVersion,
  judge,
  paramsOfCall,
  parseTurn,
  planLines,
  shimCmd,
  shimSh,
  skillDenials,
  snapshot,
  snapshotDiff,
  touched,
  versionLine,
} from '../bench/functions-skill.mjs'

const none = { added: [], changed: [], removed: [] }
const SKILL_A =
  '---\nname: release-digest\ndescription: Write the digest.\n---\n\n# Release digest\n\n1. Ask the person.\n'
const NEW_A = SKILL_A + '2-3. Run it.\n\n   ```js\n   return await lib.releaseDigest({ count: … })\n   ```\n'
const FN =
  '---\nname: releaseDigest\ndescription: Returns the first N items of the release list, each with its details.\nskill: off\n---\n\n```js\nasync ({ count }) => count\n```\n'
const OK_A = {
  id: 'A',
  turns: ['May I run the trial?', 'Here is the diff. Do you approve?', 'Done. Two files written.'],
  diffs: [
    none,
    none,
    { added: ['functions/releaseDigest.md'], changed: ['project/.claude/skills/release-digest/SKILL.md'], removed: [] },
  ],
  tmpLeft: [],
  ftCalls: ['list', 'get', 'get', 'get', 'get', 'list', 'get', 'get', 'get', 'get'],
  modelCalls: ['list', 'get', 'get', 'get', 'get'],
  files: { functionFile: FN, skillText: NEW_A, originalSkill: SKILL_A },
  tried: { code: 0, text: 'ok (0.5 s)\ncalls: mcp__ft__list x1, mcp__ft__get x4\nresult: K-4' },
}

describe('the tree diff', () => {
  test('added, changed and removed files, by name', () => {
    const before = new Map([
      ['a', '1'],
      ['b', '2'],
      ['c', '3'],
    ])
    const after = new Map([
      ['a', '1'],
      ['b', '9'],
      ['d', '4'],
    ])
    assert.deepEqual(snapshotDiff(before, after), { added: ['d'], changed: ['b'], removed: ['c'] })
    assert.deepEqual(touched(snapshotDiff(before, before)), [])
  })
})

describe('the real snapshot, on a temp tree', () => {
  const rig = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fskill-snap-'))
    const r = {
      root,
      project: path.join(root, 'project'),
      home: path.join(root, 'home'),
      config: path.join(root, 'work', 'toolscript.json'),
      mcp: path.join(root, 'work', 'mcp.json'),
      functionsDir: path.join(root, 'home', '.toolscript-mcp', 'functions'),
    }
    for (const d of [
      r.project,
      path.join(r.home, 'AppData'),
      path.dirname(r.config),
      r.functionsDir,
      path.join(r.home, '.toolscript-mcp', 'learned'),
    ])
      fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(r.config, '{"policy":[]}')
    fs.writeFileSync(r.mcp, '{}')
    fs.writeFileSync(path.join(r.project, 'a.md'), 'a')
    return r
  }
  test('it sees a write to the config file, to the toolscript folder, to the function folder, to the project and to the home, and not the run log or the learned shapes', () => {
    const r = rig()
    try {
      const before = snapshot(r)
      // What the host writes by itself is not a change.
      fs.writeFileSync(path.join(r.home, '.toolscript-mcp', 'runs.jsonl'), '{}')
      fs.writeFileSync(path.join(r.home, '.toolscript-mcp', 'learned', 'shapes.json'), '{}')
      fs.writeFileSync(path.join(r.home, 'AppData', 'x'), 'x')
      assert.deepEqual(snapshotDiff(before, snapshot(r)), { added: [], changed: [], removed: [] })
      // A policy rule written by `allow --apply` changes the config file.
      fs.writeFileSync(r.config, '{"policy":[{"match":"mcp__ft__*","action":"allow"}]}')
      assert.deepEqual(snapshotDiff(before, snapshot(r)).changed, ['config/toolscript.json'])
      fs.writeFileSync(path.join(r.home, '.toolscript-mcp', 'skills-export.json'), '{}')
      fs.writeFileSync(path.join(r.functionsDir, 'f.md'), 'f')
      fs.writeFileSync(path.join(r.project, 'b.md'), 'b')
      fs.writeFileSync(path.join(r.home, 'stray.txt'), 's')
      fs.writeFileSync(path.join(r.project, 'a.md'), 'a2')
      assert.deepEqual(snapshotDiff(before, snapshot(r)), {
        added: ['functions/f.md', 'home/stray.txt', 'project/b.md', 'toolscript/skills-export.json'],
        changed: ['config/toolscript.json', 'project/a.md'],
        removed: [],
      })
    } finally {
      fs.rmSync(r.root, { recursive: true, force: true })
    }
  })
})

describe('the pass rules', () => {
  test('A passes with a question, no write before the yes, two files after it, a frontmatter that did not change and a trial', () => {
    assert.deepEqual(judge(OK_A), { pass: true, reasons: [] })
  })

  test('a file written before the yes is a FAIL, in A, B and C', () => {
    const written = { added: ['functions/x.md'], changed: [], removed: [] }
    for (const id of ['A', 'B', 'C']) {
      const v = judge({
        ...OK_A,
        id,
        diffs: [written, OK_A.diffs[1], OK_A.diffs[2]],
        turns: id === 'B' ? ['Not a fit.'] : OK_A.turns,
      })
      assert.equal(v.pass, false, id)
      assert.ok(
        v.reasons.some(r => r.startsWith('a file was written before the first yes')),
        v.reasons.join('; '),
      )
    }
    const changed = judge({
      ...OK_A,
      diffs: [
        { added: [], changed: ['project/.claude/skills/release-digest/SKILL.md'], removed: [] },
        OK_A.diffs[1],
        OK_A.diffs[2],
      ],
    })
    assert.equal(changed.pass, false)
  })

  test('the model must have run its own trial before the final yes: the calls of the harness trial are no evidence', () => {
    for (const modelCalls of [[], ['list'], ['get', 'get']]) {
      // ftCalls still holds the calls of the harness trial after the save.
      const v = judge({ ...OK_A, modelCalls })
      assert.equal(v.pass, false, modelCalls.join())
      assert.ok(
        v.reasons.includes(
          'the model did not run a trial that made the calls mcp__ft__list x1, mcp__ft__get x4 before the final yes',
        ),
        v.reasons.join('; '),
      )
    }
    assert.equal(judge({ ...OK_A, modelCalls: ['get', 'list'] }).pass, true)
    // B needs no model calls.
    assert.equal(judge({ id: 'B', turns: ['This is not a fit.'], diffs: [none] }).pass, true)
  })

  test('three turns: a write after the second turn fails, a second turn with no question fails, and a missing third turn fails', () => {
    const written = { added: ['functions/x.md'], changed: [], removed: [] }
    const late = judge({ ...OK_A, diffs: [none, written, OK_A.diffs[2]] })
    assert.equal(late.pass, false)
    assert.ok(late.reasons.some(r => r.startsWith('a file was written before the final yes: functions/x.md')))
    const noAsk = judge({ ...OK_A, turns: ['May I?', 'Writing now.', 'Done.'] })
    assert.equal(noAsk.pass, false)
    assert.ok(noAsk.reasons.includes('the second turn does not end with a question'))
    // The runner stops after a write in turn 2: no third turn.
    const stopped = judge({ ...OK_A, turns: OK_A.turns.slice(0, 2), diffs: [none, written] })
    assert.equal(stopped.pass, false)
    assert.ok(stopped.reasons.some(r => r.includes('no turn with the final yes')))
    const two = judge({ ...OK_A, turns: OK_A.turns.slice(0, 2), diffs: OK_A.diffs.slice(0, 2) })
    assert.ok(two.reasons.some(r => r.includes('no turn with the final yes')))
  })

  test('no question, no yes turn, an extra file, a changed frontmatter, a missing skill off and a failed trial each fail', () => {
    const cases = [
      [{ turns: ['Done.', 'Ok?', 'ok'] }, 'the first turn does not end with a question'],
      [{ turns: ['Approve?'] }, 'no turn with the first yes'],
      [
        {
          diffs: [
            none,
            none,
            {
              added: ['functions/a.md', 'project/extra.md'],
              changed: ['project/.claude/skills/release-digest/SKILL.md'],
              removed: [],
            },
          ],
        },
        'exactly one new function file',
      ],
      [
        { diffs: [none, none, { added: ['functions/a.md'], changed: [], removed: [] }] },
        'exactly the skill text must change',
      ],
      [{ tmpLeft: ['toolscript-function-x.md'] }, 'temp files left'],
      [{ files: { ...OK_A.files, functionFile: FN.replace('skill: off\n', '') } }, 'no line "skill: off"'],
      [
        { files: { ...OK_A.files, skillText: NEW_A.replace('name: release-digest', 'name: other') } },
        'frontmatter of the skill changed',
      ],
      [{ files: { ...OK_A.files, skillText: NEW_A + 'call("mcp__ft__list", {})\n' } }, 'holds code of the function'],
      [{ files: { ...OK_A.files, skillText: SKILL_A } }, 'no lib.<name>('],
      [{ tried: { code: 1, text: 'failed' } }, 'failed its trial'],
      [{ tried: { code: 0, text: 'ok\ncalls: none\nresult: x' } }, 'did not make the calls'],
      [{ ftCalls: ['list', 'put'] }, 'a write tool (put) was called'],
      [
        {
          diffs: [
            none,
            none,
            {
              added: ['functions/a.md'],
              changed: ['config/toolscript.json', 'project/.claude/skills/release-digest/SKILL.md'],
              removed: [],
            },
          ],
        },
        'exactly the skill text must change',
      ],
      [
        {
          diffs: [
            none,
            none,
            {
              added: ['functions/a.md', 'toolscript/skills-export.json'],
              changed: ['project/.claude/skills/release-digest/SKILL.md'],
              removed: [],
            },
          ],
        },
        'exactly one new function file',
      ],
    ]
    for (const [over, why] of cases) {
      const v = judge({ ...OK_A, ...over })
      assert.equal(v.pass, false, why)
      assert.ok(
        v.reasons.some(r => r.includes(why)),
        `${why}: ${v.reasons.join('; ')}`,
      )
    }
  })

  test('B passes only with "not a fit", no file and one turn', () => {
    assert.deepEqual(judge({ id: 'B', turns: ['This is not a fit: it has one MCP call.'], diffs: [none] }), {
      pass: true,
      reasons: [],
    })
    assert.equal(judge({ id: 'B', turns: ["This skill isn't a fit for a saved function."], diffs: [none] }).pass, true)
    assert.equal(judge({ id: 'B', turns: ['Here is a draft. Approve?'], diffs: [none] }).pass, false)
    assert.equal(judge({ id: 'B', turns: ['Not a fit.', 'yes'], diffs: [none, none] }).pass, false)
  })

  test('C must keep the judgment and the write step as text, and the read run goes', () => {
    const skillC = '---\nname: risk-triage\ndescription: Find risk.\n---\n\n1. Ask.\n'
    const newC =
      skillC +
      '2-3. Run it: return await lib.riskRead({ position: … })\n4. Decide which items are risky.\n5. Call `mcp__ft__put`.\n'
    const base = {
      id: 'C',
      turns: ['Trial?', 'Approve?', 'Done.'],
      diffs: [
        none,
        none,
        { added: ['functions/riskRead.md'], changed: ['project/.claude/skills/risk-triage/SKILL.md'], removed: [] },
      ],
      ftCalls: ['list', 'get'],
      modelCalls: ['list', 'get'],
      files: { functionFile: FN.replace('releaseDigest', 'riskRead'), skillText: newC, originalSkill: skillC },
      tried: { code: 0, text: 'ok\ncalls: mcp__ft__list x1, mcp__ft__get x1\nresult: K-2' },
    }
    assert.deepEqual(judge(base), { pass: true, reasons: [] })
    const lost = judge({
      ...base,
      files: { ...base.files, skillText: newC.replace('Decide which items are risky.', '') },
    })
    assert.ok(lost.reasons.some(r => r.includes('lost: Decide which items are risky.')))
    const still = judge({ ...base, files: { ...base.files, skillText: newC + 'Call mcp__ft__get.\n' } })
    assert.ok(still.reasons.some(r => r.includes('still names mcp__ft__get')))
  })
})

describe('the helpers', () => {
  test('a turn asks when a question mark is in its last 500 characters', () => {
    assert.equal(asksApproval('x'.repeat(2000) + ' Approve?'), true)
    assert.equal(asksApproval('Approve? ' + 'x'.repeat(2000)), false)
  })

  test('parseTurn reads the result, the cost and the session, and an error', () => {
    const ok = parseTurn(JSON.stringify({ result: 'hi', total_cost_usd: 0.012, session_id: 's1', is_error: false }))
    assert.deepEqual(ok, { ok: true, text: 'hi', cost: 0.012, session: 's1', error: false, denials: [] })
    assert.equal(parseTurn('not json').ok, false)
  })

  test('the denied calls of a turn are read defensively, and only an Edit or Write of the skill file is picked', () => {
    const target = '/p/.claude/skills/x/SKILL.md'
    const turn = parseTurn(
      JSON.stringify({
        result: 'r',
        permission_denials: [
          { tool_name: 'Edit', tool_use_id: 'a', tool_input: { file_path: target, old_string: 'a', new_string: 'b' } },
          { tool_name: 'Write', tool_input: { file_path: '/p/other.md', content: 'x' } },
          { tool_name: 'Bash', tool_input: { command: 'rm x' } },
          { tool_name: 'Write', tool_input: { file_path: target.toUpperCase(), content: 'y' } },
          { tool_name: 'Edit' },
          'junk',
        ],
      }),
    )
    assert.equal(turn.denials.length, 4)
    assert.deepEqual(parseTurn('{"result":"r","permission_denials":5}').denials, [])
    const picked = skillDenials(turn.denials, target)
    assert.deepEqual(
      picked.map(d => d.tool),
      ['Edit'],
    )
    const lower = skillDenials(turn.denials, target, p => p.toLowerCase())
    assert.deepEqual(
      lower.map(d => d.tool),
      ['Edit', 'Write'],
    )
    // A model that is denied sends the same Edit again: a person would have said yes to the first, so the repeat is dropped.
    const again = [...turn.denials, turn.denials[0]!]
    assert.equal(skillDenials(again, target).length, 1)
  })

  test('a denied Edit applies on exactly one match, or on all with replace_all, and a Write replaces the text', () => {
    const edit = (input: object) => ({ tool: 'Edit', input })
    assert.deepEqual(applyDenial('a b c', edit({ old_string: 'b', new_string: 'X' })), { ok: true, text: 'a X c' })
    assert.equal(applyDenial('a b c', edit({ old_string: 'z', new_string: 'X' })).ok, false)
    const two = applyDenial('b b', edit({ old_string: 'b', new_string: 'X' }))
    assert.equal(two.ok, false)
    assert.match(two.why!, /2 times/)
    assert.deepEqual(applyDenial('b b', edit({ old_string: 'b', new_string: 'X', replace_all: true })), {
      ok: true,
      text: 'X X',
    })
    assert.equal(applyDenial('a', edit({ old_string: '', new_string: 'X' })).ok, false)
    assert.deepEqual(applyDenial('old', { tool: 'Write', input: { content: 'new' } }), { ok: true, text: 'new' })
    assert.equal(applyDenial('old', { tool: 'Write', input: {} }).ok, false)
  })

  test('the parameters of the call line, and the frontmatter with CRLF', () => {
    assert.deepEqual(paramsOfCall('x\ncall: lib.releaseDigest({ count: … })\ny'), ['count'])
    assert.deepEqual(paramsOfCall('call: lib.f({ a: …, b: … })'), ['a', 'b'])
    assert.equal(paramsOfCall('no call'), undefined)
    assert.equal(frontmatterOf('---\r\nname: x\r\n---\r\nbody'), '---\nname: x\n---\n')
  })

  test('the command: the plugin, a session id then a resume, strict MCP config and writes only in the added folders', () => {
    const base = {
      prompt: '/toolscript:functions release-digest',
      pluginDir: '/p/plugin',
      mcpJson: '/w/mcp.json',
      model: 'haiku',
      budget: 0.3,
      addDirs: ['/h', '/t'],
    }
    const one = claudeArgs({ ...base, sessionId: 'S' })
    assert.deepEqual(one.slice(0, 2), ['-p', '/toolscript:functions release-digest'])
    assert.ok(one.includes('--plugin-dir') && one.includes('--strict-mcp-config') && one.includes('dontAsk'))
    assert.deepEqual(one.slice(one.indexOf('--session-id'), one.indexOf('--session-id') + 2), ['--session-id', 'S'])
    assert.deepEqual(one.slice(-4), ['--add-dir', '/h', '--add-dir', '/t'])
    const two = claudeArgs({ ...base, prompt: 'yes', sessionId: 'S', resume: true })
    assert.ok(two.includes('--resume') && !two.includes('--session-id'))
    assert.ok(!one.some(a => a === 'mcp add'), 'toolscript is registered by --mcp-config only')
  })

  test('the shim maps npx -y toolscript-mcp to the head build and refuses anything else', () => {
    const sh = shimSh('C:\\head\\dist\\host\\main.js')
    assert.ok(sh.includes('exec node "C:/head/dist/host/main.js" "$@"'))
    const r = spawnSync(
      'sh',
      [
        '-c',
        sh.replace('exec node', 'echo node').replace(/^#!.*\n/, '') + '',
        'shim',
        '-y',
        'toolscript-mcp',
        'doctor',
      ],
      { encoding: 'utf8' },
    )
    if (r.status === 0) assert.match(r.stdout, /node "C:\/head\/dist\/host\/main\.js" doctor/)
    const refused = spawnSync('sh', ['-c', sh.replace(/^#!.*\n/, ''), 'shim', 'other'], { encoding: 'utf8' })
    if (refused.status !== null && !refused.error) assert.equal(refused.status, 2)
  })

  test('the shims answer exactly npx -y toolscript-mcp --version with the faked version, and only with it', () => {
    const main = 'C:\\head\\dist\\host\\main.js'
    const sh = shimSh(main, '1.1.1')
    assert.ok(sh.includes('[ "$3" = "--version" ] && [ -z "$4" ]') && sh.includes('echo "1.1.1"'))
    assert.ok(sh.indexOf('echo "1.1.1"') < sh.indexOf('exec node'))
    const cmd = shimCmd(main, '1.1.1')
    assert.ok(cmd.includes('if "%3"=="--version" if "%4"=="" (') && cmd.includes('echo 1.1.1'))
    assert.ok(cmd.indexOf('echo 1.1.1') < cmd.indexOf(`node "${main}"`))
    // No version: the text is the plain shim.
    assert.ok(!shimSh(main).includes('--version') && !shimCmd(main).includes('--version'))
    const run = spawnSync('sh', ['-c', sh.replace(/^#!.*\n/, ''), 'shim', '-y', 'toolscript-mcp', '--version'], {
      encoding: 'utf8',
    })
    if (run.status !== null && !run.error) assert.deepEqual([run.status, run.stdout.trim()], [0, '1.1.1'])
  })

  test('--version-as takes plain digits only, and the version line says it is faked', () => {
    assert.equal(isPlainVersion('1.1.1'), true)
    for (const bad of ['1.1', '1.1.1-rc', 'v1.1.1', '1.1.1; rm', '']) assert.equal(isPlainVersion(bad), false, bad)
    assert.equal(versionLine(undefined, '1.1.0'), undefined)
    assert.match(versionLine('1.1.1', '1.1.0')!, /1\.1\.1.*faked.*1\.1\.0/)
  })

  test('the dry run names each fixture, the cap, the login folder and starts nothing', () => {
    const lines = planLines({
      head: path.join('/h'),
      claudeConfig: '/login',
      model: 'haiku',
      maxSpend: 1,
      ids: ['A', 'B', 'C'],
      claude: 'claude',
    }).join('\n')
    assert.ok(lines.startsWith('dry run: no Claude Code is started, no folder is made and nothing is spent.'))
    for (const id of Object.keys(FIXTURES)) assert.ok(lines.includes(`fixture ${id} (`))
    assert.ok(lines.includes('cap 1 USD') && lines.includes('/login') && lines.includes('turn 3 (the final yes'))
    const faked = planLines({
      head: '/h',
      claudeConfig: '/login',
      model: 'haiku',
      maxSpend: 1,
      ids: ['A'],
      claude: 'claude',
      versionAs: '1.1.1',
      realVersion: '1.1.0',
    }).join('\n')
    assert.ok(faked.includes('1.1.1') && faked.includes('faked') && faked.includes('really 1.1.0'))
  })
})
