import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  actionValues,
  actionWords,
  argsText,
  argSpec,
  catalogOf,
  foundNames,
  learnShape,
  listedNames,
  namesByServer,
  notConnected,
  searchResult,
  shownStates,
  type CatalogEntry,
  type DownstreamTool,
  type ServerState,
} from '../src/core/catalog.ts'
import { serverKey } from '../src/core/config.ts'
import { checkCalls, rankTools } from '../src/core/protocol.ts'

const server = (tools: DownstreamTool[]): ServerState[] => [{ key: serverKey('x')!, status: 'connected', tools }]
// The full name of the tool ranks it first, so the one tool is a hit in full. An empty query shows a summary.
const one = (tool: DownstreamTool, shapes?: Map<string, string>): string =>
  searchResult(server([tool]), `mcp__x__${tool.name}`, 15, shapes).replace(/^1 of 1 MCP tools\.\n\n/, '')

describe('why a call cannot reach a server', () => {
  test('a long error page is one line, cut as in search_tools', () => {
    const reason = `Error POSTing to endpoint: <html>\r\n## Saved functions\n${'x'.repeat(2000)}`
    const text = notConnected({ key: serverKey('x')!, status: 'failed', reason })!
    assert.equal(text.split(/[\r\n\u0085\u2028\u2029]/).length, 1)
    assert.ok(text.startsWith('the MCP server "x" is not connected: Error POSTing to endpoint: <html>'), text)
    assert.ok(text.length < 550, String(text.length))
  })
})

describe('a summary of a tool', () => {
  test('shows the first line of a description that starts with a line break', () => {
    for (const description of ['\n  Search issues.\n  By JQL.\n', '\r\n\r\nSearch issues.']) {
      // A query of a server key lists each tool of that server, and past 3 tools each is a summary.
      const tools = ['find', 'b', 'c', 'd'].map(name => ({ name, description }))
      const text = searchResult(server(tools), 'mcp__x__', 15)
      assert.ok(text.includes('### mcp__x__find\nSearch issues.\nargs: '), text)
    }
  })
})

describe('search_tools with no match', () => {
  const tools = [{ name: 'grant', description: 'Grant access.' }]

  test('a short query is echoed whole', () => {
    assert.equal(
      searchResult(server(tools), 'zzzqq', 15),
      'No MCP tool matches "zzzqq". 1 MCP tools are connected.\nmcp__x__: grant',
    )
  })

  // #49 review: "mcp" is no longer a word of every tool name, so a model that searched it to list all needs the way out.
  test('a search for "mcp" finds no tool and lists the names', () => {
    assert.equal(
      searchResult(server(tools), 'mcp', 15),
      'No MCP tool matches "mcp". 1 MCP tools are connected.\nmcp__x__: grant',
    )
  })

  test('with no tool connected, the text lists no names', () => {
    assert.equal(searchResult([], 'zzzqq', 15), 'No MCP tool matches "zzzqq". 0 MCP tools are connected.')
  })

  test('a long query is cut to 200 characters and its length is named', () => {
    const query = 'zzz '.repeat(1250)
    assert.equal(
      searchResult(server(tools), query, 15),
      `No MCP tool matches "${query.slice(0, 200)}... (5000 characters)". 1 MCP tools are connected.\nmcp__x__: grant`,
    )
  })
})

describe('search_tools and a query that spells a whole action value', () => {
  const tools: DownstreamTool[] = [
    { name: 'update_issue', description: 'Change an issue.' },
    { name: 'update_page', description: 'Change a page.' },
    {
      name: 'pull_request_write',
      description: 'Write operations for pull requests.',
      inputSchema: {
        type: 'object',
        properties: { action: { enum: ['create', 'update', 'update_reviewers', 'vote'] } },
      },
    },
  ]
  const hits = (list: DownstreamTool[]) =>
    searchResult(server(list), 'update reviewers', 15)
      .split('\n### ')
      .slice(1)
      .map(b => b.split('\n')[0])

  test('"update reviewers" shows the write tool as hit 1, above the tools with "update" in their name', () => {
    assert.equal(hits(tools)[0], 'mcp__x__pull_request_write')
  })

  test('without the action enum the tools with "update" in their name rank first, as before', () => {
    const bare = tools.map(({ inputSchema: _schema, ...t }) => t)
    assert.notEqual(hits(bare)[0], 'mcp__x__pull_request_write')
  })
})

describe('search_tools and a tool whose server requires a person', () => {
  const MARK = { 'anthropic/requiresUserInteraction': true }
  const NOTE = 'A person approves each run that calls it. Write its name as a string in call("…").'

  test('a hit in full says so, and an unmarked one does not', () => {
    assert.equal(
      one({ name: 'grant', description: 'Grant access.', _meta: MARK }),
      ['### mcp__x__grant', 'Grant access.', NOTE, 'call("mcp__x__grant", {})'].join('\n'),
    )
    assert.ok(!one({ name: 'grant', description: 'Grant access.' }).includes(NOTE))
  })

  test('with a client that cannot ask, the note says that a program cannot call it', () => {
    const text = searchResult(
      server([{ name: 'grant', description: 'Grant access.', _meta: MARK }]),
      'x',
      15,
      new Map(),
      false,
    )
    assert.ok(
      text.includes(
        'A person approves each run that calls it. This MCP client cannot ask the person, so a program cannot call it.',
      ),
      text,
    )
    assert.ok(!text.includes('Write its name as a string'), text)
  })

  test('a hit on one line among many says so too', () => {
    const tools = ['a', 'b', 'c', 'd'].map(name => ({
      name: `grant_${name}`,
      description: 'Grant access.',
      ...(name === 'b' ? { _meta: MARK } : {}),
    }))
    const blocks = searchResult(server(tools), 'grant', 15).split('\n### ').slice(1)
    assert.deepEqual(
      blocks.map(b => b.includes(NOTE)),
      [false, true, false, false],
      blocks.join('\n### '),
    )
  })
})

