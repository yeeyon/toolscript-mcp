// Sandbox runner for code-mode. Runs one script the model wrote.
//
// argv:   runner.mjs <exchange dir>
// stdin:  {"code": "...", "lib": {"<name>": "<async function expression>"}, "timeoutMs": 60000,
//          "deadline": <Date.now() at the launch + timeoutMs>}
// stdout: one line per message, each "\u0001cm " + JSON:
//           {"t":"call","id":1,"tool":"mcp__x__y","args":{...}}
//           {"t":"recall","id":2,"ref":4}
//           {"t":"save","id":3,"name":"issues.csv","data":<json>}
//           {"t":"read","id":4,"path":"ids.txt"}
//           {"t":"resources","id":5,"server":"docs"}
//           {"t":"resource","id":6,"server":"docs","uri":"file:///a.md"}
//           {"t":"done","value":"<json>","logs":[...]}
//           {"t":"error","message":"...","logs":[...]}  ("timedOut":true when the time limit ended it)
// The host answers each message with an <id> by writing <exchange dir>/r<id>.json:
//           {"ok":true,"value":...} or {"ok":false,"error":"..."}
// sleep(ms) never reaches the host: this process answers it with its own timer.
//
// The script runs in a vm context with no require, process, fetch or timers.
// Only strings cross between host and context, so no host object (and no host
// Function constructor) is reachable from the script. The host process is
// also started with --permission (read-only access to this file and the
// exchange dir), with no environment variables and, on macOS, under
// sandbox-exec with no network.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const MARK = '\u0001cm '
const POLL_MS = 5
const xdir = process.argv[2]
const input = JSON.parse(fs.readFileSync(0, 'utf8'))
const timeoutMs = Number(input.timeoutMs) || 60_000
// With no deadline in the input, the limit counts from here.
const deadline = Number.isFinite(input.deadline) ? input.deadline : Date.now() + timeoutMs

let finished = false
const lineOf = msg => MARK + JSON.stringify(msg) + '\n'
// A message after finish (a late call) is dropped. The result line is the last
// line this process writes, so a later write cannot cut it.
const emit = msg => {
  if (finished) return
  process.stdout.write(lineOf(msg))
}

// A promise can reject before the program awaits it: without these two, Node ends
// the process. The program still gets the error at its await ('rejectionHandled').
// One that is still unhandled when the program ends is the error of the run.
const rejected = new Map()
process.on('unhandledRejection', (reason, promise) => rejected.set(promise, reason))
process.on('rejectionHandled', promise => rejected.delete(promise))
const REJECTION_LINES = 3
const NOT_AWAITED = 'The program did not wait for this promise: await each promise, or catch its error.'
// The context's texts of a reason: a console line, and the error of the run. The
// reason is the program's value: only the context reads it.
let rejectionLine
let rejectionError

const rejectionLines = () => {
  const lines = [...rejected.values()].slice(0, REJECTION_LINES).map(reason => String(rejectionLine(reason)))
  const more = rejected.size - lines.length
  if (more > 0) lines.push(`unhandled rejections: ${more} more`)
  return lines
}

// The error result for a program that ended with a rejection still unhandled.
// `done` is the result that it would have had. Its value is a console line, so the
// model sees what the program did and does not run finished writes again.
const notAwaited = done => {
  const [first] = rejected.values()
  const more = rejected.size > 1 ? [`and ${rejected.size - 1} more`] : []
  const returned = done.value === 'null' ? [] : [`the program returned: ${done.value.slice(0, 200)}`]
  return {
    t: 'error',
    message: [String(rejectionError(first)), ...more, NOT_AWAITED].join('\n'),
    logs: [...done.logs, ...returned],
  }
}

// A pipe takes the line in the background. process.exit drops a write that is
// still queued, so a line larger than the pipe buffer never reaches the host.
const finish = msg => {
  if (finished) return
  finished = true
  // Node reports a rejection after the microtasks, so the last ones show one turn later.
  setImmediate(() => {
    let out = msg
    if (rejected.size > 0) {
      // A program with its own error keeps it: the rejections are console lines.
      if (msg.t === 'done') out = notAwaited(msg)
      else msg.logs.push(...rejectionLines())
    }
    process.stdout.write(lineOf(out), () => process.exit(0))
  })
}

// The console lines from their JSON text. A program that changes
// Array.prototype.toJSON can make that text hold some other value: then the
// lines are lost, and the result still goes.
const linesOf = text => {
  try {
    const lines = JSON.parse(text)
    return Array.isArray(lines) ? lines.map(String) : []
  } catch {
    return []
  }
}

