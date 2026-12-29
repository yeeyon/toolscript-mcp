import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { askText, deniedReport, planRun } from '../src/core/policy.ts'
import { parseRunLine, runLine, runRecord } from '../src/core/runlog.ts'
import { foundNames } from '../src/core/catalog.ts'
import {
  codeDiff,
  functionsOf,
  mentionsLib,
  SHOWN_FUNCTIONS,
  failedFunctions,
  formatFunction,
  formatFunctions,
  functionError,
  functionFixNudge,
  functionsFor,
  parseFunction,
  parseFunctionWhy,
  signatureOf,
  SKILL_REASON,
  usedFunctions,
  type SavedFunction,
} from '../src/core/functions.ts'

const HOME = '/home/test'
const DIR = `${HOME}/.toolscript-mcp/functions`
const CODE =
  'async ({ cloudId, jql }) => {\n  const r = await call("mcp__jira__search", { cloudId, jql })\n  return r.issues\n}'

const fn = (name: string, code: string, description = `Does ${name}.`): SavedFunction => ({
  name,
  description,
  code,
  path: `${DIR}/${name}.md`,
})

describe('function files', () => {
  test('functionError accepts an async function expression with a name and a description', () => {
    assert.equal(functionError('searchAll', 'Every issue.', CODE), undefined)
    assert.ok(functionError('search-all', 'Every issue.', CODE)?.includes('JavaScript name'))
    assert.ok(functionError('searchAll', '', CODE)?.includes('description'))
    assert.ok(functionError('searchAll', 'Every issue.', '({ jql }) => 1')?.includes('async function expression'))
    assert.ok(functionError('searchAll', 'Every issue.', 'async () => "```"')?.includes('```'))
    assert.ok(functionError('searchAll', 'Every issue.', `async () => ${'1'.repeat(8001)}`)?.includes('more than 8000'))
  })

  test('formatFunction and parseFunction give the same function back', () => {
    const text = formatFunction({ name: 'searchAll', description: 'Every\nissue.', code: CODE, why: 'Weekly report.' })
    assert.equal(
      text,
      `---\nname: searchAll\ndescription: Every issue.\nwhy: Weekly report.\n---\n\n\`\`\`js\n${CODE}\n\`\`\`\n`,
    )
    assert.deepEqual(parseFunction(text, '/f.md'), {
      name: 'searchAll',
      description: 'Every issue.',
      code: CODE,
      path: '/f.md',
      why: 'Weekly report.',
    })
    assert.equal(parseFunction('---\nname: x\n---\nno code', '/f.md'), undefined)
    assert.equal(parseFunction(text.replace('searchAll', 'bad name'), '/f.md'), undefined)
  })

  test('usedFunctions follows lib.<name> into the functions it names', () => {
    const all = new Map([
      ['a', fn('a', 'async () => lib.b()')],
      ['b', fn('b', 'async () => lib["c"]()')],
      ['c', fn('c', 'async () => 1')],
      ['d', fn('d', 'async () => lib.a()')],
    ])
    assert.deepEqual(usedFunctions('return await lib.a({}) + calllib.d()', all).sort(), ['a', 'b', 'c'])
    assert.deepEqual(usedFunctions('return lib.missing()', all), [])
  })

  test('usedFunctions counts a destructuring of lib and lib?.name', () => {
    const all = new Map(['a', 'b', 'c'].map(name => [name, fn(name, 'async () => 1')]))
    for (const code of [
      'const { a } = lib',
      'const {\n  a, // the first\n} = lib',
      'const { a: first = 1, ...rest } = lib',
      'return lib?.a()',
      'return lib?.["a"]()',
    ]) {
      assert.deepEqual(usedFunctions(code, all), ['a'], code)
      assert.equal(mentionsLib(code), true, code)
    }
    assert.deepEqual(usedFunctions('const { b, c } = lib', all).sort(), ['b', 'c'])
    for (const code of ['const { a } = lib.a2', 'if (x == lib) {}', 'const { a } = library']) {
      assert.deepEqual(usedFunctions(code, all), [], code)
    }
  })

  test('functionsFor matches a short word of the query only as a whole word, and no filler word', () => {
    const all = [
      fn('buildFailure', 'async () => 1', 'Why an Azure DevOps build failed, in one call.'),
      fn('desktop', 'async () => 1', 'Bind one desktop window and get checked helpers.'),
      fn('weather', 'async () => 1', 'Get the weather of one city.'),
      fn('pr', 'async () => 1', 'Open a review.'),
      fn('lastCiRun', 'async () => 1', 'The newest pipeline.'),
      fn('on', 'async () => 1', 'Switches a light.'),
      fn('openPRs', 'async () => 1'),
      fn('failedJobs', 'async () => 1'),
      fn('sprintBugs', 'async () => 1'),
      fn('podLogs', 'async () => 1'),
      fn('getURLs', 'async () => 1'),
    ]
    const found = (query: string) => functionsFor(all, [], query).map(f => f.name)
    assert.deepEqual(found('list issues in jira'), [])
    assert.deepEqual(found('to my or of by'), [])
    assert.deepEqual(found('build failure'), ['buildFailure'])
    assert.deepEqual(found('builds'), [])
    assert.deepEqual(found('fail'), ['buildFailure', 'failedJobs'])
    // A short word matches the start of a word, so it finds a plural, and also "city".
    assert.deepEqual(found('pr'), ['pr', 'openPRs'])
    assert.deepEqual(found('my pr'), ['pr', 'openPRs'])
    assert.deepEqual(found('job'), ['failedJobs'])
    assert.deepEqual(found('bug'), ['sprintBugs'])
    assert.deepEqual(found('log'), ['podLogs'])
    assert.deepEqual(found('url'), ['getURLs'])
    assert.deepEqual(found('rs'), [])
    assert.deepEqual(found('ci'), ['weather', 'lastCiRun'])
    assert.deepEqual(found('on'), ['on'])
  })

  test('signatureOf shows the parameters', () => {
    assert.equal(signatureOf(CODE), '({ cloudId, jql })')
    assert.equal(signatureOf('async args => args'), '(args)')
    assert.equal(signatureOf('async function all(a,\n b) {}'), '(a, b)')
    // A default, a string or a comment with a bracket in it ends the list nowhere early.
    assert.equal(signatureOf('async ({ a = f(1) }) => 1'), '({ a = f(1) })')
    assert.equal(signatureOf("async ({ a = ')' }, b) => 1"), "({ a = ')' }, b)")
    assert.equal(signatureOf('async (/* ) */ a) => 1'), '(/* ) */ a)')
    assert.equal(signatureOf('async function f(a = g(h(1)), b) { return 1 }'), '(a = g(h(1)), b)')
    assert.equal(signatureOf('async () => (1)'), '()')
  })

  test('functionsFor finds a function by a tool it calls or by a query word', () => {
    const all = [
      fn('searchAll', CODE, 'Every issue for a query.'),
      fn('mailDigest', 'async () => 1', 'A digest of mail.'),
    ]
    assert.deepEqual(
      functionsFor(all, ['mcp__jira__search'], 'jira').map(f => f.name),
      ['searchAll'],
    )
    assert.deepEqual(
      functionsFor(all, [], 'digest').map(f => f.name),
      ['mailDigest'],
    )
    assert.deepEqual(
      functionsFor(all, [], '').map(f => f.name),
      ['searchAll', 'mailDigest'],
    )
    assert.equal(
      formatFunctions(all.slice(0, 1)),
      '## Saved functions\n\nCall them in run_code as await lib.<name>(args). The person approved each one.\nIf the person wants to repeat one outside a session (a shell, a git hook, CI, a schedule), tell them this command, which uses no model: npx -y toolscript-mcp run --fn <name> [--args <json file>]. Add --config <path> if the config is not at the default path.\n- lib.searchAll({ cloudId, jql }): Every issue for a query.',
    )
    assert.equal(formatFunctions([]), '')
    // A function of a view uses the names of the view, so the command names the view.
    assert.ok(
      formatFunctions(all, 'uat').includes(
        'run --fn <name> --virtual uat [--args <json file>]. Add --config <path> if the config is not at the default path.\n',
      ),
    )
    assert.equal(formatFunctions([], 'uat'), '')
  })

  test('codeDiff shows every line, with the removed lines before the added ones', () => {
    assert.equal(codeDiff('a\nb\nc', 'a\nB\nc\nd'), '@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d')
    assert.equal(codeDiff('a', 'a'), '@@ -1,1 +1,1 @@\n a')
    // Too large for the table of common lines: all old lines, then all new ones,
    // between the equal first and last lines.
    const lines = (p: string) => Array.from({ length: 600 }, (_, i) => `${p}${i}`)
    const diff = codeDiff(['top', ...lines('a'), 'end'].join('\n'), ['top', ...lines('b'), 'end'].join('\n')).split(
      '\n',
    )
    assert.deepEqual(diff.slice(0, 3), ['@@ -1,602 +1,602 @@', ' top', '-a0'])
    assert.deepEqual(diff.slice(601, 604), ['-a599', '+b0', '+b1'])
    assert.equal(diff.at(-1), ' end')
  })

  test('failedFunctions finds the saved functions an error came from', () => {
    const stack = 'Error: boom\n    at eval (lib/page.js:3:11)\n    at async code.js:1:14'
    assert.deepEqual(failedFunctions(stack, ['page', 'searchAll']), ['page'])
    assert.deepEqual(failedFunctions('SyntaxError: lib.searchAll does not compile: x', ['page', 'searchAll']), [
      'searchAll',
    ])
    assert.equal(functionFixNudge([]), '')
    assert.ok(functionFixNudge(['page']).includes('The error comes from lib.page.'))
  })

  test('the nudge names no tool that is not served', () => {
    const text = functionFixNudge(['page'])
    assert.ok(text.includes('return lib.page.toString()'))
    for (const word of ['save_function', 'add_hint']) assert.equal(text.includes(word), false)
  })
})