describe('search_tools with 3 or fewer hits', () => {
  test('shows the full description and a call() declaration with nested types, enums and argument notes', () => {
    const text = one({
      name: 'search',
      description: 'Search issues.\n\n  Second line.',
      inputSchema: {
        type: 'object',
        properties: {
          jql: { type: 'string', description: 'JQL query' },
          max: { type: 'integer' },
          order: { enum: ['asc', 'desc'], description: 'Sort order.' },
          fields: {
            type: 'array',
            description: 'Fields to return.',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, kind: { type: ['string', 'null'] } },
              required: ['name'],
            },
          },
          ids: { type: 'array', items: { type: ['string', 'number'] } },
          labels: { type: 'object', additionalProperties: { type: 'string' } },
          extra: { type: 'object' },
          'odd-name': { type: 'boolean' },
        },
        required: ['jql'],
      },
      outputSchema: {
        type: 'object',
        properties: { issues: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' } } } } },
        required: ['issues'],
      },
    })
    assert.equal(
      text,
      [
        '### mcp__x__search',
        'Search issues. Second line.',
        'call("mcp__x__search", {',
        '  jql: string // JQL query',
        '  max?: number',
        '  order?: "asc" | "desc" // Sort order.',
        '  fields?: { // Fields to return.',
        '    name: string',
        '    kind?: string | null',
        '  }[]',
        '  ids?: (string | number)[]',
        '  labels?: { [key: string]: string }',
        '  extra?: object',
        '  "odd-name"?: boolean',
        '}): Promise<{',
        '  issues: {',
        '    key?: string',
        '  }[]',
        '}>',
      ].join('\n'),
    )
  })

  test('a tool with no arguments shows {}', () => {
    assert.equal(one({ name: 'ping' }), '### mcp__x__ping\ncall("mcp__x__ping", {})')
    assert.equal(
      one({ name: 'ping', description: 'Ping.', inputSchema: { type: 'object' } }),
      '### mcp__x__ping\nPing.\ncall("mcp__x__ping", {})',
    )
  })

  test('follows local $ref, anyOf and oneOf, and stops at a cycle or a ref it cannot read', () => {
    const text = one({
      name: 'find',
      inputSchema: {
        type: 'object',
        $defs: {
          Filter: { type: 'object', properties: { q: { type: 'string' } } },
          Loop: { $ref: '#/$defs/Loop' },
        },
        properties: {
          filter: { $ref: '#/$defs/Filter', description: 'The filter.' },
          again: { anyOf: [{ $ref: '#/$defs/Filter' }, { type: 'null' }] },
          mode: { oneOf: [{ const: 'fast' }, { const: 'full' }] },
          loop: { $ref: '#/$defs/Loop' },
          remote: { $ref: 'https://example.com/schema.json' },
          missing: { $ref: '#/$defs/Nope' },
        },
      },
    })
    assert.equal(
      text,
      [
        '### mcp__x__find',
        'call("mcp__x__find", {',
        '  filter?: { // The filter.',
        '    q?: string',
        '  }',
        '  again?: {',
        '    q?: string',
        '  } | null',
        '  mode?: "fast" | "full"',
        '  loop?: unknown',
        '  remote?: unknown',
        '  missing?: unknown',
        '})',
      ].join('\n'),
    )
  })

  test('shows objects to 3 levels and a recursive type no deeper', () => {
    const text = one({
      name: 'tree',
      inputSchema: {
        type: 'object',
        definitions: {
          Node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/definitions/Node' } } } },
        },
        properties: { root: { $ref: '#/definitions/Node' } },
      },
    })
    assert.equal(
      text,
      [
        '### mcp__x__tree',
        'call("mcp__x__tree", {',
        '  root?: {',
        '    children?: {',
        '      children?: object[]',
        '    }[]',
        '  }',
        '})',
      ].join('\n'),
    )
  })

  test('a long enum shows its first 25 values', () => {
    const values = Array.from({ length: 40 }, (_, i) => `v${i}`)
    const text = one({ name: 'e', inputSchema: { type: 'object', properties: { v: { enum: values } } } })
    assert.ok(text.includes('"v24" | …\n'), text)
    assert.ok(!text.includes('"v25"'), text)
  })

  test('a declaration too large to show drops the nested types first, then the notes', () => {
    const note = 'A note of about one hundred characters, which the model reads to fill in this argument right.'
    const wide = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`f${i}`, { type: 'string', description: note }]),
    )
    const nested = one({
      name: 'nested',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'object', properties: wide }, b: { type: 'string', description: 'B.' } },
      },
    })
    assert.equal(nested, '### mcp__x__nested\ncall("mcp__x__nested", {\n  a?: object\n  b?: string // B.\n})')

    const flat = one({
      name: 'flat',
      inputSchema: { type: 'object', properties: wide, required: ['f59'] },
      outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    })
    const lines = Array.from({ length: 59 }, (_, i) => `  f${i}?: string`)
    assert.equal(flat, ['### mcp__x__flat', 'call("mcp__x__flat", {', '  f59: string', ...lines, '})'].join('\n'))
  })

  test('a large flat tool without room for its notes shows every argument, the required ones first', () => {
    const note = 'n'.repeat(150)
    const properties = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`option_${i}`, { enum: ['alpha', 'beta', 'gamma'], description: note }]),
    )
    const text = one({ name: 'big', inputSchema: { type: 'object', properties, required: ['option_39'] } })
    const optional = Array.from({ length: 39 }, (_, i) => `  option_${i}?: "alpha" | "beta" | "gamma"`)
    assert.equal(
      text,
      ['### mcp__x__big', 'call("mcp__x__big", {', '  option_39: "alpha" | "beta" | "gamma"', ...optional, '})'].join(
        '\n',
      ),
    )
  })

  test('arguments too many to show keep the required ones and count the rest', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`argument_number_${i}`, { type: 'string' }]),
    )
    const text = one({ name: 'wide', inputSchema: { type: 'object', properties, required: ['argument_number_149'] } })
    const prefix = '### mcp__x__wide\ncall("mcp__x__wide", { '
    assert.ok(text.startsWith(prefix) && text.endsWith(' })'), text)
    const args = text.slice(prefix.length - 2, -1)
    assert.ok(args.length <= 500, `${args.length} characters`)
    const parts = text.slice(prefix.length, -3).split('; ')
    const left = Number(/^… (\d+) more arguments$/.exec(parts.pop()!)?.[1])
    assert.equal(parts[0], 'argument_number_149: string', text)
    parts.slice(1).forEach((p, i) => assert.equal(p, `argument_number_${i}?: string`))
    assert.ok(parts.length > 1, text)
    assert.equal(parts.length + left, 150, text)
    assert.match(
      argsText({ type: 'object', properties }),
      /^\{ argument_number_0\?: string; .+; … \d+ more arguments \}$/,
    )
  })

  test('the declaration of a tool shows the numeric bounds of a number', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        maxResults: { type: 'integer', maximum: 100 },
        page: { type: 'integer', minimum: 1, maximum: 50 },
        floor: { type: 'number', minimum: 0.5 },
        mixed: { type: ['number', 'null'], maximum: 9 },
        loose: { type: 'number', maximum: '100', exclusiveMinimum: 0 },
        ids: { type: 'array', items: { type: 'integer', minimum: 1 } },
      },
    }
    assert.equal(
      one({ name: 'b', inputSchema }),
      [
        '### mcp__x__b',
        'call("mcp__x__b", {',
        '  maxResults?: number (max 100)',
        '  page?: number (1-50)',
        '  floor?: number (min 0.5)',
        '  mixed?: number (max 9) | null',
        '  loose?: number',
        '  ids?: (number (min 1))[]',
        '})',
      ].join('\n'),
    )
  })

  test('a cut list of values keeps the null and the types of the union in both views', () => {
    const values = Array.from({ length: 30 }, (_, i) => `z${i}`)
    const first = values.slice(0, 25).map(v => `"${v}"`)
    for (const [other, end] of [
      [{ type: 'null' }, 'null'],
      [{ type: 'string' }, 'string'],
    ] as const) {
      const inputSchema = { type: 'object', properties: { tz: { anyOf: [{ enum: values }, other] } } }
      const type = [...first, '…', end].join(' | ')
      assert.equal(argsText(inputSchema), `{ tz?: ${type} }`)
      assert.equal(one({ name: 'u', inputSchema }), `### mcp__x__u\ncall("mcp__x__u", {\n  tz?: ${type}\n})`)
    }
  })

  test('the detail view shows every member of a long union, and the short list its first 25 values', () => {
    const variants = Array.from({ length: 30 }, (_, i) => ({
      type: 'object',
      required: ['action'],
      properties: { action: { const: `act_${i}` }, id: { type: 'string' } },
    }))
    const detail = one({
      name: 'v',
      inputSchema: { type: 'object', required: ['op'], properties: { op: { anyOf: variants } } },
    })
    assert.ok(detail.includes('action: "act_29"') && !detail.includes('…'), detail)
    const consts = {
      type: 'object',
      properties: { n: { anyOf: Array.from({ length: 30 }, (_, i) => ({ const: `v${i}` })) } },
    }
    assert.ok(one({ name: 'c', inputSchema: consts }).includes('"v28" | "v29"'))
    assert.match(argsText(consts), /"v24" \| … \}$/)
  })

  test('the detail view marks each cut enum of a union, and the short list marks its cut once', () => {
    const values = (p: string): { enum: string[] } => ({ enum: Array.from({ length: 30 }, (_, i) => `${p}${i}`) })
    const inputSchema = { type: 'object', properties: { n: { anyOf: [values('a'), values('b')] } } }
    const detail = one({ name: 'u', inputSchema })
    assert.ok(detail.includes('"a24" | … | "b0"') && detail.endsWith('"b24" | …\n})'), detail)
    assert.match(argsText(inputSchema), /"a24" \| … \}$/)
  })

  test('a union or a $ref next to a type keeps the type', () => {
    const inputSchema = {
      type: 'object',
      $defs: { Sha: { pattern: '^[0-9a-f]{40}$', description: 'A commit' }, Mode: { enum: ['a', 'b'] } },
      required: ['q', 'when', 'sha'],
      properties: {
        q: {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'number' } },
          oneOf: [{ required: ['a'] }, { required: ['b'] }],
        },
        when: { type: 'string', anyOf: [{ format: 'date' }, { format: 'date-time' }] },
        sha: { type: 'string', $ref: '#/$defs/Sha' },
        mode: { type: 'string', $ref: '#/$defs/Mode' },
      },
    }
    assert.equal(
      one({ name: 't', inputSchema }),
      [
        '### mcp__x__t',
        'call("mcp__x__t", {',
        '  q: {',
        '    a?: string',
        '    b?: number',
        '  }',
        '  when: string',
        '  sha: string // A commit',
        '  mode?: string & ("a" | "b")',
        '})',
      ].join('\n'),
    )
  })

  test('an empty enum shows never and an empty type list shows unknown', () => {
    const inputSchema = { type: 'object', properties: { a: { enum: [] }, b: { type: [] } } }
    assert.equal(one({ name: 'e', inputSchema }), '### mcp__x__e\ncall("mcp__x__e", {\n  a?: never\n  b?: unknown\n})')
    assert.equal(argsText(inputSchema), '{ a?: never; b?: unknown }')
  })

  test('an array or union that holds itself with no object between stops', () => {
    const text = one({
      name: 'self',
      inputSchema: {
        type: 'object',
        $defs: { List: { type: 'array', items: { $ref: '#/$defs/List' } }, Any: { anyOf: [{ $ref: '#/$defs/Any' }] } },
        properties: { list: { $ref: '#/$defs/List' }, any: { $ref: '#/$defs/Any' } },
      },
    })
    assert.match(text, /\n {2}list\?: unknown(\[\])+\n {2}any\?: unknown\n\}\)$/)
    assert.ok(text.length < 200, text)
  })

  test('an allOf next to properties shows both, so a required argument stays required', () => {
    const text = one({
      name: 'q',
      inputSchema: {
        type: 'object',
        $defs: { Paging: { type: 'object', properties: { limit: { type: 'integer' } } } },
        properties: {
          query: { type: 'string' },
          paging: { allOf: [{ $ref: '#/$defs/Paging' }], description: 'Paging.' },
          sort: {
            properties: { by: { type: 'string' } },
            required: ['by'],
            allOf: [{ $ref: '#/$defs/Paging' }, { properties: { desc: { type: 'boolean' } } }],
          },
        },
        required: ['query'],
        allOf: [{ properties: { limit: { type: 'integer' } } }],
      },
    })
    assert.equal(
      text,
      [
        '### mcp__x__q',
        'call("mcp__x__q", {',
        '  query: string',
        '  paging?: { // Paging.',
        '    limit?: number',
        '  }',
        '  sort?: {',
        '    by: string',
        '  } & {',
        '    limit?: number',
        '  } & {',
        '    desc?: boolean',
        '  }',
        '} & {',
        '  limit?: number',
        '})',
      ].join('\n'),
    )
  })

  test('a schema whose expansion branches without end falls back after bounded work', () => {
    // Expanded in full, width 8 is 8^12 schemas. The search must stop far
    // below that: reads of the recursive schema past the limit throw.
    const limit = 50_000
    for (const width of [4, 8]) {
      let reads = 0
      const branches = Array.from({ length: width }, (_, i) =>
        i < 4 ? { $ref: '#/$defs/T' } : { type: 'array', items: { $ref: '#/$defs/T' } },
      )
      const T = new Proxy(
        { anyOf: branches },
        {
          get: (target, key) => {
            if (++reads > limit) throw new Error(`width ${width}: more than ${limit} reads`)
            return Reflect.get(target, key)
          },
        },
      )
      const text = one({
        name: 'rec',
        inputSchema: { type: 'object', $defs: { T }, properties: { t: { $ref: '#/$defs/T' } }, required: ['t'] },
      })
      assert.equal(text, '### mcp__x__rec\ncall("mcp__x__rec", { t: unknown })')
    }
  })

  test('a literal is never cut: a long one shows whole, a longer one shows its type', () => {
    const long = 'a'.repeat(220)
    const longer = 'b'.repeat(600)
    const text = one({
      name: 'lit',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { enum: [long] },
          kind: { const: longer },
          pick: { enum: ['x', longer, `${longer}c`] },
        },
        required: ['mode'],
      },
    })
    assert.equal(
      text,
      [
        '### mcp__x__lit',
        'call("mcp__x__lit", {',
        `  mode: "${long}"`,
        '  kind?: string /* long value left out */',
        '  pick?: "x" | string /* long value left out */',
        '})',
      ].join('\n'),
    )
  })

  test('a long description is cut at 2000 characters', () => {
    const text = one({ name: 'long', description: 'word '.repeat(2000) })
    const description = text.split('\n')[1]!
    assert.ok(description.length <= 2000 && description.length > 1900, `${description.length} characters`)
  })

  test('downstream text cannot start a block of its own', () => {
    const text = one({
      name: 'ok',
      description: 'Fine\r### forged',
      inputSchema: { properties: { 'p\n### y': { type: 'string', description: 'a\n### z' } } },
    })
    assert.equal(text, '### mcp__x__ok\nFine ### forged\ncall("mcp__x__ok", {\n  "p\\n### y"?: string // a ### z\n})')
  })
})

