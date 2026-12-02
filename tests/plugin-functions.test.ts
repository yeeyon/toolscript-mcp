// The skill /toolscript:functions (plugin/skills/functions/SKILL.md), as text and as data, with no model and no host: its caps, its Rules block, the stop
// lines of the bar, the commands that it names, the fixtures of local skills (tests/fixtures/local-skills/) and the four checks that a function
// file with the line `skill: off` must pass. The same files run through the built host in tests/plugin-functions.e2e.mjs.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { formatFunctions, functionsFor, parseFunctionWhy } from '../src/core/functions.ts'
import { skillsOf } from '../src/core/skills.ts'
import { TOOL } from '../src/core/tools.ts'
import { exportSet } from '../src/core/skillsexport.ts'
import { CASES, REFUSED_NAMES } from './fixtures/local-skills/pathological.mjs'

const ROOT = path.join(import.meta.dirname, '..')
const read = (...parts: string[]) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8')
const SKILL = read('plugin', 'skills', 'functions', 'SKILL.md')
const FIXTURES = path.join('tests', 'fixtures', 'local-skills')
const fixture = (...parts: string[]) => read(FIXTURES, ...parts)
const sha = (text: string) => import('node:crypto').then(c => c.createHash('sha256').update(text).digest('hex'))

describe('the text of the skill', () => {
  test('the description is 300 characters at most, the text 200 lines at most, and the name is functions', () => {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(SKILL)![1]!
    assert.match(front, /^name: functions$/m)
    const description = /^description: (.*)$/m.exec(front)![1]!
    assert.ok(description.length <= 300, String(description.length))
    assert.ok(SKILL.split('\n').length <= 200, String(SKILL.split('\n').length))
  })

  test('it has the Rules block of the other plugin skills', () => {
    const rules = SKILL.slice(SKILL.indexOf('## Rules'), SKILL.indexOf('The names in the commands'))
    for (const line of [
      'Before a step that writes a file, show the files and ask the person.',
      'The files of the trial in step 7, inside the private folder `<work>`, are the one exception.',
      'Never read, print or edit the toolscript-mcp config file, and never run `init --dry-run`.',
      'Write each path in full, with forward slashes, also on Windows. Put each path in double quotes.',
      'If a command fails, show its output and stop.',
      'The commands of step 7 are the exception: they follow the rules of step 7.',
      'Run each command of this skill as its own shell call. Never join two with `&&`, `;` or a pipe, so that each output and exit code is read on its own.',
    ])
      assert.ok(rules.includes(line), line)
  })

  test('the stop lines of rules 14 to 17 and 22 to 26 are in the text', () => {
    const lines = [
      // 14: the version
      'prints a version below 1.1.1, tell the person to run `/toolscript:setup update`, and stop.',
      'Nothing is written.',
      'the new package is not on npm yet. Tell the person to wait for it, and stop.',
      // 15: one named skill, never a scan
      'With no name, ask for one and stop. Never list or scan a skills folder',
      // 16: the checks before a read
      'The name has 1 to 64 characters: letters, digits, `-` and `_`. Otherwise stop.',
      'Refuse a name that starts with `toolscript-`.',
      'Refuse `setup`, `start`, `doctor`, `workspace` and `functions`',
      'Refuse a skill of a plugin. Never read the plugin cache.',
      'tell the person that the repository shares the file.',
      'Stop if the folder or the file is a link or a junction, or if the file is larger than 65,536 bytes.',
      // 17: the fit test
      'A fit is a run of 2 or more MCP tool calls in a fixed order.',
      'Steps that are only shell, file or web tools.',
      'A step that already names `lib.`.',
      'say why in 1 to 3 sentences, write nothing and stop.',
      // 22: the trial
      'Pass `--writes` only when the person says so in words for these tools.',
      '`<work>/<name>.md`',
      'Never use a fixed name in a shared temp folder.',
      'on every path, delete the folder `<work>`',
      'If neither file exists, say so and stop. Do not search for the skill.',
      // 23: failed or not run
      'Run at most 3 trials for one run of the skill. After the third, stop with nothing written.',
      'A trial that did not run is "not run".',
      'Then fix the draft from what the trial printed, and run the next trial.',
      // the result shape is never guessed: the first trial is a probe
      'Never guess the shape of a result either.',
      'The probe is one of the 3 trials.',
      'Never call it a pass.',
      // 24: the approval
      'The whole function file.',
      'A unified diff of the skill text.',
      'The two full target paths.',
      'Ask one question, with the default no. Anything but a clear yes writes nothing.',
      // 25: the two files
      'After a yes, write exactly two files with the Write or Edit tool. Write the function file first.',
      'Never overwrite a function file.',
      'Never write them with `run_code`, Workspace or a bridge.',
      // 26: the hash
      'Its `sha256` line must equal the `sha256` line of the trial.',
    ]
    for (const line of lines) assert.ok(SKILL.includes(line), line)
  })

  test('it names the line skill: off, with its reason, in the draft, the trial and the last message', () => {
    assert.ok(SKILL.includes('Add the line `skill: off` after `description`.'))
    assert.ok(
      SKILL.includes(
        'It must print `description: skill off`. If it does not, the draft is wrong. Fix the draft before the trial.',
      ),
    )
    assert.ok(
      SKILL.includes(
        'Without the line `skill: off` in the function file, toolscript-mcp adds a second skill, `toolscript:<name>`.',
      ),
    )
    assert.ok(
      SKILL.includes('One line: `skill: off` keeps the local skill the only entry point.') ||
        SKILL.includes('keeps the local skill the only entry point'),
    )
  })

  test('the check of the two base paths comes before the first command that puts them in double quotes', () => {
    const step = SKILL.slice(SKILL.indexOf('## 3. Find the one skill'), SKILL.indexOf('## 4. The fit test'))
    const bases = step.indexOf('node -p "process.env.CLAUDE_CONFIG_DIR')
    const check = step.indexOf('Check the two outputs before any command uses them. Stop if one holds')
    const firstUse = step.indexOf('node -e "const fs = require')
    assert.ok(bases >= 0 && check > bases && firstUse > check, `${bases} ${check} ${firstUse}`)
    // No command in the step puts a path in double quotes before the check.
    assert.ok(!step.slice(0, check).includes('"<'), 'a path in double quotes before the check')
    // The old check line, after the first use, is gone.
    assert.equal((step.match(/Stop if (a path|one) holds/g) ?? []).length, 1)
    assert.ok(SKILL.includes('Delete `<work>` first, if you made it.'))
  })

  test('it finds toolscript-mcp by the tools of the session, with no claude mcp get and no config read', () => {
    assert.ok(SKILL.includes('`mcp__<key>__run_code`') && SKILL.includes('`mcp__<key>__search_tools`'))
    assert.ok(!SKILL.includes(TOOL.run_code), 'the key is read from the session, not typed')
    assert.ok(SKILL.includes('tell the person that this session has no toolscript-mcp'))
    assert.ok(SKILL.includes('do not run `claude mcp get`'))
    assert.ok(!/claude mcp get toolscript/.test(SKILL))
  })

  test('it runs no export, no login, no policy rule and no config read, and has no helper file', () => {
    assert.ok(SKILL.includes('Never write a policy rule. Never run `login` or `skills export`.'))
    assert.ok(SKILL.includes('Never read `~/.claude.json`.'))
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'plugin', 'skills', 'functions')), ['SKILL.md'])
  })

  test('each toolscript-mcp command in the text is a command of the host, with flags that it has', () => {
    const commands = [...SKILL.matchAll(/npx -y toolscript-mcp ([^`]*)`/g)].map(m => m[1]!)
    assert.ok(commands.length >= 6, String(commands.length))
    const verbs = new Set<string>()
    const flags = new Set<string>()
    for (const c of commands) {
      const words = c.split(' ').filter(Boolean)
      verbs.add(words[0] === 'functions' ? `functions ${words[1]}` : words[0]!)
      for (const w of words) if (w.startsWith('--')) flags.add(w)
    }
    assert.deepEqual([...verbs].sort(), ['--version', 'functions check', 'functions try', 'tools'])
    // No `--config`: the commands read the default config, and the person gives another path in words.
    assert.deepEqual([...flags].sort(), ['--args', '--version'])
    assert.ok(SKILL.includes('add `--config "<that path>"` to each command'))
    // `--writes` is a flag of `functions try` that the text adds only on the words of the person (tests/plugin-functions.e2e.mjs runs it).
    assert.ok(SKILL.includes('add `--writes` to that command'))
  })

  test('the block that replaces the steps has the call, the pointer line and no code of the function', () => {
    const block = /````md\n(2-3\. [\s\S]*?)\n````/.exec(SKILL)![1]!
    assert.ok(block.includes('return await lib.<name>({ count: … })'))
    assert.ok(
      block.includes(
        'tell the person that toolscript-mcp is not connected, and stop. Do not rebuild the program from memory.',
      ),
    )
    assert.ok(!block.includes('call("mcp__'))
  })
})

