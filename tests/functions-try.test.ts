// The pure parts of `toolscript-mcp functions check` and `functions try`: reading a draft with the reason, the tools and the names that a
// function's code holds, the plan of a trial, and the lines that are printed. No file is read and no server is started.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { SKILL_REASON, formatFunction, parseFunction, parseFunctionWhy } from '../src/core/functions.ts'
import { SERVER_NAME } from '../src/core/tools.ts'
import {
  MAX_ARGS_BYTES,
  MAX_RESULT_CHARS,
  argsFrom,
  buildsNames,
  checkLines,
  codeStartLine,
  compileReason,
  explainDraft,
  notRun,
  resultLines,
  takenBy,
  withoutFooter,
  toolsNamed,
  tryProgram,
  writeTools,
} from '../src/core/functionstry.ts'

const draft = (name: string, code: string, description = 'Release digest.') =>
  formatFunction({ name, description, code })
const ADD = 'async ({ a, b }) => a + b'

describe('reading a draft', () => {
  test('the add example reads, with a CRLF file read as LF', () => {
    const read = explainDraft(draft('add', ADD).replace(/\n/g, '\r\n'))
    assert.ok(read.ok)
    assert.equal(read.fn.name, 'add')
    assert.equal(read.fn.code, ADD)
  })

  const bad: [string, string, RegExp][] = [
    ['no front matter', 'just text', /front matter/],
    ['no code block', '---\nname: add\ndescription: Adds.\n---\n\nno code here\n', /js code block/],
    ['a name that is not a name', draft('add-it', ADD), /name must be a JavaScript name/],
    [
      'no description',
      '---\nname: add\ndescription:\n---\n\n```js\nasync () => 1\n```\n',
      /description is one sentence/,
    ],
    ['code that is not an async function', draft('add', '({ a }) => a'), /async function expression/],
    ['code of 8,001 characters', draft('add', `async () => '${'x'.repeat(7990)}'`), /more than 8000/],
    ['a fence in the code', draft('add', 'async () => "```"'), /must not contain/],
  ]
  for (const [label, text, reason] of bad)
    test(label, () => {
      const read = explainDraft(text)
      assert.equal(read.ok, false)
      assert.match(read.ok ? '' : read.reason, reason)
    })

  test('parseFunction and parseFunctionWhy agree on every row', () => {
    for (const [, text] of bad)
      assert.equal(parseFunction(text, 'x.md') === undefined, !parseFunctionWhy(text, 'x.md').ok)
    assert.deepEqual(
      parseFunction(draft('add', ADD), 'x.md'),
      (parseFunctionWhy(draft('add', ADD), 'x.md') as { fn: unknown }).fn,
    )
  })
})

describe('a draft that does not compile', () => {
  const code = 'async () => {\n  const a = 1  const b = 2\n}'

  test('the code starts at its own line of the file, also with CRLF, blank lines and a fence in the description', () => {
    const file = draft('add', code, 'Adds. ```js')
    assert.equal(codeStartLine(file, code), 7)
    assert.equal(codeStartLine(file.replace(/\n/g, '\r\n'), code), 7)
    assert.equal(codeStartLine(file.replace('```js\nasync', '```js\n\n\nasync'), code), 9)
  })

  test('the line is that of the file, and past the code it is the end of the code', () => {
    assert.equal(compileReason('Unexpected token', 2, code, 7), 'Unexpected token, at line 8 of the file')
    assert.equal(
      compileReason('Unexpected token', 4, code, 7),
      'Unexpected token, at the end of the code, line 9 of the file',
    )
    assert.equal(compileReason('bad\u001b[31m', Number.NaN, code, 7).includes('\u001b'), false)
    assert.ok(compileReason('x'.repeat(5000), 1, code, 7).length < 300)
  })
})