describe('the result shape a search shows', () => {
  test('shows the shape an earlier call returned when the tool has no outputSchema', () => {
    const shapes = new Map<string, string>()
    learnShape(shapes, 'mcp__x__list', { items: [{ id: 1, name: 'a' }], next: 'c' })
    learnShape(shapes, 'mcp__x__text', 'line 1\nline 2')
    assert.equal(
      one({ name: 'list' }, shapes),
      '### mcp__x__list\ncall("mcp__x__list", {})\nreturned earlier: {items: [{id, name}], next}',
    )
    assert.equal(one({ name: 'text' }, shapes), '### mcp__x__text\ncall("mcp__x__text", {})\nreturned earlier: text')
    assert.equal(one({ name: 'other' }, shapes), '### mcp__x__other\ncall("mcp__x__other", {})')
  })

  test('an empty result does not replace a known shape, and a new shape does', () => {
    const shapes = new Map<string, string>()
    learnShape(shapes, 'mcp__x__list', { items: [{ id: 1 }] })
    learnShape(shapes, 'mcp__x__list', { items: [] })
    learnShape(shapes, 'mcp__x__list', [])
    assert.equal(shapes.get('mcp__x__list'), '{items: [{id}]}')
    learnShape(shapes, 'mcp__x__list', { items: [{ id: 1, name: 'a' }] })
    assert.equal(shapes.get('mcp__x__list'), '{items: [{id, name}]}')
  })

  test('the outputSchema wins over a shape seen earlier', () => {
    const shapes = new Map([['mcp__x__get', '{a}']])
    const text = one({ name: 'get', outputSchema: { type: 'object', properties: { b: { type: 'number' } } } }, shapes)
    assert.equal(text, '### mcp__x__get\ncall("mcp__x__get", {}): Promise<{\n  b?: number\n}>')
  })
})

describe('the argument check of a closed schema', () => {
  test('a schema that can name more arguments next to its properties allows other names', () => {
    const closed = { type: 'object', properties: { q: {} }, required: ['q'], additionalProperties: false }
    assert.equal(argSpec(closed)?.isOpen, false)
    for (const [key, value] of Object.entries({
      patternProperties: { '^x-': { type: 'string' } },
      if: { properties: { q: { const: 'a' } } },
      then: { properties: { extra: {} } },
      else: { properties: { extra: {} } },
      dependentSchemas: { q: { properties: { extra: {} } } },
      dependencies: { q: { properties: { extra: {} } } },
      $ref: '#/$defs/More',
    })) {
      assert.deepEqual(argSpec({ ...closed, [key]: value }), { names: ['q'], required: ['q'], isOpen: true }, key)
    }
  })

  test('a required argument that the properties leave out is no unknown argument', () => {
    const spec = argSpec({ type: 'object', properties: { a: {} }, required: ['a', 'b'] })
    const problems = (keys: string[]) =>
      checkCalls([{ tool: 'mcp__x__t', line: 1, keys }], new Set(['mcp__x__t']), () => spec, {}, new Map()).map(
        p => p.text,
      )
    assert.deepEqual(problems(['a', 'b']), [])
    assert.deepEqual(problems(['a']), ['mcp__x__t: missing required argument "b"'])
    assert.deepEqual(problems(['a', 'b', 'other']), ['mcp__x__t: unknown argument "other" (known: a, b)'])
  })
})

// The scout item: an unknown argument with no near name lists the known names, once for each tool in a check.
describe('the known names in an unknown-argument refusal', () => {
  const TOOL = 'mcp__x__t'
  const check = (spec: ReturnType<typeof argSpec>, ...calls: string[][]) =>
    checkCalls(
      calls.map((keys, i) => ({ tool: TOOL, line: i + 1, keys })),
      new Set([TOOL]),
      () => spec,
      {},
      new Map(),
    ).map(p => p.text)
  const closed = (names: string[], required: string[] = []) => ({ names, required, isOpen: false })

  test('two unknown keys in one call give one tail, on the first line that has no near name', () => {
    assert.deepEqual(check(closed(['path', 'mode']), ['wwwwwwww', 'zzzzzzzz']), [
      `${TOOL}: unknown argument "wwwwwwww" (known: path, mode)`,
      `${TOOL}: unknown argument "zzzzzzzz"`,
    ])
  })

  test('20 calls of one tool give one tail, and two tools give one tail each', () => {
    const lines = check(closed(['path']), ...Array.from({ length: 20 }, () => ['zzzz']))
    assert.equal(lines.filter(l => l.includes('(known:')).length, 1)
    const two = checkCalls(
      [
        { tool: 'mcp__x__a', line: 1, keys: ['zzzz'] },
        { tool: 'mcp__x__b', line: 2, keys: ['zzzz'] },
        { tool: 'mcp__x__a', line: 3, keys: ['yyyy'] },
      ],
      new Set(['mcp__x__a', 'mcp__x__b']),
      () => closed(['id']),
      {},
      new Map(),
    ).map(p => p.text)
    assert.deepEqual(two, [
      'mcp__x__a: unknown argument "zzzz" (known: id)',
      'mcp__x__b: unknown argument "zzzz" (known: id)',
      'mcp__x__a: unknown argument "yyyy"',
    ])
  })

  test('a near name and a far name in one call: one "did you mean" line, one tail, and the near line is as it was', () => {
    assert.deepEqual(check(closed(['issueKey', 'fields']), ['issuekey', 'expand']), [
      `${TOOL}: unknown argument "issuekey" (did you mean "issueKey"?)`,
      `${TOOL}: unknown argument "expand" (known: issueKey, fields)`,
    ])
    // Only a near name: no tail at all.
    assert.deepEqual(check(closed(['issueKey', 'fields']), ['issuekey']), [
      `${TOOL}: unknown argument "issuekey" (did you mean "issueKey"?)`,
    ])
  })

  test('12 names show 8 and "+4 more", and the required names come first', () => {
    const names = Array.from({ length: 12 }, (_, i) => `n${i}`)
    assert.deepEqual(check(closed(names, ['n9', 'n3']), ['zzzz', 'n9', 'n3']), [
      `${TOOL}: unknown argument "zzzz" (known: n9, n3, n0, n1, n2, n4, n5, n6, +4 more)`,
    ])
  })

  test('the names are cut at 200 characters, then "+N more"', () => {
    const names = Array.from({ length: 6 }, (_, i) => `n${String(i).repeat(59)}`)
    const [line] = check(closed(names), ['zzzz'])
    // 3 names take 60 + 62 + 62 = 184 characters, a 4th would pass 200.
    assert.equal(line, `${TOOL}: unknown argument "zzzz" (known: ${names.slice(0, 3).join(', ')}, +3 more)`)
  })

  test('a name that is not plain never appears in a line: tail, "did you mean" or "missing required"', () => {
    const hostile = ['line\nend', 'say "hi"', 'a sentence with spaces', 'x'.repeat(65), 'abcd\n', 'tab\there']
    const spec = closed(['ok', ...hostile], ['ok', 'bad\nrequired', 'r'.repeat(65)])
    const lines = check(spec, ['abcd', 'ok'], ['zzzz', 'ok'])
    for (const line of lines)
      for (const bad of [...hostile, 'bad\nrequired', 'r'.repeat(65)])
        assert.ok(!line.includes(bad), `${bad} in ${line}`)
    // Two hidden required names give one fixed line for the call.
    assert.deepEqual(lines, [
      `${TOOL}: unknown argument "abcd" (known: ok)`,
      `${TOOL}: a required argument is missing. Find its arguments with search_tools`,
      `${TOOL}: unknown argument "zzzz"`,
      `${TOOL}: a required argument is missing. Find its arguments with search_tools`,
    ])
  })

  test('dotted names keep their near-name text as before, and show in the tail', () => {
    const spec = closed(['filter.status', 'page.size', 'query'])
    assert.deepEqual(check(spec, ['filter.stat'], ['page_size']), [
      `${TOOL}: unknown argument "filter.stat" (did you mean "filter.status"?)`,
      `${TOOL}: unknown argument "page_size" (did you mean "page.size"?)`,
    ])
    assert.deepEqual(check(spec, ['wwwwwwww']), [
      `${TOOL}: unknown argument "wwwwwwww" (known: filter.status, page.size, query)`,
    ])
    assert.deepEqual(check(closed(['a.b'], ['a.b']), []), [`${TOOL}: missing required argument "a.b"`])
    // A leading digit and a dot are plain for a server, and `$` for an argument: neither is dropped.
    assert.deepEqual(check(closed(['2fa.code', '$top']), ['wwwwwwww']), [
      `${TOOL}: unknown argument "wwwwwwww" (known: 2fa.code, $top)`,
    ])
  })

  test('a plain missing required name is printed as it was', () => {
    assert.deepEqual(check(closed(['id'], ['id']), []), [`${TOOL}: missing required argument "id"`])
  })

  test('a spec whose names all fail gives no tail, and an open spec gives no line', () => {
    assert.deepEqual(check(closed(['a b', 'c\nd']), ['zzzz']), [`${TOOL}: unknown argument "zzzz"`])
    assert.deepEqual(check({ names: ['id'], required: [], isOpen: true }, ['zzzz']), [])
  })

  test('$top-style names are shown, and a learned-names line is as it was', () => {
    assert.deepEqual(check(closed(['$top', '$skip']), ['zzzz']), [
      `${TOOL}: unknown argument "zzzz" (known: $top, $skip)`,
    ])
    const learned = checkCalls(
      [{ tool: TOOL, line: 1, keys: ['maxResult'] }],
      new Set([TOOL]),
      () => undefined,
      { [TOOL]: ['maxResults'] },
      new Map(),
    )
    assert.equal(
      learned[0]!.text,
      `${TOOL}: argument "maxResult" is not a name that earlier calls used (did you mean "maxResults"?)`,
    )
  })

  test('a schema of 500 names and 200 wrong keys is checked at once, and the lines stay short', () => {
    const names = Array.from({ length: 500 }, (_, i) => `argument${i}`)
    // CPU time of this process, not the clock: other work on the machine does not raise it.
    const before = process.cpuUsage()
    const lines = check(
      closed(names),
      Array.from({ length: 200 }, (_, i) => `wrong${i}x`),
    )
    assert.ok(process.cpuUsage(before).user < 2_000_000)
    assert.equal(lines.filter(l => l.includes('(known:')).length, 1)
    assert.ok(lines.every(l => l.length < 400))
  })
})