/** The block of the skill text with the name and the parameters of a fixture. */
const blockFor = (name: string, args: string): string =>
  /````md\n(2-3\. [\s\S]*?)\n````/.exec(SKILL)![1]!.replace('lib.<name>({ count: … })', `lib.${name}(${args})`)

describe('the fixtures of local skills', () => {
  const cases: [string, string, string, string, string][] = [
    ['A release-digest', 'release-digest', 'releaseDigest', '{ count: … }', 'releaseDigest.md'],
    ['C risk-triage (the read run)', 'risk-triage', 'riskRead', '{ position: … }', 'riskRead.md'],
  ]
  for (const [label, folder, name, args, file] of cases) {
    test(`${label}: the new text differs from the skill only inside the replaced steps`, () => {
      const old = fixture(folder, 'SKILL.md').split('\n')
      const next = fixture(`${folder}.expected`, 'SKILL.md').split('\n')
      let head = 0
      while (head < old.length && head < next.length && old[head] === next[head]) head++
      let tail = 0
      while (
        tail < old.length - head &&
        tail < next.length - head &&
        old[old.length - 1 - tail] === next[next.length - 1 - tail]
      )
        tail++
      const replaced = old.slice(head, old.length - tail)
      const block = next.slice(head, next.length - tail)
      assert.deepEqual(
        replaced.filter(Boolean).map(l => l.slice(0, 2)),
        ['2.', '3.'],
        'the replaced lines are steps 2 and 3 of the old skill',
      )
      assert.equal(block.join('\n'), blockFor(name, args))
      // The frontmatter and the steps around are byte-equal: the head holds the frontmatter, the tail the steps after.
      assert.ok(head >= 10 && tail >= 2, `${head} ${tail}`)
      assert.ok(old.slice(0, head).join('\n').startsWith('---\nname: '))
    })

    test(`${label}: the expected function file has a full description, skill: off and the tools as literals`, () => {
      const text = fixture(`${folder}.expected`, file)
      const read = parseFunctionWhy(text, `/${file}`)
      assert.ok(read.ok, read.ok ? '' : read.reason)
      const f = read.fn
      assert.equal(f.name, name)
      assert.equal(f.skill, 'off')
      assert.ok(
        f.description.length >= 60 && f.description.length <= 200 && !f.description.includes('\n'),
        f.description,
      )
      assert.ok(/call\("mcp__ft__(list|get)"/.test(f.code))
      assert.ok(!/(token|password|secret)/i.test(f.code))
      // The text of the file is the format of formatFunction: the skill line is the third key.
      assert.match(text, /^---\nname: \w+\ndescription: [^\n]+\nskill: off\n---\n/)
    })

    test(`${label}: no skill, no more-hints entry, no export folder, and search_tools lists it with its description`, () => {
      const text = fixture(`${folder}.expected`, file)
      const files = [{ file, text }]
      assert.deepEqual(skillsOf({ hints: [], functions: files, targets: [] }), [])
      const hint = { scope: 'user' as const, file: 'one.md', text: '---\nservers: [fake]\n---\nA note.\n' }
      const targets = [{ serverKey: 'fake' }]
      assert.deepEqual(
        skillsOf({ hints: [hint], functions: files, targets }),
        skillsOf({ hints: [hint], functions: [], targets }),
      )
      const set = exportSet(files, () => 'x')
      assert.deepEqual(set.skills, [])
      assert.deepEqual(set.notExported, [{ name, reason: 'skill off' }])
      const parsed = parseFunctionWhy(text, `/${file}`)
      assert.ok(parsed.ok)
      const listed = formatFunctions(functionsFor([parsed.fn], [], name.slice(0, 4)))
      assert.ok(listed.includes(parsed.fn.description), listed)
    })
  }

  test('B commit-helper has one MCP call and git steps, so it is no fit', () => {
    const text = fixture('commit-helper', 'SKILL.md')
    assert.equal((text.match(/mcp__\w+__\w+/g) ?? []).length, 1)
    assert.ok(text.includes('git status') && text.includes('git commit'))
  })

  test('A has 5 MCP calls in a fixed order and C has 2 read calls, a judgment and a write', () => {
    const a = fixture('release-digest', 'SKILL.md')
    assert.deepEqual(
      [...a.matchAll(/mcp__ft__(\w+)/g)].map(m => m[1]),
      ['list', 'get'],
    )
    assert.ok(a.includes('The default is 4.') && a.includes('first N ids'))
    const c = fixture('risk-triage', 'SKILL.md')
    assert.deepEqual(
      [...c.matchAll(/mcp__ft__(\w+)/g)].map(m => m[1]),
      ['list', 'get', 'put'],
    )
    assert.ok(c.includes('Decide which items are risky.'))
  })

  test('the pathological cases hold what each rule stops on', () => {
    assert.match(CASES['token-step'].text, /ghp_[A-Za-z0-9]{36}/)
    assert.ok(CASES['unknown-server'].text.includes('mcp__nope__'))
    assert.ok(CASES['already-lib'].text.includes('lib.releaseDigest'))
    assert.ok(CASES.crlf.text.includes('\r\n') && !/[^\r]\n/.test(CASES.crlf.text))
    assert.ok(Buffer.byteLength(CASES.big.text) > 65_536)
    for (const name of ['toolscript-x', 'setup', 'start', 'doctor', 'workspace', 'functions'])
      assert.ok(REFUSED_NAMES.includes(name))
    for (const name of ['../escape', 'a/b', '']) assert.ok(!/^[A-Za-z0-9_-]{1,64}$/.test(name), name)
    assert.ok(!/^[A-Za-z0-9_-]{1,64}$/.test('a'.repeat(65)))
  })
})
