// Pure helpers for saved functions: the file format, the checks of a
// proposal, which functions a program uses, and which ones search_tools
// shows. No `$` here, so tests can call them directly.
//
// A function file is markdown: front matter with the name and description,
// then one js code block with an async function expression.

import { oneLine, transferBlock } from './hints.ts'
import { maskCode } from './protocol.ts'
import { SKILL_REASON, skillDirective } from './skilloptions.ts'

export { SKILL_REASON } from './skilloptions.ts'

/** A saved function, or a proposal of one (`why`, only while it is pending). */
export type SavedFunction = {
  name: string
  description: string
  code: string
  path: string
  why?: string
  /** `off`: the front matter line `skill: off`. The function runs and `search_tools` lists it, and no skill is served or exported for it. */
  skill?: 'off'
}

const NAME = /^[A-Za-z_$][\w$]{0,39}$/
const MAX_CODE_CHARS = 8000
const MAX_DESCRIPTION_CHARS = 200

/** Why a proposal cannot be saved, or undefined. */
export const functionError = (name: string, description: string, code: string): string | undefined => {
  if (!NAME.test(name)) return 'name must be a JavaScript name of 40 characters at most, such as "searchAllIssues"'
  if (description === '' || description.length > MAX_DESCRIPTION_CHARS)
    return `description is one sentence (${MAX_DESCRIPTION_CHARS} characters at most)`
  if (code.length > MAX_CODE_CHARS) return `code is ${code.length} characters, more than ${MAX_CODE_CHARS}`
  if (!/^async\b/.test(code)) return 'code must be an async function expression, such as async ({ jql }) => { ... }'
  if (code.includes('```')) return 'code must not contain ```'
  return undefined
}

/** The text of a function file. */
export const formatFunction = (f: Omit<SavedFunction, 'path'>): string =>
  [
    '---',
    `name: ${f.name}`,
    `description: ${oneLine(f.description)}`,
    ...(f.skill === 'off' ? ['skill: off'] : []),
    ...(f.why === undefined ? [] : [`why: ${oneLine(f.why)}`]),
    '---',
    '',
    '```js',
    f.code.trim(),
    '```',
    '',
  ].join('\n')

/** A proposal as a block for the model of another session (see canApprove). */
export const functionTransfer = (f: Omit<SavedFunction, 'path'>): string =>
  transferBlock([
    'Propose this code-mode function with save_function. Keep the code as it is.',
    `name: ${f.name}`,
    `description: ${oneLine(f.description)}`,
    ...(f.why === undefined ? [] : [`why: ${oneLine(f.why)}`]),
    'code:',
    '```js',
    f.code.trim(),
    '```',
  ])

/** The reason that `skills export` and `doctor` give for a function with `skill: off`. */
export const SKILL_OFF = 'skill off'

/** A function file as a SavedFunction, or undefined when it is not one. */
export const parseFunction = (text: string, path: string): SavedFunction | undefined => {
  const read = parseFunctionWhy(text, path)
  return read.ok ? read.fn : undefined
}

/**
 * A function file as a SavedFunction, or the reason that it is not one. `parseFunction` is this with the reason dropped. The key `skill` may be
 * absent, or once with the exact value `off`; any other value, an empty one, a second `skill` line or a key that only differs in case or
 * by an s (`Skill`, `skills`) is the reason `SKILL_REASON` (a value is never taken as `off` or as absent, and never repeated). A file with another fault has that fault as its reason.
 */
export const parseFunctionWhy = (
  text: string,
  path: string,
): { readonly ok: true; readonly fn: SavedFunction } | { readonly ok: false; readonly reason: string } => {
  // One leading byte order mark (U+FEFF, as Windows Notepad writes it) is no part of the text: every reader decodes with `ignoreBOM`, and
  // every one reads a file through here, so the server, `search_tools`, the skills, `doctor`, `skills export` and `functions check` agree.
  const whole = text.replace(/^\uFEFF/, '')
  const front = /^---\n([\s\S]*?)\n---\n/.exec(whole)
  if (front === null)
    return { ok: false, reason: 'the file has no front matter: it starts with --- and holds name and description' }
  const lines = front[1]!.split('\n')
  const fields = new Map(
    lines.flatMap(line => {
      const at = line.indexOf(':')
      return at < 0 ? [] : [[line.slice(0, at).trim(), line.slice(at + 1).trim()] as const]
    }),
  )
  const code = /```js\n([\s\S]*?)\n```/.exec(whole.slice(front[0].length))?.[1]?.trim()
  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  if (code === undefined) return { ok: false, reason: 'the file has no js code block' }
  const problem = functionError(name, description, code)
  if (problem !== undefined) return { ok: false, reason: problem }
  const skill = skillDirective(lines)
  if (skill === 'invalid') return { ok: false, reason: SKILL_REASON }
  const why = fields.get('why')
  return {
    ok: true,
    fn: {
      name,
      description,
      code,
      path,
      ...(skill === undefined ? {} : { skill }),
      ...(why === undefined ? {} : { why }),
    },
  }
}