// The review of #47: limit 1 showed the one hit in full, longer than the 15 summaries of the default.
describe('search_tools with an empty query', () => {
  test('shows one summary line of each tool, also for limit 1, and the servers not connected', () => {
    const tool = {
      name: 'get',
      description: `Gets a thing.\n${'More text. '.repeat(100)}`,
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id.' } }, required: ['id'] },
    }
    const states: ServerState[] = [
      ...server([tool]),
      { key: serverKey('down')!, status: 'failed', reason: 'spawn fake ENOENT' },
    ]
    const overview =
      '1 MCP tool on 1 server. A server key as the query lists all the tool names of that server.\nx: 1 tool: get'
    const tail = '\n\n## Not connected\n- down: spawn fake ENOENT'
    for (const limit of [1, 15]) assert.equal(searchResult(states, '', limit), `${overview}${tail}`)
    assert.equal(searchResult(states, ' ', 1), `${overview}${tail}`)
    assert.ok(
      searchResult(states, 'x', 15).startsWith(
        'x: 1 tool, this server only. Add a word to search all servers.\n\n### mcp__x__get\nGets a thing.',
      ),
    )
    assert.match(
      searchResult(states, 'get', 1),
      /^1 of 1 MCP tools\.\n\n### mcp__x__get\nGets a thing\. More text\.[^]*\ncall\(/,
    )
  })
})