describe('the tools and the names that the code holds', () => {
  test('a literal name of each callable server, once each, in order', () => {
    const code = `async () => {
      await call("mcp__a__list", {})
      await call('mcp__b__get', {})
      await call("mcp__a__list", {})
      await call("mcp__${SERVER_NAME}__run_code", {})
      await call("notatool", {})
    }`
    assert.deepEqual(toolsNamed(code), ['mcp__a__list', 'mcp__b__get'])
  })

  test('a name in a comment or a string is not a call', () => {
    assert.deepEqual(toolsNamed('async () => {\n // call("mcp__a__x", {})\n const s = "call(\\"mcp__a__y\\")"\n }'), [])
  })

  const rows: [string, string, boolean][] = [
    ['literal calls only', 'async () => call("mcp__a__x", {})', false],
    ['a name built at run time', 'async ({ n }) => call("mcp__a__" + n, {})', true],
    ['a variable as the name', 'async ({ n }) => call(n, {})', true],
    ['the tools object', 'async () => tools.a.b()', true],
    ['no call', 'async ({ a }) => a', false],
    ['one literal and one built', 'async ({ n }) => [await call("mcp__a__x", {}), await call(n, {})]', true],
    [
      'a comment that holds the word call',
      'async () => {\n  // call the list once\n  return call("mcp__ft__list", {})\n}',
      false,
    ],
    [
      'a block comment with a call(',
      'async () => {\n  /* call(name) is not used */\n  return call("mcp__ft__list", {})\n}',
      false,
    ],
    [
      'a string that holds the word call',
      'async () => { const note = "call the list"; return [note, await call("mcp__ft__list", {})] }',
      false,
    ],
    [
      'a template with call(',
      'async () => { const note = `call(x)`; return [note, await call("mcp__ft__list", {})] }',
      false,
    ],
    ['tools as an object key', 'async ({ r }) => ({ tools: r.ids.length })', false],
    ['tools as a property', 'async ({ r }) => r.tools.length', false],
    ['tools in a string or a comment', 'async () => { // tools are listed\n return "tools" }', false],
    ['the tools object used', 'async () => tools.ft.list()', true],
    [
      'a built name after a comment about a literal one',
      'async ({ n }) => {\n // call("mcp__a__x")\n return call("mcp__a__" + n, {})\n}',
      true,
    ],
  ]
  for (const [label, code, built] of rows)
    test(label, () => {
      assert.equal(buildsNames(code), built)
    })
})

describe('the lines of check', () => {
  const fn = (code: string, description = 'Release digest.') => {
    const read = explainDraft(draft('digest', code, description))
    assert.ok(read.ok)
    return read.fn
  }
  const lines = (code: string, tools: [string, 'allow' | 'ask' | 'deny'][] = [], description?: string) =>
    checkLines({
      fn: fn(code, description),
      sha: 'a'.repeat(64),
      tools: tools.map(([tool, action]) => ({ tool, action })),
      dynamic: buildsNames(code),
    })

  test('name, call shape, description verdict, hash, tools with the decision, and built names', () => {
    assert.deepEqual(lines('async ({ release }) => call("mcp__f__list", { release })', [['mcp__f__list', 'allow']]), [
      'function: digest',
      'call: lib.digest({ release: … })',
      'description: no description of its own: its description is shorter than 20 characters',
      `sha256: ${'a'.repeat(64)}`,
      'tools: mcp__f__list allow',
      'names built at run time: no',
    ])
  })

  test('a description of its own is said, and an ask, a deny and a built name are shown', () => {
    const out = lines(
      'async ({ n }) => [await call("mcp__f__a", {}), await call("mcp__f__b", {}), await call("mcp__f__" + n, {})]',
      [
        ['mcp__f__a', 'ask'],
        ['mcp__f__b', 'deny'],
      ],
      'Digest of one release for the team, with the owners of the blockers.',
    )
    assert.ok(out.includes('description: own description'))
    assert.ok(out.includes('tools: mcp__f__a ask, mcp__f__b deny'))
    assert.ok(out.includes('names built at run time: yes'))
  })

  test('a function with skill off, read from its file, says so in place of the description verdict', () => {
    const read = explainDraft(
      formatFunction({ name: 'digest', description: 'Release digest.', code: 'async () => 1', skill: 'off' }),
    )
    assert.ok(read.ok)
    assert.equal(read.fn.skill, 'off')
    const out = checkLines({ fn: read.fn, sha: 'a'.repeat(64), tools: [], dynamic: false })
    assert.ok(out.includes('description: skill off'))
    assert.equal(
      out.some(l => l.includes('no description of its own')),
      false,
    )
    // A long description does not change it: the verdict of ownDescription is not asked.
    const long = explainDraft(
      formatFunction({
        name: 'digest',
        description: 'Digest of one release for the team, with the owners.',
        code: 'async () => 1',
        skill: 'off',
      }),
    )
    assert.ok(long.ok)
    assert.ok(
      checkLines({ fn: long.fn, sha: 'a'.repeat(64), tools: [], dynamic: false }).includes('description: skill off'),
    )
  })

  test('a skill line other than off makes the file no function, with the fixed reason and without the value', () => {
    for (const value of ['on', 'Off', 'false', '']) {
      const read = explainDraft(draft('digest', 'async () => 1').replace('\n---\n', `\nskill: ${value}\n---\n`))
      assert.equal(read.ok, false, value)
      assert.equal(read.ok ? '' : read.reason, SKILL_REASON)
    }
  })

  test('no tools is said, and the lines hold no code, no default and no description', () => {
    const out = lines('async ({ token = "SECRET-1234" }) => 1').join('\n')
    assert.ok(out.includes('tools: none'))
    for (const word of ['SECRET', 'async', '=>', 'Release digest']) assert.equal(out.includes(word), false, word)
  })
})