// Host side of the bridge: the context calls post(kind, a, b, c) with strings.
// `deliver` is the context's answer function, set after the bootstrap runs.
const waiting = new Set()
let sleeping = 0
let deliver
const post = (kind, a, b, c) => {
  try {
    if (kind === 'call') {
      const id = Number(a)
      emit({ t: 'call', id, tool: String(b), args: JSON.parse(String(c)) })
      waiting.add(id)
    } else if (kind === 'recall') {
      const id = Number(a)
      emit({ t: 'recall', id, ref: Number(b) })
      waiting.add(id)
    } else if (kind === 'save') {
      const id = Number(a)
      emit({ t: 'save', id, name: String(b), data: JSON.parse(String(c)) })
      waiting.add(id)
    } else if (kind === 'read') {
      const id = Number(a)
      emit({ t: 'read', id, path: String(b), ...(c === '' ? {} : { encoding: String(c) }) })
      waiting.add(id)
    } else if (kind === 'resources') {
      const id = Number(a)
      emit({ t: 'resources', id, ...(b === '' ? {} : { server: String(b) }) })
      waiting.add(id)
    } else if (kind === 'resource') {
      const id = Number(a)
      emit({ t: 'resource', id, server: String(b), uri: String(c) })
      waiting.add(id)
    } else if (kind === 'sleep') {
      // No longer than the run can last: the wall-clock timer ends it first.
      const id = Number(a)
      sleeping++
      setTimeout(
        () => {
          sleeping--
          deliver(id, '{"ok":true,"value":null}')
        },
        Math.min(Number(b), timeoutMs),
      )
    } else if (kind === 'done') {
      finish({ t: 'done', value: String(a), logs: linesOf(String(b)) })
    } else if (kind === 'error') {
      finish({ t: 'error', message: String(a), logs: linesOf(String(b)) })
    }
  } catch (err) {
    finish({ t: 'error', message: `bridge: ${err?.message ?? err}`, logs: [] })
  }
  return undefined
}

// A null-prototype sandbox: with a plain object, globalThis.constructor would
// be the host's Object, and its constructor the host's Function.
const sandbox = Object.create(null)
sandbox.__post = post
const context = vm.createContext(sandbox, {
  codeGeneration: { strings: false, wasm: false },
})