describe('a file with a byte order mark', () => {
  const text = formatFunction({ name: 'add', description: 'Adds.', code: 'async ({ a }) => a' })
  test('one leading BOM is no part of the file, for every reader of it', () => {
    assert.deepEqual(parseFunction(`\uFEFF${text}`, '/f.md'), parseFunction(text, '/f.md'))
    assert.deepEqual(
      functionsOf([{ file: 'add.md', text: `\uFEFF${text.replace(/\n/g, '\r\n')}` }]).map(f => f.name),
      ['add'],
    )
  })
  test('only one BOM is dropped, and a BOM elsewhere is no front matter', () => {
    assert.equal(parseFunction(`\uFEFF\uFEFF${text}`, '/f.md'), undefined)
    assert.equal(parseFunction(` \uFEFF${text}`, '/f.md'), undefined)
  })
})

describe('the one set of functions', () => {
  const file = (name: string, code = 'async () => 1', eol = '\n') => ({
    file: `${name}.md`,
    text: formatFunction({ name, description: `Does ${name}.`, code }).replace(/\n/g, eol),
  })

  test('functionsOf takes files in name order, reads CRLF as LF, and the first file wins a name', () => {
    const skipped: string[] = []
    const found = functionsOf(
      [
        { ...file('twice', 'async () => "b"'), file: 'b.md' },
        { ...file('twice', 'async () => "a"'), file: 'a.md' },
        file('crlf', 'async () => 2', '\r\n'),
        { file: 'broken.md', text: 'no front matter' },
        { file: 'notes.txt', text: 'ignored' },
      ],
      (name, reason) => skipped.push(`${name}: ${reason}`),
    )
    assert.deepEqual(
      found.map(f => [f.name, f.code]),
      [
        ['twice', 'async () => "a"'],
        ['crlf', 'async () => 2'],
      ],
    )
    assert.deepEqual(skipped, ['b.md: the name twice belongs to an earlier file', 'broken.md: not a saved function'])
  })

  test('mentionsLib finds lib.<name> and lib["name"] and nothing else', () => {
    assert.equal(mentionsLib('return await lib.add({})'), true)
    assert.equal(mentionsLib('return lib["add"]'), true)
    assert.equal(mentionsLib('return 1 + 1'), false)
    assert.equal(mentionsLib('const library = 1; sublib.x'), false)
  })

  test('formatFunctions lists 10 functions and the count of the rest, and nothing for none', () => {
    const many = Array.from({ length: 13 }, (_, i) => fn(`f${i}`, 'async () => 1'))
    const lines = formatFunctions(many).split('\n')
    assert.equal(lines.filter(l => l.startsWith('- lib.')).length, SHOWN_FUNCTIONS)
    assert.ok(lines.at(-1)!.startsWith('… and 3 more'))
    assert.equal(formatFunctions([]), '')
  })

  test('the run log line holds the function names, and only names of the file format', () => {
    const base = {
      now: new Date(0),
      id: 'x',
      ms: 1,
      ending: 'done' as const,
      chars: 1,
      calls: [],
      known: new Set<string>(),
    }
    assert.equal('functions' in runRecord(base), false)
    const rec = runRecord({ ...base, functions: ['add', 'bad name', 'x'.repeat(41)] })
    assert.deepEqual(rec.functions, ['add'])
    const read = parseRunLine(runLine(rec))
    assert.notEqual(read, 'unreadable')
    assert.deepEqual((read as { functions?: string[] }).functions, ['add'])
  })

  test('the prompt shows the code of a used function, and a refusal names lib.<name>', () => {
    const text = askText(
      { ask: ['mcp__x__y'], interactive: [] },
      'return await lib.f()',
      { bridges: new Set(), workspace: false },
      {},
      [{ name: 'f', code: 'async () => call("mcp__x__y", {})' }],
    )
    assert.ok(
      text.includes('Saved function lib.f, which runs as part of this program:\nasync () => call("mcp__x__y", {})'),
    )
    const plan = planRun(
      [{ match: 'mcp__x__y', action: 'deny', index: 0 }],
      { bridges: new Set(), workspace: false },
      [{ tool: 'mcp__x__y', line: 3, keys: [], lib: 'f' }],
      new Set(),
    )
    assert.ok(plan.kind === 'refused' && deniedReport(plan.denied).includes('- lib.f, line 3: mcp__x__y is denied'))
  })

  test('the prompt shows all of a function of 8,000 characters', () => {
    const code = `async () => '${'x'.repeat(7960)}'`
    const long = `${code}${' '.repeat(8000 - code.length)}`
    const text = askText(
      { ask: ['mcp__x__y'], interactive: [] },
      'return 1',
      { bridges: new Set(), workspace: false },
      {},
      [{ name: 'big', code: long }],
    )
    assert.ok(text.endsWith(long))
    assert.equal(text.includes('more characters'), false)
  })

  test('foundNames is empty for an empty query', () => {
    assert.deepEqual(foundNames([], '', 10), [])
  })
})

