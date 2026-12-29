// The tools of a view that are saved functions (issue #203): the config, the list, the arguments.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig, type Config } from '../src/core/config.ts'
import { functionsOf } from '../src/core/functions.ts'
import { planViewTools, type ViewTool } from '../src/core/viewtools.ts'
import { narrowConfig } from '../src/core/virtual.ts'
import { loadViewTools, viewToolFaults } from '../src/host/viewtools.ts'

const SERVER = { command: 'node', args: ['s.mjs'] }
const parsed = (virtual: unknown) =>
  parseConfig(JSON.stringify({ mcpServers: { a: SERVER, b: SERVER }, virtual }), {}, process.execPath, process.platform)

const viewOf = (tools: unknown): Config => {
  const read = parsed({ one: { servers: { a: {} }, tools } })
  assert.ok(read.ok, read.ok ? '' : read.errors.join('\n'))
  return narrowConfig(read.config, 'one')!
}

test('a view takes a map of tool name to saved function, as a name or with an input schema', () => {
  const input = { type: 'object', properties: { id: { type: 'string' } } }
  const { virtual } = viewOf({ plain: 'first', 'typed-2': { function: 'second', input } })
  assert.deepEqual(
    [...virtual!.tools!],
    [
      ['plain', { function: 'first' }],
      ['typed-2', { function: 'second', input }],
    ],
  )
  assert.equal(viewOf(undefined).virtual!.tools, undefined)
})

test('each fault of the tools of a view is one error that names its place', () => {
  const one = (tools: unknown, expected: string) => {
    const read = parsed({ one: { servers: { a: {} }, tools } })
    assert.ok(!read.ok, `no error for ${expected}`)
    assert.equal(read.errors.length, 1, read.errors.join('\n'))
    assert.ok(read.errors[0]!.startsWith(expected), read.errors[0])
  }
  one([], 'virtual.one.tools: must be an object')
  one(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t${i}`, 'f'])), 'virtual.one.tools: at most 8 tools')
  one({ 'a b': 'f' }, 'virtual.one.tools["a b"]: a tool name is 1 to 64')
  one({ ['n'.repeat(65)]: 'f' }, `virtual.one.tools.${'n'.repeat(65)}: a tool name is 1 to 64`)
  for (const own of ['run_code', 'search_tools', 'add_hint'])
    one({ [own]: 'f' }, `virtual.one.tools.${own}: toolscript-mcp has a tool of this name`)
  one({ t: 1 }, 'virtual.one.tools.t: must be the name of a saved function')
  one({ t: 'no name' }, 'virtual.one.tools.t: must be the name of a saved function')
  one({ t: {} }, 'virtual.one.tools.t.function: must be the name of a saved function')
  one({ t: { function: 'f', inputs: {} } }, 'virtual.one.tools.t.inputs: unknown key')
  one({ t: { function: 'f', input: [] } }, 'virtual.one.tools.t.input: must be a JSON schema of an object')
  one(
    { t: { function: 'f', input: { type: 'string' } } },
    'virtual.one.tools.t.input: must be a JSON schema of an object',
  )
})

const file = (name: string, code: string, description = 'A function.') => ({
  file: `${name}.md`,
  text: `---\nname: ${name}\ndescription: ${description}\n---\n\n\`\`\`js\n${code}\n\`\`\`\n`,
})
const SAVED = functionsOf([
  file('near', `async ({ id = 'x', n }) => call("mcp__a__x", { id, n })`, 'Reads\u200b one thing\ud800.'),
  file('far', `async () => call("mcp__b__x", {})`),
  file('outer', `async () => lib.near({})`),
])

const planned = (tools: unknown) => planViewTools(viewOf(tools).virtual!, SAVED)
const errorsOf = (tools: unknown): string => {
  const plan = planned(tools)
  assert.ok(!plan.ok)
  return plan.errors.join('\n')
}

test('a tool lists the description of its function and its input, or the parameters as text', () => {
  const input = { properties: { id: { type: 'string', description: 'The\u202e id' } }, required: ['id'] }
  const plan = planned({ bare: 'near', typed: { function: 'near', input } })
  assert.ok(plan.ok)
  const [bare, typed] = plan.tools.map(t => t.listed)
  assert.deepEqual(bare, {
    name: 'bare',
    description: "Reads one thing\ufffd.\nParameters of the arguments object: ({ id = 'x', n })",
    inputSchema: { type: 'object' },
    _meta: { 'anthropic/alwaysLoad': true },
  })
  assert.equal(typed!.description, 'Reads one thing\ufffd.')
  assert.deepEqual(typed!.inputSchema, {
    type: 'object',
    properties: { id: { type: 'string', description: 'The id' } },
    required: ['id'],
  })
})

test('a function that is missing or outside the view is an error that names the place', () => {
  assert.match(errorsOf({ t: 'gone' }), /^virtual\.one\.tools\.t: no saved function gone\b/)
  assert.match(errorsOf({ t: 'far' }), /^virtual\.one\.tools\.t: lib\.far .*server b/)
  assert.match(
    errorsOf({ t: { function: 'near', input: { properties: { q: { description: 'As mcp__b__x gives it.' } } } } }),
    /^virtual\.one\.tools\.t: .*server b, .*outside/,
  )
})

test('the functions of the tools are the ones of the view, taken one time', () => {
  const plan = planned({ t: 'outer' })
  assert.ok(plan.ok)
  assert.deepEqual(
    plan.functions.map(f => f.name),
    ['near', 'outer'],
  )
})

test('a list of the tools over 4,000 characters is an error', () => {
  const input = { properties: { q: { type: 'string', description: 'd'.repeat(4000) } } }
  assert.match(errorsOf({ t: { function: 'near', input } }), /^virtual\.one\.tools: .*4000/)
})

const home = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-viewtools-'))
  const functions = path.join(dir, '.toolscript-mcp', 'functions')
  fs.mkdirSync(functions, { recursive: true })
  const { file: name, text } = file('echo', `async args => args`)
  fs.writeFileSync(path.join(functions, name), text)
  return dir
}
const INPUT = {
  type: 'object',
  properties: { service: { type: 'string' } },
  required: ['service'],
}

