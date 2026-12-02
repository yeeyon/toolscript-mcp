// The free proof of load of the playbook POC (decision 050, bar item 10): interactive Claude Code in a pty, in a cwd that holds
// the 4 playbook skills, with the flags of the bench arms, lists the 4 skills and none of the operator's skills. No prompt is
// sent, so no model call is made and nothing is spent. The screens are saved for reading.
//
//   node bench/playbooks-load.mjs [--pty-dir DIR] [--root DIR] [--claude PATH] [--bash PATH] [--setting-sources project] [--allow-skill]
//
// node-pty and @xterm/headless live outside the repo, as for bench/interactive.mjs (see its header for the install).

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { childEnv, dialogAction, entryEnv, hasFunctions, readBuild, skillSourceOf, toolscriptEntry } from './arms.mjs'
import { FUNCTION_OF, exportInto, writeFunctions } from './export-arm.mjs'
import { forgetRuns } from './forget.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { values: opts } = parseArgs({
  options: {
    'pty-dir': { type: 'string' },
    root: { type: 'string' },
    claude: { type: 'string' },
    bash: { type: 'string' },
    'setting-sources': { type: 'string' },
    'allow-skill': { type: 'boolean' },
    arm: { type: 'string' },
    head: { type: 'string' },
  },
})
const req = createRequire(path.join(path.resolve(opts['pty-dir'] ?? path.join(os.tmpdir(), 'ptytry')), 'package.json'))
const pty = req('node-pty')
const { Terminal } = req('@xterm/headless')
const bash = [
  opts.bash,
  path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe'),
  'C:\\Program Files\\Git\\bin\\bash.exe',
].find(c => c && fs.existsSync(c))
const sleep = ms => new Promise(r => setTimeout(r, ms))

// The arm whose cwd is tested: toolscript-playbook (the 4 playbooks) or toolscript-hintskill (bench-hints). The other arm's skills
// must not be listed.
const arm = opts.arm ?? 'toolscript-playbook'
const skillNames = a => fs.readdirSync(skillSourceOf(a))
// The arm toolscript-export has no folder of skills in the repo: the real export writes them, as `toolscript-<skill>` for each function.
const exportArm = hasFunctions(arm)
const NAMES = exportArm ? Object.values(FUNCTION_OF).map(f => `toolscript-${f.skill}`) : skillNames(arm)
const OTHER_NAMES = skillNames(arm === 'toolscript-playbook' ? 'toolscript-hintskill' : 'toolscript-playbook')
const root = path.resolve(opts.root ?? 'C:/tsbench-load')
const cwd = path.join(root, 'cwd')
const run = path.join(root, 'run')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(path.join(run, 'home', 'AppData', 'Roaming'), { recursive: true })
fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true })
const build = readBuild(opts.head ?? REPO)
if (build.error) throw new Error(build.error)
if (exportArm) {
  writeFunctions(path.join(run, 'home'))
  const exported = exportInto({ build, home: path.join(run, 'home'), cwd })
  if (exported.status !== 0) throw new Error(`skills export failed: ${String(exported.stderr).slice(0, 400)}`)
} else fs.cpSync(skillSourceOf(arm), path.join(cwd, '.claude', 'skills'), { recursive: true })

// The MCP entry of the arm toolscript-playbook: the head build, the bench fake server, a fresh home.
const config = path.join(run, 'toolscript.json')
fs.writeFileSync(
  config,
  JSON.stringify({
    mcpServers: { bench: { command: 'node', args: [path.join(REPO, 'bench', 'fake-server.mjs')] } },
    policy: [{ match: 'mcp__bench__*', action: 'allow' }],
  }),
)
const mcp = path.join(run, 'mcp.json')
fs.writeFileSync(
  mcp,
  JSON.stringify({
    mcpServers: { toolscript: toolscriptEntry(build, config, entryEnv(arm, path.join(run, 'home'))) },
  }),
)
const allowed = [
  'mcp__toolscript__run_code',
  'mcp__toolscript__search_tools',
  'Read',
  'Grep',
  'Glob',
  ...(opts['allow-skill'] ? ['Skill'] : []),
]
const argv = [
  '--model',
  'haiku',
  '--setting-sources',
  opts['setting-sources'] ?? 'project',
  '--disallowedTools',
  'Bash,PowerShell',
  '--permission-mode',
  'dontAsk',
  '--strict-mcp-config',
  '--mcp-config',
  mcp,
  '--allowedTools',
  allowed.join(','),
]