// Context side of the bridge, compiled inside the context so every object
// the script can reach (promises, errors, functions) is the context's own.
const BOOTSTRAP = String.raw`
(() => {
  const post = globalThis.__post
  delete globalThis.__post
  // The program can replace JSON.stringify, but not this copy.
  const stringify = JSON.stringify
  const waiting = new Map()
  let nextId = 0
  const logs = []
  // A toJSON of the program can throw here: the result still goes, with no lines.
  const logsText = () => {
    try { return stringify(logs) } catch { return '[]' }
  }
  globalThis.__logs = logsText
  // JSON alone gives {} for an Error, a Map and a Set, and nothing for undefined.
  const errorText = e => e.name + ': ' + e.message
  const plain = (_, v) =>
    v instanceof Error ? errorText(v) : v instanceof Map || v instanceof Set ? [...v] : v
  const fmt = v => {
    try {
      if (typeof v === 'string') return v
      if (v instanceof Error) return errorText(v)
      try { return stringify(v, plain) ?? String(v) } catch { return String(v) }
    } catch {
      return '(the value cannot be read)'
    }
  }
  const log = (...a) => { logs.push(a.map(fmt).join(' ')) }
  globalThis.console = { log, info: log, warn: log, error: log, debug: log }

  const call = (tool, args) => new Promise((resolve, reject) => {
    if (typeof tool !== 'string') throw new TypeError('call(tool, args): tool must be a string')
    if (args != null && (typeof args !== 'object' || Array.isArray(args)))
      throw new TypeError('call(tool, args): args must be an object, such as { id: "x" }')
    const id = ++nextId
    waiting.set(id, { resolve, reject })
    post('call', String(id), tool, JSON.stringify(args ?? {}))
  })
  // tools.<server>.<tool>(args) is call("mcp__<server>__<tool>", args)
  const tools = new Proxy({}, {
    get: (_, server) => typeof server !== 'string' ? undefined : new Proxy({}, {
      get: (_, tool) => typeof tool !== 'string' ? undefined
        : args => call('mcp__' + server + '__' + tool, args),
    }),
  })
  // recall(n): the result of call #n from this session again, with no new call
  const recall = ref => new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(ref)) throw new TypeError('recall(n): n must be the number of a result')
    const id = ++nextId
    waiting.set(id, { resolve, reject })
    post('recall', String(id), String(ref))
  })
  // sleep(ms): waits, for programs that poll; no timers reach the context
  const sleep = ms => new Promise((resolve, reject) => {
    if (typeof ms !== 'number' || !(ms >= 0)) throw new TypeError('sleep(ms): ms must be a number of milliseconds, 0 or more')
    const id = ++nextId
    waiting.set(id, { resolve, reject })
    post('sleep', String(id), String(ms))
  })
  // saveFile(name, data) and readFile(path): the host writes and reads the
  // files; this process has no file system access of its own
  const ask = (kind, a, b) => new Promise((resolve, reject) => {
    const id = ++nextId
    waiting.set(id, { resolve, reject })
    post(kind, String(id), a, b)
  })
  const saveFile = (name, data) => {
    if (typeof name !== 'string') throw new TypeError('saveFile(name, data): name must be a string')
    const json = JSON.stringify(data)
    if (json === undefined) throw new TypeError('saveFile(name, data): data must be text or JSON')
    return ask('save', name, json)
  }
  const readFile = (path, encoding) => {
    if (typeof path !== 'string') throw new TypeError('readFile(path): path must be a string')
    if (encoding !== undefined && encoding !== 'base64')
      throw new TypeError('readFile(path, encoding): encoding must be "base64"')
    return ask('read', path, encoding === undefined ? '' : encoding)
  }
  // resources(server?) and readResource(server, uri): the MCP resources
  const resources = server => {
    if (server !== undefined && typeof server !== 'string') throw new TypeError('resources(server): server must be a string')
    return ask('resources', server ?? '')
  }
  const readResource = (server, uri) => {
    if (typeof server !== 'string' || typeof uri !== 'string') throw new TypeError('readResource(server, uri): server and uri must be strings')
    return ask('resource', server, uri)
  }
  // lib.<name>(args): the saved functions the host loads below. A name that
  // is not there throws at once, with the place to look.
  const saved = Object.create(null)
  const lib = new Proxy(saved, {
    get: (target, name) => {
      if (typeof name !== 'string' || name === 'then' || name === 'toJSON' || name in target) return target[name]
      throw new TypeError('lib.' + name + ' is not a saved function: search_tools lists them')
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  })
  // Keep the fallback in the context. Its message and source are data, even
  // when they contain quotes or line breaks.
  globalThis.__install = (name, fn) => { saved[name] = fn }
  globalThis.__broken = (name, message, source) => {
    saved[name] = Object.defineProperty(async () => { throw new SyntaxError(message) }, 'toString', { value: () => source })
  }
  globalThis.call = call
  globalThis.recall = recall
  globalThis.sleep = sleep
  globalThis.saveFile = saveFile
  globalThis.readFile = readFile
  globalThis.resources = resources
  globalThis.readResource = readResource
  globalThis.lib = lib
  globalThis.tools = tools

  globalThis.__deliver = (id, text) => {
    const w = waiting.get(id)
    if (!w) return
    waiting.delete(id)
    const r = JSON.parse(text)
    if (r.ok) w.resolve(r.value)
    else w.reject(new Error(r.error))
  }

  globalThis.__rejection = reason => 'unhandled rejection: ' + fmt(reason).slice(0, 200)

  // The error and the script's own frames, not the bridge's.
  const describe = e => {
    if (!(e instanceof Error)) return fmt(e)
    const frames = String(e.stack || '').split('\n').filter(l => /^ {4}at .*(code\.js|lib\/)/.test(l))
    return [errorText(e), ...frames].join('\n')
  }

  globalThis.__unhandled = reason => {
    try { return describe(reason) } catch { return 'Error: the thrown value cannot be read' }
  }

  globalThis.__start = main => {
    Promise.resolve().then(main).then(
      v => {
        let out
        try {
          out = v === undefined ? 'null' : stringify(v)
        } catch (e) {
          // A cycle, a BigInt or a toJSON that throws. String(v) would give "[object Object]" as a result.
          const why = e instanceof Error ? e.message : 'a toJSON method threw'
          return post('error', 'TypeError: the return value cannot be sent as JSON: ' + why, logsText())
        }
        post('done', out ?? 'null', logsText())
      },
      e => post('error', describe(e), logsText()),
    )
      // A getter of the thrown value, or of an error of the return value, can throw above.
      .catch(() => post('error', 'Error: the thrown value cannot be read', logsText()))
  }
})()
`

const runSync = (src, filename, lineOffset = 0) =>
  new vm.Script(src, { filename, lineOffset }).runInContext(context, { timeout: timeoutMs })