/**
 * The saved functions of some files: the files in name order, a CRLF file read as LF, the first file wins a name. A file
 * that is not a saved function, or whose name an earlier file has, is left out and given to `skip` with the reason. The
 * run, search_tools and the skills all take their functions from here.
 */
export const functionsOf = (
  files: readonly { readonly file: string; readonly text: string }[],
  skip: (file: string, reason: string) => void = () => {},
): SavedFunction[] => {
  const byName = new Map<string, SavedFunction>()
  for (const f of [...files].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))) {
    if (!f.file.endsWith('.md')) continue
    const read = parseFunctionWhy(f.text.replace(/\r\n/g, '\n'), f.file)
    // The line on stderr stays the text of 1.1.0 for every fault but the skill line, whose reason is fixed and never repeats the value.
    if (!read.ok) skip(f.file, read.reason === SKILL_REASON ? SKILL_REASON : 'not a saved function')
    else if (byName.has(read.fn.name)) skip(f.file, `the name ${read.fn.name} belongs to an earlier file`)
    else byName.set(read.fn.name, read.fn)
  }
  return [...byName.values()]
}

// `lib.a`, `lib?.a`, `lib["a"]` and `lib?.["a"]`.
const USE = /\blib\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*(["'])([A-Za-z_$][\w$]*)\2\s*\])/g
// `const { a, b: other } = lib`.
const TAKEN = /\{([^{}]*)\}\s*=\s*lib\b(?!\s*(?:\?\.|[.[(]))/g
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*/g

/** The names that a text takes from lib, saved or not. */
const namesTaken = (code: string): string[] => [
  ...[...code.matchAll(USE)].map(m => m[1] ?? m[3]!),
  ...[...code.matchAll(TAKEN)].flatMap(m =>
    m[1]!
      .replace(COMMENT, ' ')
      .split(',')
      .flatMap(part => /^\s*["']?([A-Za-z_$][\w$]*)/.exec(part)?.[1] ?? []),
  ),
]

/** True when a program takes a name from lib, as `usedFunctions` finds it. A program with none reads no function file. */
export const mentionsLib = (code: string): boolean => namesTaken(code).length > 0

/** The saved functions that a program takes from lib, and those that these take in turn, by name. */
export const usedFunctions = (code: string, functions: ReadonlyMap<string, SavedFunction>): string[] => {
  const used = new Set<string>()
  const queue = [code]
  while (queue.length > 0) {
    for (const name of namesTaken(queue.pop()!)) {
      const f = functions.get(name)
      if (f === undefined || used.has(name)) continue
      used.add(name)
      queue.push(f.code)
    }
  }
  return [...used]
}

// `lib` with no name after it, as in `const f = lib` or `lib[name]`. Read in masked code. A list of `lib`, as
// `Object.keys(lib)`, stays the list of the loaded functions.
const BARE_LIB = /(?<![.\w$])(?<!\b(?:keys|values|entries)\(\s*)lib(?![\w$])(?!\s*(?:\??\.\s*[A-Za-z_$]|\[\s*["']))/

/** True when a text can reach a name of lib that it does not spell. */
export const reachesLib = (code: string): boolean => BARE_LIB.test(maskCode(code))

/**
 * What the sandbox holds for a saved function that the program did not name, so that it is not called "not saved": a
 * function that throws the true reason. The program can catch it.
 */
export const unloadedStub = (name: string): string => {
  const why = `lib.${name} is saved, but this program did not load it: write lib.${name}(…) in the program. A saved function is loaded only when the program names it so`
  // The name is one of NAME, so nothing in the text can end the string. The escape keeps that true for any text.
  const text = JSON.stringify(why).replace(
    /[<>\u2028\u2029]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  return `async () => { throw new Error(${text}) }`
}

// One bracket group of a program text: what is between the bracket at `start` and its match, with the comments cut out, the places
// of its top-level commas in that text, and where the match is. Null for anything that is not sure: a regular expression (a `/`
// that starts no comment), a template with `${`, an unbalanced or unterminated text.
export type Group = { readonly inner: string; readonly commas: readonly number[]; readonly end: number }
const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' }
export const groupAt = (text: string, start: number): Group | null => {
  const stack: string[] = []
  const commas: number[] = []
  let inner = ''
  for (let i = start; i < text.length; i++) {
    const c = text[i]!
    if (c === '/') {
      const next = text[i + 1]
      if (next === '/') {
        const nl = text.indexOf('\n', i)
        i = nl === -1 ? text.length : nl - 1
        inner += ' '
        continue
      }
      if (next === '*') {
        const close = text.indexOf('*/', i + 2)
        if (close === -1) return null
        i = close + 1
        inner += ' '
        continue
      }
      return null
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== c) {
        if (c === '`' && text[j] === '$' && text[j + 1] === '{') return null
        j += text[j] === '\\' ? 2 : 1
      }
      if (j >= text.length) return null
      inner += text.slice(i, j + 1)
      i = j
      continue
    }
    if (c in CLOSER) {
      stack.push(CLOSER[c]!)
      if (stack.length > 1) inner += c
      continue
    }
    if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) return null
      if (stack.length === 0) return { inner, commas, end: i }
      inner += c
      continue
    }
    if (c === ',' && stack.length === 1) commas.push(inner.length)
    inner += c
  }
  return null
}

// The pieces of a group between its top-level commas, trimmed. A last empty piece (a trailing comma) is dropped; an empty one in the
// middle is not a program, so the whole is not sure.
export const piecesOf = (g: Group): string[] | null => {
  const cuts = [-1, ...g.commas, g.inner.length]
  const pieces = cuts.slice(1).map((end, k) => g.inner.slice(cuts[k]! + 1, end).trim())
  if (pieces.at(-1) === '') pieces.pop()
  return pieces.includes('') ? null : pieces
}

const HEAD = /^async\s*(?:function\b[^(]*)?/

// The parenthesised parameter list at the start of a function's code, as written, with the group it holds. Undefined for a bare
// name, and for a list that cannot be read for sure.
const listOf = (code: string): { readonly raw: string; readonly group: Group } | undefined => {
  const head = HEAD.exec(code)?.[0]
  if (head === undefined || code[head.length] !== '(') return undefined
  const group = groupAt(code, head.length)
  return group === null ? undefined : { raw: code.slice(head.length, group.end + 1), group }
}

/** The parameters of a function's code, each as its own text with no comment, or null when the list cannot be read for sure. */
export const parametersOf = (code: string): string[] | null => {
  const head = HEAD.exec(code)?.[0]
  if (head === undefined) return null
  const bare = /^[A-Za-z_$][\w$]*/.exec(code.slice(head.length))?.[0]
  if (bare !== undefined) return [bare]
  const listed = listOf(code)
  return listed === undefined ? null : piecesOf(listed.group)
}

/** The parameters of a function's code, as its signature shows them: `({ jql, cloudId })`. */
export const signatureOf = (code: string): string => {
  const params =
    listOf(code)?.raw ?? /^async\s*(?:function\b[^(]*)?(\([^)]*\)|[A-Za-z_$][\w$]*)/.exec(code)?.[1] ?? '(args)'
  return oneLine(params.startsWith('(') ? params : `(${params})`)
}

// Words that say nothing about which function a query wants.
const FILLER_WORDS: ReadonlySet<string> = new Set('an and at by for in is it me my of on or the to'.split(' '))
// The words of a name or a description, `lastCiRun` as last, ci and run, and `openPRs` as open and prs.
const wordsOf = (text: string): string[] =>
  text
    .replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z](?!s(?![a-z]))[a-z])/g, '$1$2 ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)

// A short word is a part of many words ("in" of "window"), so it matches only the start of a word.
const holds = (f: SavedFunction, word: string): boolean => {
  const name = f.name.toLowerCase()
  if (name === word) return true
  if (FILLER_WORDS.has(word)) return false
  if (word.length < 4) return [...wordsOf(f.name), ...wordsOf(f.description)].some(w => w.startsWith(word))
  return name.includes(word) || f.description.toLowerCase().includes(word)
}

/**
 * The functions for a search_tools result: those whose code names one of
 * the found tools, and those whose name or description holds a word of the
 * query. An empty query gives all of them.
 */
export const functionsFor = (
  functions: readonly SavedFunction[],
  tools: readonly string[],
  query: string,
): SavedFunction[] => {
  const wanted = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(w => w.length > 1)
  return functions.filter(
    f => wanted.length === 0 || tools.some(t => f.code.includes(t)) || wanted.some(w => holds(f, w)),
  )
}

// Above this many line pairs between the equal first and last lines, codeDiff
// shows all old lines, then all new ones: the table of common lines grows
// with the product of the two sizes.
const MAX_DIFF_CELLS = 250_000

/**
 * The change from one function's code to another, as one unified-diff hunk
 * with every line, so the card shows the whole new code with its changes.
 */
export const codeDiff = (before: string, after: string): string => {
  const a = before.split('\n')
  const b = after.split('\n')
  const head = `@@ -1,${a.length} +1,${b.length} @@`
  // The equal lines at the start and at the end need no table.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const same = (lines: string[]) => lines.map(l => ` ${l}`)
  const x = a.slice(start, a.length - end)
  const y = b.slice(start, b.length - end)
  const middle: string[] = []
  if (x.length * y.length > MAX_DIFF_CELLS) {
    middle.push(...x.map(l => `-${l}`), ...y.map(l => `+${l}`))
  } else {
    // common[i][j]: the most lines that x[i..] and y[j..] have in common, in order.
    const common = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1))
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        common[i]![j] = x[i] === y[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push(` ${x[i++]}`)
        j++
      } else if (i < x.length && (j === y.length || common[i + 1]![j]! >= common[i]![j + 1]!)) middle.push(`-${x[i++]}`)
      else middle.push(`+${y[j++]}`)
    }
  }
  return [head, ...same(a.slice(0, start)), ...middle, ...same(a.slice(a.length - end))].join('\n')
}

/** The saved functions of a run that an error came from: a frame in their file, or a compile error. */
export const failedFunctions = (message: string, names: readonly string[]): string[] =>
  names.filter(n => message.includes(`lib/${n}.js:`) || message.includes(`lib.${n} does not compile`))

/**
 * The note after a run that failed in a saved function. `startCode`: the run is of a tool of a virtual server, which keeps
 * the code of the function that it read at the start.
 */
export const functionFixNudge = (names: readonly string[], startCode = false): string =>
  names.length === 0
    ? ''
    : `## A saved function failed\n\nThe error comes from ${names.map(n => `lib.${n}`).join(', ')}. return lib.${names[0]}.toString() shows its code. If it is wrong now (a tool or its result changed), tell the person: only they can change the function file.${startCode ? ' This tool keeps the code that was read at the start, so after the change the person restarts the client.' : ''}`

/** The most functions that a search_tools result lists. */
export const SHOWN_FUNCTIONS = 10

/** The most characters of function code that one program may use: the approval prompt shows all of it, so it must stay readable. */
export const MAX_LIB_CHARS = 32_000

/** The refusal of a program whose used functions hold more than MAX_LIB_CHARS characters of code. */
export const libTooLong = (names: readonly string[], chars: number): string =>
  `Error: the program did not run, because the saved functions that it uses (${names.map(n => `lib.${n}`).join(', ')}) hold ${chars} characters of code, more than the limit of ${MAX_LIB_CHARS}. Call fewer functions in one program. No call was made.`

/**
 * The line that tells the model when to recommend `toolscript-mcp run`: `what` is "it" or "one", and `name` the function. A function
 * of a view uses the names of the view, so the command names the view too.
 */
export const repeatLine = (what: string, name: string, view?: string): string =>
  `If the person wants to repeat ${what} outside a session (a shell, a git hook, CI, a schedule), tell them this command, which uses no model: npx -y toolscript-mcp run --fn ${name}${view === undefined ? '' : ` --virtual ${view}`} [--args <json file>]. Add --config <path> if the config is not at the default path.`

/** The functions section of a search_tools result: at most SHOWN_FUNCTIONS lines, then one line with the count of the rest. */
export const formatFunctions = (functions: readonly SavedFunction[], view?: string, max = SHOWN_FUNCTIONS): string =>
  functions.length === 0
    ? ''
    : [
        '## Saved functions',
        '',
        'Call them in run_code as await lib.<name>(args). The person approved each one.',
        repeatLine('one', '<name>', view),
        ...functions.slice(0, max).map(f => `- lib.${f.name}${signatureOf(f.code)}: ${f.description}`),
        ...(functions.length > max
          ? [`… and ${functions.length - max} more: add a word of their name to the query.`]
          : []),
      ].join('\n')

export const SAVE_FUNCTION_DESCRIPTION = `Propose a program part as a saved function, for a task that comes back. Programs in later sessions then call it as await lib.<name>(args), and search_tools lists it. The function has no effect until the person reads the code and approves it.

Save only code that worked in run_code in this session. It must be an async function expression with one argument and no data of the person in it: pass ids, keys and queries as arguments.

To change a saved function, read its code with return lib.<name>.toString() in run_code, then propose the new code under the same name.`