describe('the skill field of a function file', () => {
  const file = (lines: string[], code = CODE, name = 'searchAll') =>
    `---\nname: ${name}\ndescription: Every issue.\n${lines.map(l => `${l}\n`).join('')}---\n\n\`\`\`js\n${code}\n\`\`\`\n`

  test('no skill line: the function is as on main, with no skill key', () => {
    const parsed = parseFunction(file([]), '/f.md')!
    assert.deepEqual(parsed, { name: 'searchAll', description: 'Every issue.', code: CODE, path: '/f.md' })
    assert.ok(!('skill' in parsed))
  })

  test('skill: off is read, also beside a why line and in a CRLF file', () => {
    assert.equal(parseFunction(file(['skill: off']), '/f.md')?.skill, 'off')
    const both = parseFunction(file(['skill: off', 'why: Weekly report.']), '/f.md')
    assert.deepEqual(both, {
      name: 'searchAll',
      description: 'Every issue.',
      code: CODE,
      path: '/f.md',
      skill: 'off',
      why: 'Weekly report.',
    })
    const [one] = functionsOf([{ file: 'a.md', text: file(['skill: off']).replace(/\n/g, '\r\n') }])
    assert.equal(one?.skill, 'off')
  })

  test('formatFunction writes the line after description, and the file reads back', () => {
    const f = {
      name: 'searchAll',
      description: 'Every issue.',
      code: CODE,
      why: 'Weekly report.',
      skill: 'off' as const,
    }
    const text = formatFunction(f)
    assert.equal(
      text,
      `---\nname: searchAll\ndescription: Every issue.\nskill: off\nwhy: Weekly report.\n---\n\n\`\`\`js\n${CODE}\n\`\`\`\n`,
    )
    assert.deepEqual(parseFunction(text, '/f.md'), { ...f, path: '/f.md' })
    assert.ok(!formatFunction({ name: 'searchAll', description: 'Every issue.', code: CODE }).includes('skill'))
  })

  test('any other value, an empty one or a second skill line is no saved function, with the fixed reason that never repeats the value', () => {
    const bad: string[][] = [
      ['skill: on'],
      ['skill: Off'],
      ['skill: OFF'],
      ['skill: false'],
      ['skill:'],
      ['skill: off', 'skill: off'],
      ['skill: on', 'skill: off'],
      ['skill: off', 'skill: on'],
      ['skill: SECRETVALUE'],
      ['Skill: off'],
      ['SKILL: off'],
      ['skills: off'],
      ['Skills: off'],
      ['skill: off', 'Skill: off'],
      ['skills:'],
    ]
    for (const lines of bad) {
      assert.equal(parseFunction(file(lines), '/f.md'), undefined, lines.join(' / '))
      const reasons: string[] = []
      assert.deepEqual(
        functionsOf([{ file: 'a.md', text: file(lines) }], (_f, why) => reasons.push(why)),
        [],
      )
      assert.deepEqual(reasons, [SKILL_REASON], lines.join(' / '))
      assert.ok(!reasons[0]!.includes('SECRETVALUE'))
    }
    assert.equal(SKILL_REASON, 'skill must be off, or leave the line out')
  })

  test('a file with another fault keeps the reason of main, even with a skill line', () => {
    for (const text of [
      file(['skill: on'], 'not async'),
      file(['skill: off'], 'not async'),
      file(['skill: SECRETVALUE'], CODE, 'bad name'),
      '---\nskill: on\n---\nno code',
    ]) {
      const reasons: string[] = []
      functionsOf([{ file: 'a.md', text }], (_f, why) => reasons.push(why))
      assert.deepEqual(reasons, ['not a saved function'])
    }
  })

  test('parseFunctionWhy gives the function or the reason, and parseFunction is it with the reason dropped', () => {
    const ok = parseFunctionWhy(file(['skill: off']), '/f.md')
    assert.ok(ok.ok && ok.fn.skill === 'off')
    assert.deepEqual(parseFunction(file(['skill: off']), '/f.md'), ok.ok ? ok.fn : undefined)
    const skill = parseFunctionWhy(file(['skill: SECRETVALUE']), '/f.md')
    assert.deepEqual(skill, { ok: false, reason: SKILL_REASON })
    const noFront = parseFunctionWhy('no front matter', '/f.md')
    assert.ok(!noFront.ok && noFront.reason.includes('front matter'))
    const noCode = parseFunctionWhy('---\nname: x\ndescription: y\n---\nno code', '/f.md')
    assert.ok(!noCode.ok && noCode.reason.includes('code block'))
    const bad = parseFunctionWhy(file([], CODE, 'bad name'), '/f.md')
    assert.ok(!bad.ok && bad.reason.includes('JavaScript name'))
  })

  test('a function with skill: off still runs as a saved function: it is used, found and listed with its description', () => {
    const off = parseFunction(file(['skill: off']), '/f.md')!
    assert.deepEqual(usedFunctions('return await lib.searchAll({})', new Map([['searchAll', off]])), ['searchAll'])
    assert.equal(functionsFor([off], [], 'every').length, 1)
    assert.ok(formatFunctions([off]).includes('Every issue.'))
  })
})