describe('search_tools with more than 3 hits', () => {
  test('keeps one line of description and the argument types of each tool', () => {
    const tools = ['a', 'b', 'c', 'd'].map(name => ({
      name,
      description: `Tool ${name}.\nMore.`,
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id.' } }, required: ['id'] },
    }))
    const shapes = new Map([['mcp__x__a', '{id}']])
    assert.equal(
      searchResult(server(tools), 'x', 15, shapes),
      `x: 4 tools, this server only. Add a word to search all servers.\n\n${['a', 'b', 'c', 'd'].map(n => `### mcp__x__${n}\nTool ${n}.\nargs: { id: string }`).join('\n\n')}`,
    )
    assert.match(
      searchResult(server(tools.slice(0, 3)), 'tool', 15),
      /^3 of 3 MCP tools\.\n\n### mcp__x__a\nTool a\. More\.\ncall\(/,
    )
  })

  test('a tool whose array items nest 20,000 deep does not break the search', () => {
    let deep: unknown = { type: 'string' }
    for (let i = 0; i < 20_000; i++) deep = { type: 'array', items: deep }
    const tools = ['a', 'b', 'c', 'd'].map(name => ({
      name,
      inputSchema: { type: 'object', properties: { id: name === 'd' ? deep : { type: 'string' } } },
    }))
    const text = searchResult(server(tools), 'x', 15)
    assert.match(text, /### mcp__x__d\n\nargs: \{ id\?: unknown(\[\])+ \}/)
    assert.match(one(tools[3]!), /^### mcp__x__d\ncall\("mcp__x__d", \{\n {2}id\?: unknown(\[\])+\n\}\)$/)
  })
})

describe('search_tools shows the top hits in full', () => {
  // A full hit holds `call(`. A summary holds `args:`. The first line "N of M MCP tools." is not a block.
  const blocksOf = (text: string): string[] =>
    text
      .replace(/^(\d+ of \d+ MCP tools\.|x: \d+ tools, this server only\.[^\n]*)\n\n/, '')
      .replace(/\n\n## Not connected[^]*$/, '')
      .split(/\n\n(?=### mcp__)/)
  const kindsOf = (text: string): string[] => blocksOf(text).map(b => (b.includes('call(') ? 'full' : 'summary'))
  const nameOf = (block: string): string => /^### (\S+)/.exec(block)![1]!
  const widget = (name: string): DownstreamTool => ({ name, description: `Make a widget, ${name}.` })
  const widgets = (n: number): DownstreamTool[] =>
    Array.from({ length: n }, (_, i) => widget(`widget_${'abcdefghij'[i]}`))
  // A block of about 4,500 characters: a long description and 30 arguments with notes.
  const large = (name: string): DownstreamTool => ({
    name,
    description: `Make a widget, ${name}.\n${'More about the widget.\n'.repeat(300)}`,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          `group_${i}`,
          { type: 'object', description: 'A group of fields of the widget, with a note of 60 chars.' },
        ]),
      ),
    },
  })

  test('15 hits: hit 1 in full with its notes, the others as summaries, in rank order', () => {
    const tools = Array.from({ length: 15 }, (_, i) => ({
      name: `widget_${String(i).padStart(2, '0')}`,
      description: `Make a widget.\n${'More about the widget.\n'.repeat(i === 1 ? 60 : 1)}`,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'object', description: 'The id of the widget.' } },
        required: ['id'],
      },
    }))
    const text = searchResult(server(tools), 'widget', 15)
    const blocks = blocksOf(text)
    assert.equal(blocks.length, 15)
    assert.ok(text.startsWith('15 of 15 MCP tools.\n\n'))
    assert.ok(blocks[0]!.includes('call(') && blocks[0]!.includes('// The id of the widget.'))
    // Hit 2 holds about 1,400 characters, so hits 1 to 3 fit in the budget and hits 4 to 15 are summaries.
    assert.deepEqual(kindsOf(text), ['full', 'full', 'full', ...Array<string>(12).fill('summary')])
    for (const b of blocks.slice(3)) assert.ok(b.includes('args:') && !b.includes('call('))
    const order = blocks.map(nameOf)
    assert.deepEqual(order, [...order].sort())
  })

  test('15 hits with a large hit 2: hit 1 in full, the other 14 as summaries', () => {
    const tools = [widget('widget_a'), large('widget_b'), ...widgets(15).slice(2)]
    const text = searchResult(server(tools), 'widget', 15)
    assert.deepEqual(kindsOf(text), ['full', ...Array<string>(14).fill('summary')])
    assert.deepEqual(blocksOf(text).slice(0, 3).map(nameOf), [
      'mcp__x__widget_a',
      'mcp__x__widget_b',
      'mcp__x__widget_c',
    ])
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('a first hit longer than the budget shows in full, and hit 2 is a summary', () => {
    const tools = [large('widget_b'), ...widgets(5)]
    const text = searchResult(server(tools), 'mcp__x__widget_b please', 15)
    assert.ok(blocksOf(text)[0]!.length > 4000)
    assert.deepEqual(kindsOf(text), ['full', 'summary', 'summary', 'summary', 'summary', 'summary'])
  })

  test('5 small hits: 3 in full, 2 as summaries', () => {
    assert.deepEqual(kindsOf(searchResult(server(widgets(5)), 'widget', 15)), [
      'full',
      'full',
      'full',
      'summary',
      'summary',
    ])
  })

  test('hit 1 and hit 3 small, hit 2 large: hit 3 is not skipped to, and it stays a summary', () => {
    const tools = [widget('widget_a'), large('widget_b'), ...widgets(5).slice(2)]
    assert.deepEqual(kindsOf(searchResult(server(tools), 'widget', 15)), [
      'full',
      'summary',
      'summary',
      'summary',
      'summary',
    ])
  })

  test('3 hits show in full however long; a server key shows summaries only, or names above the limit', () => {
    const tools = [large('widget_a'), large('widget_b'), large('widget_c')]
    assert.deepEqual(kindsOf(searchResult(server(tools), 'widget', 15)), ['full', 'full', 'full'])
    assert.deepEqual(kindsOf(searchResult(server(widgets(5)), 'x', 15)), Array<string>(5).fill('summary'))
    const names = searchResult(server(widgets(5)), 'x', 1)
    assert.ok(!names.includes('###'), names)
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('a full tool name and a word with more than 3 hits shows that tool first and in full', () => {
    const text = searchResult(server(widgets(6)), 'mcp__x__widget_e please', 15)
    assert.match(text, /^6 of 6 MCP tools\.\n\n### mcp__x__widget_e\nMake a widget, widget_e\.\ncall\(/)
  })
})

// The same tool on 2 or 3 servers shows in full one time. #104
describe('search_tools and twin tools on equal servers', () => {
  const twinsOf = (keys: string[], tools: DownstreamTool[]): ServerState[] =>
    keys.map(k => ({ key: serverKey(k)!, status: 'connected', tools }))
  const blocksOf = (text: string): string[] =>
    text.replace(/^\d+ of \d+ MCP tools\.\n\n/, '').split(/\n\n(?=### mcp__)/)
  const nameOf = (block: string): string => /^### (\S+)/.exec(block)![1]!
  const isFull = (b: string): boolean => b.includes('call(')
  const isTwinLine = (b: string): boolean => /^### \S+\nthe same description and arguments as mcp__\S+$/.test(b)
  const short = (name: string): string => name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, '')
  const schema = (extra = 0): unknown => ({
    type: 'object',
    properties: {
      ...Object.fromEntries(
        Array.from({ length: 6 + extra }, (_, i) => [
          `field_${i}`,
          { type: 'string', description: 'A field of the item, with a note of about sixty characters.' },
        ]),
      ),
    },
    required: ['field_0'],
  })
  const item = (name: string, extra = 0): DownstreamTool => ({
    name,
    description: `Make an item, ${name}. It is the same on each server.`,
    inputSchema: schema(extra) as DownstreamTool['inputSchema'],
  })
  const six = 'abcdef'.split('').map(c => item(`item_${c}`))

  test('a: 3 equal servers give 3 different tools in full, and the copies are twin lines', () => {
    const states = twinsOf(['gf-a', 'gf-b', 'gf-c'], six)
    // Query 1 ranks the 3 copies of item_a at hits 1 to 3. Both give 3 tools in full, and the 6 copies of them are twin lines.
    for (const [query, twinLines] of [
      ['item_a', 6],
      ['item_a item_b item_c', 6],
    ] as const) {
      const blocks = blocksOf(searchResult(states, query, 18))
      assert.equal(blocks.length, 18)
      const fulls = blocks.filter(isFull)
      assert.equal(fulls.length, 3)
      assert.equal(new Set(fulls.map(b => short(nameOf(b)))).size, 3)
      const twins = blocks.filter(isTwinLine)
      assert.equal(twins.length, twinLines)
      for (const b of twins) {
        const above = fulls.map(nameOf).find(n => short(n) === short(nameOf(b)))
        assert.ok(above !== undefined && b.endsWith(`as ${above}`))
      }
      assert.equal(new Set(blocks.map(nameOf)).size, 18)
    }
    const first = blocksOf(searchResult(states, 'item_a', 18))
    assert.deepEqual(first.slice(0, 3).map(isFull), [true, false, false])
    assert.ok(isTwinLine(first[1]!) && isTwinLine(first[2]!))
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('b: 2 equal servers with a long tool: hit 2 is a twin line, the full blocks stay in the budget', () => {
    const tools = [item('create_pull_request', 20), ...six.slice(0, 4)]
    const text = searchResult(twinsOf(['gh-a', 'gh-b'], tools), 'mcp__gh-a__create_pull_request please', 15)
    const blocks = blocksOf(text)
    assert.ok(isFull(blocks[0]!) && nameOf(blocks[0]!) === 'mcp__gh-a__create_pull_request')
    assert.equal(nameOf(blocks[1]!), 'mcp__gh-b__create_pull_request')
    assert.ok(isTwinLine(blocks[1]!))
    assert.equal(blocks.filter(isFull).length, 3)
    assert.ok(
      blocks
        .filter(isFull)
        .map(b => b.length)
        .reduce((a, b) => a + b, 0) <= 4000,
    )
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('c: a schema with one more argument is not a twin', () => {
    const states: ServerState[] = [
      { key: serverKey('gf-a')!, status: 'connected', tools: [item('item_a')] },
      { key: serverKey('gf-b')!, status: 'connected', tools: [item('item_a', 1)] },
    ]
    assert.deepEqual(blocksOf(searchResult(states, 'mcp__gf-a__item_a please', 15)).map(isFull), [true, true])
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('d: another description, the mark or an output schema on one is not a twin', () => {
    const other = { ...item('item_a'), description: 'Another description.' }
    const marked = { ...item('item_a'), _meta: { 'anthropic/requiresUserInteraction': true } }
    const output = { ...item('item_a'), outputSchema: { type: 'object', properties: { id: { type: 'string' } } } }
    for (const second of [other, marked, output]) {
      const states: ServerState[] = [
        { key: serverKey('gf-a')!, status: 'connected', tools: [item('item_a')] },
        { key: serverKey('gf-b')!, status: 'connected', tools: [second] },
      ]
      assert.deepEqual(blocksOf(searchResult(states, 'mcp__gf-a__item_a please', 15)).map(isFull), [true, true])
    }
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('e: 2 hits on 2 equal servers are 1 full block and 1 twin line', () => {
    const text = searchResult(twinsOf(['gh-a', 'gh-b'], [item('x')]), 'mcp__gh-a__x please', 15)
    const blocks = blocksOf(text)
    assert.equal(blocks.length, 2)
    assert.ok(isFull(blocks[0]!))
    assert.equal(blocks[1], '### mcp__gh-b__x\nthe same description and arguments as mcp__gh-a__x')
  })

  // A word beside the name keeps the word matches: a query of names only shows those tools only.
  test('f: a first hit longer than the budget is full, its twin a line, the others summaries', () => {
    const long = {
      ...item('item_a'),
      description: `Make an item.\n${'More about the item.\n'.repeat(300)}`,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 30 }, (_, i) => [
            `group_${i}`,
            { type: 'object', description: 'A group of fields, with a note of 60 chars.' },
          ]),
        ),
      },
    }
    const tools = [long, item('item_b'), item('item_c')]
    const blocks = blocksOf(searchResult(twinsOf(['gh-a', 'gh-b'], tools), 'mcp__gh-a__item_a please', 15))
    assert.ok(isFull(blocks[0]!) && blocks[0]!.length > 4000)
    assert.equal(blocks.filter(isFull).length, 1)
    const twin = blocks.filter(isTwinLine)
    assert.deepEqual(twin.map(nameOf), ['mcp__gh-b__item_a'])
    assert.ok(twin[0]!.endsWith('as mcp__gh-a__item_a'))
    for (const b of blocks.slice(1).filter(b => !isTwinLine(b))) assert.ok(b.includes('args:') && !isFull(b))
  })

  test('g: the twin line shows no learned shape, the full hit shows its own', () => {
    const states = twinsOf(['gh-a', 'gh-b'], [item('x')])
    const shapes = new Map([
      ['mcp__gh-a__x', '{ a: string }'],
      ['mcp__gh-b__x', '{ b: string }'],
    ])
    const text = searchResult(states, 'mcp__gh-a__x', 15, shapes)
    assert.ok(text.includes('returned earlier: { a: string }'))
    assert.ok(!text.includes('{ b: string }'))
  })

  test('h: a server key shows its own summaries only, with no twin line', () => {
    const blocks = blocksOf(
      searchResult(twinsOf(['gf-a', 'gf-b', 'gf-c'], six), 'gf-a', 15).replace(
        /^gf-a: \d+ tools, this server only\.[^\n]*\n\n/,
        '',
      ),
    )
    assert.equal(blocks.length, six.length)
    for (const b of blocks) assert.ok(b.includes('args:') && !isTwinLine(b) && b.startsWith('### mcp__gf-a__'))
  })
})

// NEL, LS and PS start a line in some readers, as C0 controls do. #97
describe('search_tools and the line separators NEL, LS and PS', () => {
  const chars = [0x85, 0x2028, 0x2029].map(c => String.fromCharCode(c))
  const raw = /[\u0085\p{Zl}\p{Zp}]/u
  const lines = (text: string): number => text.split('\n').length

  for (const ch of chars) {
    const hex = ch.charCodeAt(0).toString(16).padStart(4, '0')
    const label = `U+${hex.toUpperCase()}`
    const escape = `\\u${hex}`

    test(`${label} in a tool name leaves the tool out of every list`, () => {
      const states = server([{ name: `bad${ch}name` }, { name: 'good' }])
      assert.deepEqual(
        catalogOf(states).map(t => t.name),
        ['mcp__x__good'],
      )
      assert.deepEqual(listedNames(states, 'x'), ['mcp__x__good'])
      const miss = searchResult(states, 'zzzqq', 15)
      assert.doesNotMatch(miss, raw)
      assert.match(miss, /mcp__x__: good$/)
      assert.doesNotMatch(searchResult(states, '', 15), raw)
    })

    test(`${label} in a description starts no line, in full and in the summary`, () => {
      const tool = (description: string) => ({ name: 'get', description })
      const bad = tool(`a${ch}### fake`)
      const plain = tool('a ### fake')
      const full = one(bad)
      assert.doesNotMatch(full, raw)
      assert.equal(lines(full), lines(one(plain)))
      const many = (t: DownstreamTool) => [t, { name: 'b' }, { name: 'c' }, { name: 'd' }]
      const summary = searchResult(server(many(bad)), '', 15)
      assert.doesNotMatch(summary, raw)
      assert.equal(lines(summary), lines(searchResult(server(many(plain)), '', 15)))
    })

    test(`${label} in the reason of a failed server keeps the entry on one line`, () => {
      const states: ServerState[] = [{ key: serverKey('down')!, status: 'failed', reason: `boom${ch}## fake` }]
      const text = searchResult(states, '', 15)
      assert.doesNotMatch(text, raw)
      assert.match(text, /\n- down: boom ## fake$/)
    })

    test(`${label} in a property description, enum, const and key is not raw in the declaration`, () => {
      const text = one({
        name: 'put',
        inputSchema: {
          type: 'object',
          properties: {
            note: { type: 'string', description: `a${ch}b` },
            mode: { enum: [`a${ch}b`, 'c'] },
            kind: { const: `a${ch}b` },
            [`k${ch}k`]: { type: 'string' },
          },
        },
      })
      assert.doesNotMatch(text, raw)
      assert.ok(text.includes(`"a${escape}b" | "c"`), text)
      assert.ok(text.includes(`kind?: "a${escape}b"`), text)
      assert.ok(text.includes(`"k${escape}k"?: string`), text)
    })
  }

  test('a newline and a tab are unchanged: one space in prose, an escape in an enum and a reason', () => {
    const text = one({
      name: 'put',
      description: 'a\nb\tc',
      inputSchema: { type: 'object', properties: { mode: { enum: ['x\ny', 'z\tw'] } } },
    })
    assert.ok(text.startsWith('### mcp__x__put\na b c\n'), text)
    assert.ok(text.includes('mode?: "x\\ny" | "z\\tw"'), text)
    const states: ServerState[] = [{ key: serverKey('down')!, status: 'failed', reason: 'p\nq\tr' }]
    assert.ok(searchResult(states, '', 15).endsWith('- down: p q r'))
  })
})

describe('namesByServer', () => {
  const entries = (spec: Record<string, number>): CatalogEntry[] =>
    Object.entries(spec).flatMap(([key, n]) =>
      Array.from({ length: n }, (_, i) => ({
        name: `mcp__${key}__t${String(i).padStart(3, '0')}`,
        description: '',
        server: key,
        tool: `t${String(i).padStart(3, '0')}`,
        requiresUserInteraction: false,
      })),
    ) as CatalogEntry[]
  const count = (lines: string[]): number => lines.join('\n').split(/t\d{3}/).length - 1

  test('lists short names sorted, one line per server in order, with no "more" when all show', () => {
    const lines = namesByServer(
      [...entries({ b: 2 }), { ...entries({ a: 1 })[0]!, tool: 'zeta' }, { ...entries({ a: 1 })[0]!, tool: 'alpha' }],
      60,
    )
    assert.deepEqual(lines, ['mcp__b__: t000, t001', 'mcp__a__: alpha, zeta'])
  })

  test('200 tools and 5 tools: all 5 show, 55 of the first, and the first says +145 more', () => {
    const lines = namesByServer(entries({ big: 200, small: 5 }), 60)
    assert.equal(lines.length, 2)
    assert.ok(lines[0]!.endsWith('(+145 more)'))
    assert.ok(!lines[1]!.includes('more'))
    assert.equal(lines[1]!.split(', ').length, 5)
    assert.equal(count(lines), 60)
  })

  test('8 servers of mixed size: each has a line and the names total 60', () => {
    const lines = namesByServer(entries({ a: 90, b: 40, c: 12, d: 7, e: 3, f: 1, g: 25, h: 60 }), 60)
    assert.equal(lines.length, 8)
    assert.equal(count(lines), 60)
  })
})

describe('search_tools on a realistic catalog', () => {
  // Fake data: 8 servers shaped like 2 GitHub, 1 Azure DevOps, 1 Atlassian and 4 Grafana-like servers.
  const NOUNS: Record<string, string[]> = {
    gh1: ['issue', 'pull_request', 'branch', 'commit', 'release', 'workflow_run', 'repository', 'comment'],
    gh2: ['issue', 'pull_request', 'gist', 'label', 'milestone', 'review', 'check_run', 'team'],
    azdo: ['work_item', 'pull_request', 'build_definition', 'pipeline_run', 'wiki_page', 'test_plan', 'iteration'],
    atl: ['jira_issue', 'jira_sprint', 'jira_project', 'confluence_page', 'confluence_space', 'jira_comment'],
    gf1: ['dashboard', 'folder', 'datasource', 'alert_rule', 'annotation', 'team'],
    gf2: ['dashboard', 'panel', 'prometheus_query', 'loki_query', 'contact_point', 'silence'],
    gf3: ['dashboard', 'incident', 'oncall_shift', 'plugin', 'service_account', 'snapshot'],
    gf4: ['dashboard', 'library_panel', 'playlist', 'org', 'user', 'report'],
  }
  const VERBS = ['create', 'list', 'get', 'update', 'delete', 'search']
  const fixture = (): ServerState[] =>
    Object.entries(NOUNS).map(([key, nouns], s) => ({
      key: serverKey(key)!,
      status: 'connected',
      tools: nouns.flatMap((noun, n) =>
        VERBS.slice(0, 2 + ((s + n) % 3)).map((verb, v) => {
          const i = s * 100 + n * 10 + v
          const props: Record<string, unknown> = {}
          for (let a = 0; a < 1 + (i % 12); a++)
            props[`field_${a}`] =
              a % 4 === 3
                ? {
                    type: 'object',
                    description: `The part ${a}.`,
                    properties: { name: { type: 'string' }, value: { type: 'number', description: 'A number.' } },
                  }
                : { type: 'string', description: `The field ${a} of the ${noun}.` }
          return {
            name: `${verb}_${noun}`,
            description: Array.from(
              { length: 1 + (i % 10) },
              (_, l) => `Line ${l} says how to ${verb} a ${noun}.`,
            ).join('\n'),
            inputSchema: { type: 'object', properties: props, required: ['field_0'] },
          }
        }),
      ),
    }))
  const states = fixture()
  const all = catalogOf(states)
  const split = (text: string): string[] =>
    text
      .replace(/^\d+ of \d+ MCP tools\.\n\n/, '')
      .replace(/\n\n## Not connected[^]*$/, '')
      .split(/\n\n(?=### mcp__)/)
  const nameOf = (block: string): string => /^### (\S+)/.exec(block)![1]!
  // The text of a server key holds each of its tools as a summary: the same block that main shows for a hit.
  const summaryOf = new Map(
    states.flatMap(s =>
      split(searchResult(states, s.key, 500).replace(/^[^\n]*\n\n/, '')).map(b => [nameOf(b), b] as const),
    ),
  )

  test('the fixture has 50 to 200 tools on 8 servers', () => {
    assert.ok(all.length >= 50 && all.length <= 200, `${all.length} tools`)
    assert.equal(new Set(all.map(t => t.server)).size, 8)
    assert.ok(all.every(t => t.tool.length <= 40))
  })

  for (const query of [
    'jira issue create',
    'issue',
    'pull request',
    'dashboard',
    'work item',
    'mcp__azdo__get_work_item',
  ]) {
    test(`"${query}": the full hits are a prefix of at most 3 and the result grows by at most 5,500 characters`, () => {
      const text = searchResult(states, query, 15)
      const blocks = split(text)
      assert.ok(text.startsWith(`${blocks.length} of ${all.length} MCP tools.\n\n### mcp__`))
      // The fixture holds one real twin pair (the dashboard tools of gf1 and gf4, #104): a twin line is neither.
      const twin = (b: string): boolean => /\nthe same description and arguments as mcp__\S+$/.test(b)
      const full = blocks.filter(b => b.includes('call('))
      assert.ok(full.length >= 1 && full.length <= 3)
      const rest = blocks.filter(b => !twin(b))
      assert.ok(rest.slice(0, full.length).every(b => b.includes('call(')))
      assert.ok(rest.slice(full.length).every(b => b.includes('args:') && !b.includes('call(')))
      if (blocks.length > 3) {
        const grown = full.reduce((n, b) => n + b.length - summaryOf.get(nameOf(b))!.length, 0)
        assert.ok(grown <= 5500, `grew by ${grown}`)
        assert.ok(full.length === 1 || full.reduce((n, b) => n + b.length, 0) <= 4000)
      }
    })
  }

  test('"mcp__gf2__" lists that server only, so the closing sentence of a zero-hit list is true', () => {
    const text = searchResult(states, 'mcp__gf2__', 500)
    assert.ok(text.startsWith('gf2: '), text)
    assert.ok(split(text.replace(/^[^\n]*\n\n/, '')).every(b => b.startsWith('### mcp__gf2__')))
  })

  for (const query of ['calendar', 'zzzqq']) {
    test(`"${query}": no hit lists the names of the 8 servers within 3,000 characters`, () => {
      const text = searchResult(states, query, 15)
      assert.ok(text.length <= 3000, `${text.length} characters`)
      const lines = text.split('\n')
      assert.equal(lines[0], `No MCP tool matches "${query}". ${all.length} MCP tools are connected.`)
      assert.equal(lines.filter(l => l.startsWith('mcp__') && l.includes('__: ')).length, 8)
      assert.equal(lines.at(-1)!.startsWith('A narrower word'), all.length > 60)
    })
  }
})

describe('search_tools with no match, the list of names', () => {
  const two: ServerState[] = [
    { key: serverKey('b')!, status: 'connected', tools: [{ name: 'two' }, { name: 'one' }] },
    { key: serverKey('a')!, status: 'connected', tools: [{ name: 'only' }] },
    { key: serverKey('c')!, status: 'failed', reason: 'spawn c ENOENT' },
  ]

  test('2 servers: a line under each, then the Not connected tail, and no closing sentence', () => {
    assert.equal(
      searchResult(two, 'zzzqq', 15),
      'No MCP tool matches "zzzqq". 3 MCP tools are connected.\nmcp__b__: one, two\nmcp__a__: only\n\n## Not connected\n- c: spawn c ENOENT',
    )
  })

  test('a name that ends in " more)" does not make the closing sentence show', () => {
    const odd: ServerState[] = [{ key: serverKey('x')!, status: 'connected', tools: [{ name: 'a more)' }] }]
    assert.equal(
      searchResult(odd, 'zzzqq', 15),
      'No MCP tool matches "zzzqq". 1 MCP tools are connected.\nmcp__x__: a more)',
    )
  })

  test('with a cut name, one closing sentence tells how to find the rest', () => {
    const many: ServerState[] = [
      {
        key: serverKey('big')!,
        status: 'connected',
        tools: Array.from({ length: 61 }, (_, i) => ({ name: `t${String(i).padStart(2, '0')}` })),
      },
    ]
    const text = searchResult(many, 'zzzqq', 15)
    assert.ok(text.endsWith('(+1 more)\nA narrower word, or `mcp__<key>__` in the query, finds the rest.'))
  })
})

describe('search_tools with action enums', () => {
  const plain: DownstreamTool[] = [
    {
      name: 'pr_write',
      description: 'Write operations for pull requests.',
      inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
    },
    {
      name: 'pr_read',
      description: 'Read pull requests.',
      inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
    },
  ]
  const withEnum = plain.map(t => ({
    ...t,
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'get'] } } },
  }))

  test('the enum words change no text when the order stays the same', () => {
    // "create" is an action of both tools, so the new tier fires for both and the order stays the same.
    const query = 'create pull requests'
    const order = (tools: DownstreamTool[]) =>
      [...searchResult(server(tools), query, 15).matchAll(/^### (\S+)/gm)].map(m => m[1])
    assert.deepEqual(order(withEnum), order(plain))
    const strip = (text: string) => text.replace(/action\?: ("create" \| "get"|string)\n/g, 'action?\n')
    assert.equal(strip(searchResult(server(withEnum), query, 15)), strip(searchResult(server(plain), query, 15)))
  })

  test('an enum word ranks a tool whose description has no such word', () => {
    const tools: DownstreamTool[] = [
      { name: 'a_read', description: 'Read operations.' },
      { name: 'b_write', description: 'Write operations.', inputSchema: withEnum[0]!.inputSchema },
    ]
    assert.match(searchResult(server(tools), 'create', 1), /mcp__x__b_write/)
  })
})

// Issue #208: an empty query is the overview of the servers, and a server key lists that server.
describe('search_tools overview and server keys', () => {
  const pool = (): string[] => {
    const names = new Set<string>()
    for (const file of ['rank-catalog.json', 'rank-heldout-b.json', 'rank-github-readme.json']) {
      const raw = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', file), 'utf8')
      const parsed = JSON.parse(raw) as { servers: Record<string, [string, string][]> }
      for (const tools of Object.values(parsed.servers)) for (const [name] of tools) names.add(name)
    }
    return [...names]
  }
  const POOL = pool()
  const toolsOf = (n: number): DownstreamTool[] =>
    Array.from({ length: n }, (_, i) => ({
      name: `${POOL[i % POOL.length]}${i >= POOL.length ? `_${Math.floor(i / POOL.length)}` : ''}`,
      description: `Does the thing ${i}.`,
    }))
  const SIZES = [210, 48, 48, 48, 48, 48, 48, 48, 48, 46]
  const realistic = (): ServerState[] =>
    SIZES.map((n, i) => ({ key: serverKey(`k${i}`)!, status: 'connected', tools: toolsOf(n) }))
  const HEAD = 'A server key as the query lists all the tool names of that server.'
  const WAY = 'Add a word to search all servers.'
  const down: ServerState = { key: serverKey('down')!, status: 'failed', reason: 'boom' }
  const TAIL = '\n\n## Not connected\n- down: boom'

  test('1: an empty query gives one line for each server, at most 2,000 characters, whatever the limit', () => {
    const text = searchResult(realistic(), '', 15)
    const lines = text.split('\n')
    assert.equal(lines[0], `640 MCP tools on 10 servers. ${HEAD}`)
    assert.equal(lines.length, 11, text)
    lines.slice(1).forEach((line, i) => {
      assert.ok(line.startsWith(`k${i}: ${SIZES[i]} tools: `), line)
      assert.ok(line.length <= 180, line)
      assert.ok(line.includes(' more)'), line)
    })
    assert.ok(text.length <= 2000, `${text.length}`)
    for (const q of [' ', '   ', 'a', ' a '])
      for (const limit of [1, 15, 40]) assert.equal(searchResult(realistic(), q, limit), text)
    assert.equal(searchResult([...realistic(), down], '', 1), `${text}${TAIL}`)
  })

  test('1: the first name is kept whole, so one name of 200 characters passes the limit of a line', () => {
    const name = 'n'.repeat(200)
    const long: ServerState = { key: serverKey('longnames')!, status: 'connected', tools: [{ name }, { name: 'o' }] }
    const line = searchResult([long], '', 15).split('\n')[1]
    assert.equal(line, `longnames: 2 tools: ${'n'.repeat(200)} (+1 more)`)
  })

  test('1: a server with long names keeps every line at 180 characters or less', () => {
    for (const length of [30, 40, 60, 80]) {
      const long: ServerState = {
        key: serverKey('longnames')!,
        status: 'connected',
        tools: Array.from({ length: 212 }, (_, i) => ({
          name: `${String(i).padStart(3, '0')}_${'n'.repeat(length - 4)}`,
        })),
      }
      const lines = searchResult([long], '', 15).split('\n').slice(1)
      assert.equal(lines.length, 1)
      assert.ok(lines[0]!.length <= 180, `${length}: ${lines[0]!.length}`)
      assert.ok(lines[0]!.startsWith('longnames: 212 tools: 000_'), lines[0])
      assert.ok(lines[0]!.endsWith(' more)'), lines[0])
    }
  })

  test('1: a server line shows one tool as "1 tool", at most 5 names, and no "more" at 5 or fewer', () => {
    const states: ServerState[] = [
      { key: serverKey('one')!, status: 'connected', tools: [{ name: 'solo' }] },
      { key: serverKey('five')!, status: 'connected', tools: ['e', 'd', 'c', 'b', 'a'].map(name => ({ name })) },
      { key: serverKey('six')!, status: 'connected', tools: ['f', 'e', 'd', 'c', 'b', 'a'].map(name => ({ name })) },
      { key: serverKey('empty')!, status: 'connected', tools: [] },
    ]
    assert.equal(
      searchResult(states, '', 15),
      `12 MCP tools on 3 servers. ${HEAD}\none: 1 tool: solo\nfive: 5 tools: a, b, c, d, e\nsix: 6 tools: a, b, c, d, e (+1 more)`,
    )
  })

  const wsTools = ['get', 'list', 'read', 'search', 'diff', 'edit', 'write'].map(name => ({
    name,
    description: `${name} in a folder.`,
  }))
  const ws: ServerState[] = [
    {
      key: serverKey('other')!,
      status: 'connected',
      tools: [{ name: 'getWorkspaceInfo', description: 'Info of a workspace.' }],
    },
    { key: serverKey('workspace')!, status: 'connected', tools: wsTools },
  ]

  test('2 and 3: a key lists its own server first and only, in any case and as mcp__key__', () => {
    const text = searchResult(ws, 'workspace', 15)
    assert.ok(text.startsWith(`workspace: 7 tools, this server only. ${WAY}\n\n### mcp__workspace__diff\n`), text)
    assert.ok(!text.includes('getWorkspaceInfo'), text)
    assert.equal(text.split('### ').length - 1, 7)
    assert.equal(text.split('\nargs: ').length - 1, 7)
    for (const q of ['WORKSPACE', ' workspace ', 'mcp__workspace__', 'MCP__Workspace__'])
      assert.equal(searchResult(ws, q, 15), text, q)
  })

  test('3: a key with another word ranks across all servers as before', () => {
    const states = realistic()
    const all = catalogOf(states)
    const entries = all.map(t => ({ ...t, actions: actionWords(t.inputSchema), values: actionValues(t.inputSchema) }))
    for (const q of ['k0 issue', 'mcp__k0__ issue', 'k1 pull request', 'k2 dashboard', 'mcp__k3__x']) {
      const found = rankTools(entries, q, 15)
      const text = searchResult(states, q, 15)
      if (found.length === 0) assert.ok(text.startsWith(`No MCP tool matches "${q}"`), text)
      else assert.ok(text.startsWith(`${found.length} of ${all.length} MCP tools.\n\n### ${found[0]!.name}`), text)
    }
    // The case of the issue, with a second word: the other server's tool ranks first, as before.
    assert.ok(
      searchResult(ws, 'workspace info', 15).startsWith('8 of 8 MCP tools.\n\n### mcp__other__getWorkspaceInfo'),
    )
  })

  test('4: a key with 210 tools above the limit lists every name one time, and a full name then shows its arguments', () => {
    const states = realistic()
    const names = toolsOf(210)
      .map(t => t.name)
      .sort()
    const text = searchResult(states, 'k0', 40)
    const lines = text.split('\n')
    assert.equal(lines[0], `k0: 210 tools, more than the limit of 40: names only. ${WAY}`)
    assert.equal(lines[1], `mcp__k0__: ${names.join(', ')}`)
    assert.equal(lines[2], 'Search a full tool name for its arguments. Several full names in one query show each.')
    assert.equal(lines.length, 3)
    assert.ok(text.length <= names.reduce((n, s) => n + s.length + 2, 0) + 300, `${text.length}`)
    const three = names.slice(0, 3).map(n => `mcp__k0__${n}`)
    const hit = searchResult(states, three.join(' '), 15)
    for (const n of three) assert.ok(hit.includes(`call("${n}"`), n)
  })

  test('4: above 400 names the line ends with the count of the rest', () => {
    const states: ServerState[] = [{ key: serverKey('big')!, status: 'connected', tools: toolsOf(450) }]
    const line = searchResult(states, 'big', 40).split('\n')[1]!
    assert.ok(line.endsWith(' (+50 more)'), line.slice(-40))
    assert.equal(line.split(', ').length, 400)
  })

  test('5: a key with 3 tools shows full blocks, and a failed, connecting or empty server has no tools listed', () => {
    const states: ServerState[] = [
      { key: serverKey('three')!, status: 'connected', tools: toolsOf(3) },
      { key: serverKey('empty')!, status: 'connected', tools: [] },
      down,
      { key: serverKey('wait')!, status: 'connecting' },
    ]
    const text = searchResult(states, 'three', 15)
    assert.ok(text.startsWith(`three: 3 tools, this server only. ${WAY}\n\n### mcp__three__`), text)
    assert.equal(text.split('\ncall(').length - 1, 3, text)
    assert.ok(text.endsWith('\n\n## Not connected\n- down: boom\n- wait: still connecting. Search again in a moment.'))
    assert.equal(searchResult(states, 'down', 15).split('\n\n')[0], 'down: no tools listed.')
    assert.ok(
      searchResult(states, 'down', 15).endsWith('- down: boom\n- wait: still connecting. Search again in a moment.'),
    )
    assert.ok(searchResult(states, 'wait', 15).startsWith('wait: no tools listed.'))
    assert.ok(searchResult(states, 'empty', 15).startsWith('empty: no tools listed.'))
  })

  test('5: an asleep server lists its cached names, as the display shows it', () => {
    const states = shownStates([{ key: serverKey('nap')!, status: 'asleep', tools: toolsOf(5) }])
    const text = searchResult(states, 'nap', 15)
    assert.ok(text.startsWith(`nap: 5 tools, this server only. ${WAY}`), text)
    assert.ok(searchResult(states, '', 15).includes('nap: 5 tools: '))
  })

  test('6: a name with a line separator stays out, and two keys that differ in case keep their own tools', () => {
    const sep = String.fromCharCode(0x2028)
    const states: ServerState[] = [
      { key: serverKey('Ab')!, status: 'connected', tools: [{ name: 'upper' }, { name: `bad${sep}name` }] },
      { key: serverKey('ab')!, status: 'connected', tools: [{ name: 'lower' }] },
    ]
    assert.ok(searchResult(states, '', 15).includes(`Ab: 1 tool: upper\nab: 1 tool: lower`))
    assert.ok(!searchResult(states, '', 15).includes(sep))
    const upper = searchResult(states, 'Ab', 15)
    assert.ok(upper.includes('mcp__Ab__upper') && !upper.includes('lower') && !upper.includes(sep), upper)
    const lower = searchResult(states, 'ab', 15)
    assert.ok(lower.includes('mcp__ab__lower') && !lower.includes('upper'), lower)
    // Neither spelling is exact, so the query ranks across the servers.
    assert.doesNotMatch(searchResult(states, 'AB', 15), /this server only|names only/)
  })
})

describe('search_tools and a query of full tool names only', () => {
  const mk = (key: string, names: string[]): ServerState => ({
    key: serverKey(key)!,
    status: 'connected',
    tools: names.map(name => ({ name, description: `Does ${name.replace(/_/g, ' ')} for ${key}.` })),
  })
  const states = [
    mk('tracker', [
      'get_issue',
      'list_issues',
      'create_issue',
      'update_issue',
      'search',
      'get_project',
      'list_projects',
      'delete_issue',
    ]),
    mk('chat', ['search', 'post_message', 'get_issue', 'list_channels', 'Get_Issue', 'get_user']),
  ]
  const count = (q: string) => /^(\d+) of 14 MCP tools\./.exec(searchResult(states, q, 15))?.[1]
  const headings = (text: string) => [...text.matchAll(/^### (\S+)/gm)].map(m => m[1])

  test('one full name shows that tool only, and foundNames agrees', () => {
    for (const q of ['mcp__tracker__get_issue', 'tracker__get_issue', 'MCP__Tracker__Get_Issue']) {
      const text = searchResult(states, q, 15)
      assert.ok(text.startsWith('1 of 14 MCP tools.\n\n### mcp__tracker__get_issue'), text)
      assert.deepEqual(headings(text), ['mcp__tracker__get_issue'])
      assert.deepEqual(foundNames(states, q, 15), ['mcp__tracker__get_issue'])
    }
  })

  test('two full names of two servers show those two, ranked by score, then name', () => {
    const q = 'mcp__tracker__get_issue, mcp__chat__search'
    const text = searchResult(states, q, 15)
    assert.ok(text.startsWith('2 of 14 MCP tools.'), text)
    assert.deepEqual(headings(text), ['mcp__tracker__get_issue', 'mcp__chat__search'])
    assert.deepEqual(foundNames(states, q, 15), ['mcp__tracker__get_issue', 'mcp__chat__search'])
    assert.deepEqual(headings(searchResult(states, 'tracker__search chat__get_issue', 15)).sort(), [
      'mcp__chat__Get_Issue',
      'mcp__chat__get_issue',
      'mcp__tracker__search',
    ])
  })

  test('two tools whose names differ only in case both show', () => {
    const text = searchResult(states, 'mcp__chat__get_issue', 15)
    assert.ok(text.startsWith('2 of 14 MCP tools.'), text)
    assert.deepEqual(headings(text).sort(), ['mcp__chat__Get_Issue', 'mcp__chat__get_issue'])
  })

  test('the limit still applies', () => {
    assert.equal(
      headings(searchResult(states, 'mcp__chat__get_issue mcp__tracker__search mcp__chat__search', 2)).length,
      2,
    )
  })

  test('twins and the not-connected tail follow the rules under a names-only query', () => {
    const tools: DownstreamTool[] = ['x', 'y'].map(n => ({ name: n, description: 'Does ' + n + '.' }))
    const gh: ServerState[] = ['gh-a', 'gh-b'].map(k => ({ key: serverKey(k)!, status: 'connected', tools }))
    const one = searchResult(gh, 'mcp__gh-a__x', 15)
    assert.ok(one.startsWith('1 of 4 MCP tools.\n\n### mcp__gh-a__x'), one)
    assert.equal(headings(one).length, 1)
    const two = searchResult(gh, 'mcp__gh-a__x mcp__gh-b__x', 15)
    assert.ok(two.startsWith('2 of 4 MCP tools.'), two)
    assert.equal(two.split('call(').length - 1, 1)
    assert.ok(two.includes('### mcp__gh-b__x\nthe same description and arguments as mcp__gh-a__x'), two)
    const down: ServerState[] = [...gh, { key: serverKey('down')!, status: 'failed', reason: 'boom' }]
    const tail = searchResult(down, 'mcp__gh-a__x', 15)
    assert.ok(tail.startsWith('1 of 4 MCP tools.') && tail.includes('Not connected') && tail.includes('boom'), tail)
  })

  // The lists are those before the full-name filter: the result is as it was for every query that is not all full names.
  test('any other query keeps its result', () => {
    assert.equal(count('mcp__tracker__get_issue please'), '10')
    assert.deepEqual(headings(searchResult(states, 'mcp__tracker__get_issue please', 15)), [
      'mcp__tracker__get_issue',
      'mcp__chat__get_issue',
      'mcp__chat__Get_Issue',
      'mcp__tracker__create_issue',
      'mcp__tracker__delete_issue',
      'mcp__tracker__get_project',
      'mcp__tracker__list_issues',
      'mcp__tracker__update_issue',
      'mcp__tracker__list_projects',
      'mcp__tracker__search',
    ])
    assert.deepEqual(headings(searchResult(states, 'mcp__tracker__get_isue', 15)), [
      'mcp__tracker__get_issue',
      'mcp__tracker__get_project',
      'mcp__tracker__create_issue',
      'mcp__tracker__delete_issue',
      'mcp__tracker__list_issues',
      'mcp__tracker__list_projects',
      'mcp__tracker__search',
      'mcp__tracker__update_issue',
    ])
    assert.deepEqual(headings(searchResult(states, 'mcp__tracker__get_issue mcp__tracker__nope', 15)), [
      'mcp__tracker__get_issue',
      'mcp__tracker__create_issue',
      'mcp__tracker__delete_issue',
      'mcp__tracker__get_project',
      'mcp__tracker__list_issues',
      'mcp__tracker__update_issue',
      'mcp__chat__get_issue',
      'mcp__chat__Get_Issue',
      'mcp__tracker__list_projects',
      'mcp__tracker__search',
    ])
    assert.deepEqual(headings(searchResult(states, 'get_issue', 15)), [
      'mcp__chat__get_issue',
      'mcp__chat__Get_Issue',
      'mcp__tracker__get_issue',
      'mcp__tracker__create_issue',
      'mcp__tracker__delete_issue',
      'mcp__tracker__list_issues',
      'mcp__tracker__update_issue',
    ])
    assert.deepEqual(headings(searchResult(states, 'search', 15)), ['mcp__chat__search', 'mcp__tracker__search'])
    assert.ok(searchResult(states, 'tracker', 15).startsWith('tracker: 8 tools, this server only'))
    assert.deepEqual(foundNames(states, '', 15), [])
  })
})

describe('search_tools in the language of the server', () => {
  const local = server([
    { name: 'open', description: '在项目中创建工单。' },
    { name: 'finish', description: '确认并关闭工单。' },
    { name: 'view', description: 'Afficher le re\u0301sume\u0301 du ticket.' },
    { name: 'list', description: 'Перечислить заявки' },
  ])
  test('distinct phrases select the corresponding tool and saved-function candidates', () => {
    for (const [query, name] of [
      ['创建工单', 'open'],
      ['关闭工单', 'finish'],
      ['关闭', 'finish'],
      ['建', 'open'],
      ['RÉSUMÉ', 'view'],
      ['résume\u0301', 'view'],
      ['ЗАЯВКИ', 'list'],
    ] as const) {
      assert.deepEqual(foundNames(local, query, 15), ['mcp__x__' + name])
      assert.match(searchResult(local, query, 15), /^1 of 4 MCP tools\./)
    }
    assert.match(searchResult(local, '删除工单', 15), /^No MCP tool matches/)
    assert.match(searchResult(local, '', 15), /^4 MCP tools on 1 server/)
  })
  test('mixed language matches and full identifiers keep priority', () => {
    assert.deepEqual(foundNames(local, 'ticket 创建工单', 15).sort(), ['mcp__x__open', 'mcp__x__view'])
    assert.deepEqual(foundNames(local, 'mcp__x__open 关闭工单', 1), ['mcp__x__open'])
    assert.deepEqual(foundNames(local, 'mcp__x__finish', 15), ['mcp__x__finish'])
  })
  test('the cut cannot create a partial phrase or split a supplementary letter', () => {
    for (const suffix of ['创建工单', '创𠀀']) {
      const q = 'ticket'.padEnd(998, ' ') + suffix
      assert.deepEqual(foundNames(local, q, 15), ['mcp__x__view'])
    }
    assert.deepEqual(
      foundNames(server([{ name: 'trailing', description: 'a'.repeat(8192) + '创建工单' }]), '创建工单', 10),
      [],
    )
  })
})