test('arguments that do not fit the input give a short reason and no program', async t => {
  const dir = home()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const loaded = loadViewTools(viewOf({ t: { function: 'echo', input: INPUT }, open: 'echo' }), dir, () => {})
  assert.ok(loaded.ok)
  const tool = loaded.viewTools!.tools.get('t')!
  const good = await tool.program({ service: 'api\u2028\ud800' })
  // `checked` holds no argument: the check before a run reads it.
  assert.deepEqual(good, {
    ok: true,
    code: 'return await lib.echo({"service":"api\u2028\\ud800"})',
    checked: 'return await lib.echo({})',
  })
  for (const [args, why] of [
    [{}, /required property 'service'/],
    [{ service: 'sesame', extra: 1 }, undefined],
    [{ service: 5 }, /\/service must be string/],
  ] as const) {
    const answer = await tool.program(args)
    if (why === undefined) assert.ok(answer.ok)
    else {
      assert.ok(!answer.ok)
      assert.match(answer.reason, why)
      assert.match(answer.reason, /^not run: the arguments do not fit the input of t: .*The function did not run\.$/)
      assert.ok(answer.reason.length < 400)
    }
  }
  // A key that would set the prototype of the object in the program would pass the check and reach the function.
  const proto = await loaded.viewTools!.tools.get('open')!.program(JSON.parse('{"__proto__":{"service":1}}'))
  assert.ok(!proto.ok)
  assert.match(proto.reason, /__proto__/)
})