describe('the arguments of a trial', () => {
  test('one object of at most 4,096 bytes', () => {
    assert.deepEqual(argsFrom('{"a":1,"b":"x"}'), { ok: true, value: { a: 1, b: 'x' } })
    assert.deepEqual(argsFrom('{}'), { ok: true, value: {} })
    assert.deepEqual(
      argsFrom('\uFEFF{"a":1}'),
      { ok: true, value: { a: 1 } },
      'a byte order mark is no part of the text',
    )
  })
  const bad: [string, string, RegExp][] = [
    ['an array', '[1,2]', /one JSON object/],
    ['a number', '3', /one JSON object/],
    ['null', 'null', /one JSON object/],
    ['text that is not JSON', '{"a":', /not valid JSON/],
    ['too long', JSON.stringify({ a: 'x'.repeat(MAX_ARGS_BYTES) }), /more than 4096 bytes/],
    ['too long in UTF-8 bytes', JSON.stringify({ a: 'é'.repeat(2100) }), /more than 4096 bytes/],
  ]
  for (const [label, text, reason] of bad)
    test(label, () => {
      const r = argsFrom(text)
      assert.equal(r.ok, false)
      assert.match(r.ok ? '' : r.reason, reason)
    })

  test('the program is one call of the function with the arguments', () => {
    assert.equal(tryProgram('add', { a: 2, b: 3 }), 'return await lib.add({"a":2,"b":3})')
    assert.equal(tryProgram('add', {}), 'return await lib.add({})')
  })
})

describe('a trial runs only read-only tools unless the person says to run writes', () => {
  const hint = (marks: Record<string, string>) => (tool: string) => marks[tool]
  test('read-only tools are run', () => {
    assert.deepEqual(
      writeTools(['mcp__f__a', 'mcp__f__b'], hint({ mcp__f__a: 'read-only', mcp__f__b: 'read-only' })),
      [],
    )
  })
  test('a tool with no mark or a destructive one blocks, by name', () => {
    assert.deepEqual(
      writeTools(
        ['mcp__f__a', 'mcp__f__b', 'mcp__f__c'],
        hint({ mcp__f__a: 'read-only', mcp__f__b: '-', mcp__f__c: 'destructive' }),
      ),
      ['mcp__f__b', 'mcp__f__c'],
    )
  })
  test('a tool that its server does not list is left to the check before a run', () => {
    assert.deepEqual(writeTools(['mcp__f__gone'], hint({})), [])
  })
  test('the line names the tools and the flag', () => {
    const text = notRun(['mcp__f__b', 'mcp__f__c'])
    assert.ok(text.startsWith('not run:'))
    assert.ok(text.includes('mcp__f__b, mcp__f__c') && text.includes('--writes'))
  })
})