forgetRuns([cwd])
const term = new Terminal({ cols: 160, rows: 50, allowProposedApi: true })
const child = pty.spawn(opts.claude ?? 'claude.exe', argv, {
  name: 'xterm-256color',
  cols: 160,
  rows: 50,
  cwd,
  env: childEnv(process.env, { codeMode: false, bash }),
  useConpty: true,
})
let exited = false
child.onData(d => term.write(d))
term.onData(d => child.write(d))
child.onExit(() => (exited = true))
const screen = () => {
  const b = term.buffer.active
  const lines = []
  for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true))
  return lines.join('\n').replace(/\n+$/, '')
}
const until = async (ready, ms, what) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (exited) throw new Error(`claude exited while waiting for ${what}\n${screen()}`)
    const s = screen()
    if (s.includes('Yes, I trust this folder')) {
      // The cursor starts on "No, exit": move down to the accept line, then Enter.
      const option = 'Yes, I trust this folder'
      for (let i = 0; i < 20 && dialogAction(screen(), option) === 'down'; i++) {
        child.write('\x1b[B')
        await sleep(500)
      }
      // The option is found by its text. With the cursor elsewhere, Enter would take another option ("No, exit"): stop instead.
      if (dialogAction(screen(), option) !== 'accept') throw new Error(`could not select "${option}"\n${screen()}`)
      child.write('\r')
      await sleep(2000)
      continue
    }
    if (ready(s)) return s
    await sleep(300)
  }
  throw new Error(`timeout waiting for ${what}\n${screen()}`)
}
const shots = []
const type = async (text, wait) => {
  child.write(text)
  const s = await until(wait, 8000, `the screen after ${JSON.stringify(text)}`)
  shots.push([text, s])
  return s
}
const results = []
try {
  await until(s => /for shortcuts|don't ask on/.test(s) && s.includes('❯'), 90_000, 'the input box')
  await sleep(3000)
  // Each name alone, as a prefix after the slash: the menu lists a skill whose name matches. Ctrl-U clears the input line.
  // A menu line holds the name and then its description; the echo of the typed text holds the name alone.
  const listedIn = (s, name) => new RegExp(`/${name}\\s{2,}\\S`).test(s)
  for (const name of NAMES) {
    const s = await type(`/${name}`, s => listedIn(s, name) || /No commands match/.test(s))
    results.push([`/${name}`, listedIn(s, name), 'listed'])
    child.write('\x15')
    await sleep(500)
  }
  // The skills of the operator: none may show with --setting-sources project. The names are the ones the operator's folder holds.
  const own = fs.existsSync(path.join(os.homedir(), '.claude', 'skills'))
    ? fs.readdirSync(path.join(os.homedir(), '.claude', 'skills'))
    : []
  for (const name of [...OTHER_NAMES, ...own.filter(n => !NAMES.includes(n))]) {
    child.write(`/${name}`)
    await sleep(1200)
    const s = screen()
    shots.push([`/${name}`, s])
    results.push([
      `/${name} (${OTHER_NAMES.includes(name) ? 'skill of the other arm' : 'operator skill'})`,
      !listedIn(s, name),
      'not listed',
    ])
    child.write('\x15')
    await sleep(500)
  }
  // The bare slash menu, for the record.
  await type('/', s => s.includes('/'))
  child.write('\x15')
} finally {
  fs.mkdirSync(path.join(root, 'screens'), { recursive: true })
  shots.forEach(([t, s], i) =>
    fs.writeFileSync(path.join(root, 'screens', `${String(i).padStart(2, '0')}-${t.replace(/\W+/g, '_')}.txt`), s),
  )
  fs.writeFileSync(path.join(root, 'screens', 'final.txt'), screen())
  // As bench/interactive.mjs ends a session: /exit, then kill, then destroy (node-pty keeps the event loop alive on Windows).
  child.write('/exit')
  await sleep(400)
  child.write('\r')
  for (let i = 0; i < 20 && !exited; i++) await sleep(250)
  if (!exited) child.kill()
  child.destroy?.()
  forgetRuns([cwd])
}
for (const [what, ok, kind] of results) console.log(`${ok ? 'PASS' : 'FAIL'} ${what}: ${kind}`)
console.log(`flags: ${argv.join(' ').replace(mcp, '<mcp.json>')}`)
console.log(`screens in ${path.join(root, 'screens')}`)
process.exit(results.every(r => r[1]) ? 0 : 1)