test('a schema that does not compile is an error at the start, and a view with no tools reads nothing', t => {
  const dir = home()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bad = { type: 'object', properties: { a: { type: 'nope' } } }
  const loaded = loadViewTools(viewOf({ t: { function: 'echo', input: bad } }), dir, () => {})
  assert.ok(!loaded.ok)
  assert.match(
    loaded.errors.join('\n'),
    /^virtual\.one\.tools\.t\.input: not a JSON schema: input\/properties\/a\/type/,
  )
  const none = loadViewTools(viewOf({}), '/nowhere', () => assert.fail('read'))
  assert.deepEqual(none, { ok: true })
})

test('the faults of the tools of each view name their places, for the checks that start no server', t => {
  const dir = home()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const read = parsed({
    one: { servers: { a: {} }, tools: { gone: 'nothing', fine: 'echo' } },
    two: { servers: { b: {} }, tools: { gone: 'nothing' } },
    three: { servers: { a: {} } },
  })
  assert.ok(read.ok)
  const faults = (names: string[]) => viewToolFaults(read.config, dir, names).map(f => f.slice(0, f.indexOf(':')))
  assert.deepEqual(faults(['one', 'two', 'three']), ['virtual.one.tools.gone', 'virtual.two.tools.gone'])
  assert.deepEqual(faults(['two']), ['virtual.two.tools.gone'])
})

test('an input that the model API or the validator cannot take is a config error', () => {
  const one = (input: unknown, expected: RegExp) => {
    const read = parsed({ one: { servers: { a: {} }, tools: { t: { function: 'f', input } } } })
    assert.ok(!read.ok, `no error for ${JSON.stringify(input)}`)
    assert.equal(read.errors.length, 1, read.errors.join('\n'))
    assert.match(read.errors[0]!, expected)
  }
  one({ $async: true }, /^virtual\.one\.tools\.t\.input: .*\$async/)
  const deep = { properties: { a: { $defs: { x: { $async: true } }, $ref: '#/properties/a/$defs/x' } } }
  one(deep, /^virtual\.one\.tools\.t\.input: .*\$async/)
  for (const key of ['anyOf', 'oneOf', 'allOf'])
    one(
      { [key]: [{ required: ['a'] }] },
      new RegExp(`^virtual\\.one\\.tools\\.t\\.input: .*"${key}" at the top.*properties`),
    )
})

const startErrors = (dir: string, tools: unknown): string => {
  const loaded = loadViewTools(viewOf(tools), dir, () => {})
  assert.ok(!loaded.ok, `no error for ${JSON.stringify(tools)}`)
  return loaded.errors.join('\n')
}
const temp = (t: { after: (fn: () => void) => void }): string => {
  const dir = home()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const echo = (input: unknown) => ({ function: 'echo', input })

test('an input that is not a JSON schema of 2020-12 is an error at the start', t => {
  const dir = temp(t)
  const at = /^virtual\.one\.tools\.t\.input: not a (usable )?JSON schema/
  for (const [input, where] of [
    [{ properties: { service: 'string' } }, /input\/properties\/service/],
    [{ properties: { service: { type: 'string', description: 5 } } }, /service\/description/],
    [{ required: 'service' }, /input\/required/],
    [{ properties: { a: { $ref: '#/$defs/gone' } } }, /resolve/],
  ] as const) {
    const errors = startErrors(dir, { t: echo(input) })
    assert.match(errors, at)
    assert.match(errors, where)
  }
})

test('a call never ends the host: a validator that throws refuses the call', async t => {
  const dir = temp(t)
  const loaded = loadViewTools(viewOf({ t: echo({ $ref: '#' }) }), dir, () => {})
  assert.ok(loaded.ok)
  const answer = await loaded.viewTools!.tools.get('t')!.program({})
  assert.ok(!answer.ok)
  assert.match(answer.reason, /^not run: .*The function did not run\.$/)
})

test('two inputs with one $id keep their own checks', async t => {
  const dir = temp(t)
  const input = (name: string) => ({
    $id: 'urn:x:in',
    properties: { [name]: { type: 'string' } },
    required: [name],
    additionalProperties: false,
  })
  const loaded = loadViewTools(viewOf({ first: echo(input('a')), second: echo(input('b')) }), dir, () => {})
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.errors.join('\n'))
  const second = loaded.viewTools!.tools.get('second')!
  assert.ok((await second.program({ b: 'x' })).ok)
  assert.ok(!(await second.program({ a: 'x' })).ok)
})