describe('a taken name', () => {
  test('only the winner of a name holds it: the first file in name order, so the winner checks and the others are taken by it', () => {
    const winner = [{ file: 'a.md', name: 'x' }]
    assert.equal(takenBy('x', winner, 'a.md'), undefined)
    assert.equal(takenBy('x', winner, 'b.md'), 'the name x is taken by the function file a.md')
    assert.equal(takenBy('x', winner, undefined), 'the name x is taken by the function file a.md')
  })

  test('a draft with a BOM reads as the same draft', () => {
    const text = draft('add', ADD)
    assert.deepEqual(explainDraft(`\uFEFF${text}`), explainDraft(text))
  })

  test('a name that another file holds is an error, and the file itself is not another file', () => {
    assert.equal(
      takenBy('add', [{ file: 'add.md', name: 'add' }], 'other.md'),
      'the name add is taken by the function file add.md',
    )
    assert.equal(takenBy('add', [{ file: 'add.md', name: 'add' }], 'add.md'), undefined)
    assert.equal(takenBy('add', [{ file: 'x.md', name: 'sum' }], 'draft.md'), undefined)
    assert.equal(takenBy('add', [], 'draft.md'), undefined)
    assert.match(
      takenBy(
        'add',
        [
          { file: 'a.md', name: 'add' },
          { file: 'b.md', name: 'add' },
        ],
        'a.md',
      ) ?? '',
      /b\.md/,
    )
  })
})

describe('the footer of a run is not part of the result', () => {
  test('the footer is cut, with the console and the note lines kept', () => {
    assert.equal(withoutFooter('5\n\n--- 0 MCP calls ---'), '5')
    assert.equal(
      withoutFooter(
        '[1,2]\n\n--- 2 MCP calls: 40 characters in, 3 out ---\n#1 mcp__x__y 20 {2 keys} -> await recall(1)',
      ),
      '[1,2]',
    )
    assert.equal(
      withoutFooter('Error: boom\n\n--- 1 MCP call: 0 characters in, 0 out ---\n- mcp__x__y failed'),
      'Error: boom',
    )
    assert.equal(withoutFooter('no footer here'), 'no footer here')
    assert.equal(
      withoutFooter('a\n\n--- console (1 lines) ---\nlog\n\n--- 0 MCP calls ---'),
      'a\n\n--- console (1 lines) ---\nlog',
    )
  })
  test('text of a result that holds a line like a footer is cut at the last footer only', () => {
    assert.equal(withoutFooter('x\n\n--- 9 MCP calls ---\ny\n\n--- 0 MCP calls ---'), 'x\n\n--- 9 MCP calls ---\ny')
  })
})

describe('the lines of a trial', () => {
  test('ok: the seconds, the calls for each tool, the result and the hash', () => {
    const out = resultLines({
      ok: true,
      seconds: 1.234,
      calls: new Map([
        ['mcp__f__list', 1],
        ['mcp__f__get', 12],
      ]),
      text: '{"count":3}',
      sha: 'b'.repeat(64),
    })
    assert.deepEqual(out, [
      'ok (1.2 s)',
      'calls: mcp__f__list x1, mcp__f__get x12',
      'result: {"count":3}',
      `sha256: ${'b'.repeat(64)}`,
    ])
  })

  test('failed: the error text, and no calls is said', () => {
    const out = resultLines({ ok: false, seconds: 0.04, calls: new Map(), text: 'Error: boom', sha: 'c'.repeat(64) })
    assert.deepEqual(out, ['failed (0.0 s)', 'calls: none', 'error: Error: boom', `sha256: ${'c'.repeat(64)}`])
  })

  test('the result is cut at 2,000 characters and shown as printable text', () => {
    const out = resultLines({
      ok: true,
      seconds: 1,
      calls: new Map(),
      text: `${'x'.repeat(3000)}\u001b[31m`,
      sha: 'd'.repeat(64),
    })
    const result = out.find(l => l.startsWith('result: '))!
    assert.ok(result.length <= 'result: '.length + MAX_RESULT_CHARS + 40, String(result.length))
    assert.ok(result.includes('more characters'))
    const escaped = resultLines({
      ok: true,
      seconds: 1,
      calls: new Map(),
      text: 'a\u001b[31mb\nc\r\nd',
      sha: 'd'.repeat(64),
    })
    assert.equal(
      escaped.some(l => l.includes('\u001b')),
      false,
    )
    // A newline is a line of the output, and any other control character is shown as an escape.
    assert.deepEqual(escaped.slice(0, 4), ['ok (1.0 s)', 'calls: none', 'result: a\\u001b[31mb', '  c\\u000d'])
    assert.equal(escaped[4], '  d')
  })
})