// The program as an async function. The wrapper adds a first line, so lineOffset
// keeps the line numbers those of the program.
const compileProgram = code => {
  try {
    return runSync(`(async () => {\n${code}\n})`, 'code.js', -1)
  } catch (err) {
    // The stack of a syntax error ends in frames of this file and of Node.
    if (typeof err?.stack === 'string') err.stack = err.stack.split(/\n {4}at /)[0]
    // A missing bracket is found in the wrapper, on a line that the program does not have.
    const line = Number(/^code\.js:(\d+)\n/.exec(String(err?.stack))?.[1])
    if (line > code.split('\n').length) err.stack = `${err} (at the end of the code)`
    throw err
  }
}

// The line of a saved function's code that does not compile, from the first line
// of the stack of the error. The wrapper adds a last line.
const faultyLine = (err, name, src) => {
  const first = String(err?.stack).split('\n')[0]
  const prefix = `lib/${name}.js:`
  const line = first.startsWith(prefix) ? Number(first.slice(prefix.length)) : NaN
  if (!(line >= 1)) return ''
  const lines = src.split('\n')
  return line > lines.length
    ? ' (at the end of the code)'
    : ` (line ${line} of the code: ${lines[line - 1].trim().slice(0, 120)})`
}

try {
  runSync(BOOTSTRAP, 'code-mode-bootstrap.js')
  // Keep the bootstrap's helpers away from the script.
  const toContext = runSync('globalThis.__deliver', 'x.js')
  // After finish, no answer reaches the program: a callback of the program
  // that loops would block the drain of the result line and the exit.
  deliver = (id, text) => {
    if (!finished) toContext(id, text)
  }
  const install = runSync('globalThis.__install', 'x.js')
  const broken = runSync('globalThis.__broken', 'x.js')
  runSync('delete globalThis.__install; delete globalThis.__broken', 'x.js')
  const start = runSync('globalThis.__start', 'x.js')
  const logsOf = runSync('globalThis.__logs', 'x.js')
  rejectionLine = runSync('globalThis.__rejection', 'x.js')
  rejectionError = runSync('globalThis.__unhandled', 'x.js')
  runSync('delete globalThis.__deliver; delete globalThis.__start', 'x.js')
  runSync('delete globalThis.__logs; delete globalThis.__rejection; delete globalThis.__unhandled', 'x.js')

  // The saved functions, each compiled in the context as its own file. One
  // that does not compile throws its error when the program calls it, and its
  // toString still gives its code, so the model can read the code to fix it.
  for (const [name, src] of Object.entries(input.lib ?? {})) {
    if (!/^[A-Za-z_$][\w$]{0,39}$/.test(name)) continue
    try {
      install(name, runSync(`(${src}\n)`, `lib/${name}.js`))
    } catch (err) {
      const why = `${err?.message ?? err}${faultyLine(err, name, String(src))}`
      broken(name, `lib.${name} does not compile: ${why}`, String(src))
    }
  }

  start(compileProgram(input.code))

  const readAnswer = (id, answers) => {
    try {
      const text = fs.readFileSync(path.join(xdir, `r${id}.json`), 'utf8')
      JSON.parse(text) // It fails while the host still writes.
      answers.set(id, text)
    } catch {}
  }

  // Answer delivery: poll the exchange dir for the host's result files.
  // With a rejection unhandled and nothing pending, no code of the program runs
  // again: its handler cannot come. One full turn passes before the run ends.
  let wasStuck = false
  const timer = setInterval(() => {
    const stuck = rejected.size > 0 && waiting.size === 0 && sleeping === 0
    if (stuck && wasStuck) finish({ t: 'done', value: 'null', logs: linesOf(String(logsOf())) })
    wasStuck = stuck
    // An answer can come after the look for it and before the look for a later one. The program can end on the later one,
    // so it looks again until a pass finds nothing new: what failed before the last answer is in then.
    const answers = new Map()
    let found
    do {
      found = answers.size
      for (const id of waiting) if (!answers.has(id)) readAnswer(id, answers)
    } while (answers.size > found)
    for (const id of [...answers.keys()].sort((a, b) => a - b)) {
      waiting.delete(id)
      deliver(id, answers.get(id))
    }
    if (finished) clearInterval(timer)
  }, POLL_MS)

  setTimeout(
    () =>
      finish({ t: 'error', message: `timeout after ${timeoutMs} ms`, logs: linesOf(String(logsOf())), timedOut: true }),
    Math.max(0, deadline - Date.now()),
  )
} catch (err) {
  finish({ t: 'error', message: String(err?.stack ?? err), logs: [] })
}