test('a name or a value of an input that a cleaning would change is an error, never a changed value', () => {
  for (const input of [
    { properties: { 'a\u200bb': { type: 'string' } } },
    { properties: { '\ud800k': { type: 'string' } } },
    { properties: { a: { enum: ['x\u202e'] } } },
    { properties: { a: { const: 'x\ud800' } } },
    { properties: { a: { default: { description: 'x\u200b' } } } },
  ])
    assert.match(errorsOf({ t: { function: 'near', input } }), /^virtual\.one\.tools\.t\.input: an invisible character/)
  // A property may have the name of a keyword: its description is text, and is cleaned.
  const plan = planned({ t: { function: 'near', input: { properties: { default: { description: 'A\u200bb' } } } } })
  assert.ok(plan.ok)
  assert.deepEqual(plan.tools[0]!.listed.inputSchema, {
    type: 'object',
    properties: { default: { description: 'Ab' } },
  })
})

test('no hidden name is in the finished listing, also one that the cleaning joins', () => {
  const view = viewOf({}).virtual!
  const saved = functionsOf([
    file('said', 'async () => 1', 'Reads what mcp__b\u200b__x gave.'),
    file('plain', 'async () => 1'),
    file('param', 'async ({ q = "mcp__\u200bb__x" }) => q'),
  ])
  const errors = (name: string, tool: ViewTool): string => {
    const plan = planViewTools({ ...view, tools: new Map([[name, tool]]) }, saved)
    assert.ok(!plan.ok, `no error for ${name}`)
    return plan.errors.join('\n')
  }
  const hidden = /^virtual\.one\.tools\.\w+: .*server b\b.*outside/
  assert.match(errors('t', { function: 'said' }), hidden)
  assert.match(errors('t', { function: 'param' }), hidden)
  assert.match(errors('mcp__b__x', { function: 'plain' }), hidden)
  const input = { properties: { q: { description: 'As mcp__b\u200b__x gives it.' } } }
  assert.match(errors('t', { function: 'plain', input }), hidden)
})

test('a listing uses the view name and the tool globs after cleaning, including keys and bracket notation', () => {
  const read = parsed({ one: { servers: { site: { from: 'a', tools: ['get_*'] } } } })
  assert.ok(read.ok)
  const view = narrowConfig(read.config, 'one')!.virtual!
  const saved = functionsOf([
    file('plain', 'async () => 1'),
    file('inner', 'async () => call("mcp__site__delete", {})'),
    file('outer', 'async () => lib.inner()'),
  ])
  const plan = (input: Record<string, unknown>, name = 'plain') =>
    planViewTools({ ...view, tools: new Map([['t', { function: name, input }]]) }, saved)
  assert.ok(plan({ description: 'Uses mcp__site__get_x.' }).ok)
  for (const input of [
    { title: 'Uses mcp__a__get_x.' },
    { description: 'Uses mcp__site__del\u200bete.' },
    { properties: { mcp__site__delete: {} } },
    { examples: ['tools.site.delete', 'ok'] },
    { description: 'Uses tools["site"]["delete"].' },
  ]) {
    const result = plan(input)
    assert.ok(!result.ok, JSON.stringify(input))
    assert.match(result.errors[0]!, /virtual\.one\.tools\.t: .*outside/)
  }
  const nested = plan({}, 'outer')
  assert.ok(!nested.ok)
  assert.match(nested.errors[0]!, /lib\.inner.*tool mcp__site__delete/)
})
