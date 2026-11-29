// The smoke test of the onboarding of issue #216, P0: three real Claude Code sessions with a temp HOME and a temp Claude Code
// config. It spends money, so it is not in `npm test`. Without `--dry-run` it stops before a session that would pass `--max-spend`.
//
//   node bench/onboard-smoke.mjs --dry-run
//   node bench/onboard-smoke.mjs --pack <toolscript-mcp-*.tgz> --credentials <file> --out DIR [--max-spend 1] [--model claude-haiku-5-5]
//
// Session 1 gets the prompt of the README (read from README.md, the first fenced block of Quick start) and "every step is
// approved". Session 2 is a new `claude` process, which is the restart, with the second fenced line of the README. Session 3
// gives a plain demo task. Pass: `ready` after session 2 only, the demo counts ada 7, bruno 6, chen 5, dara 4, emil 3, farah 1, and
// session 3 runs no onboard and leaves the checkpoint byte-equal. `--pack` is a `npm pack` of this head, installed in a temp
// prefix whose .bin is first on PATH. NOT RUN YET: this file was written for the dry run only. The prompt asks for
// `npx -y toolscript-mcp@latest`, and `onboard` prints `npx -y toolscript-mcp` commands, so the first real run must settle how the pack
// stands in for the published package (a local registry or an npx shim). Nothing here reads the real toolscript config or ~/.claude.json.
// `--credentials` is a file that the owner names: the script copies it into the temp Claude Code config and removes it after.
// The evidence is one JSON file in `--out`: the versions of Claude Code, Node and npm, the package, the OS, the exit code of each
// session, the checkpoint after each, and the stamped run line.

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const DEMO_COUNTS = { ada: 7, bruno: 6, chen: 5, dara: 4, emil: 3, farah: 1 }

const { values: opts } = parseArgs({
  options: {
    'dry-run': { type: 'boolean' },
    pack: { type: 'string' },
    credentials: { type: 'string' },
    out: { type: 'string' },
    'max-spend': { type: 'string' },
    model: { type: 'string' },
  },
})
const CAP = Number(opts['max-spend'] ?? 1)
const MODEL = opts.model ?? 'claude-haiku-5-5'
// A session of this smoke costs a few cents on Haiku: the estimate is the cap of one session, never a bound.
const ESTIMATE_PER_SESSION = 0.25

/** The fenced blocks of the Quick start section of README.md: the prompt first, the line after the restart second. */
const readmeBlocks = () => {
  const text = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8')
  const start = text.indexOf('## Quick start')
  if (start < 0) throw new Error('README.md has no Quick start section')
  const section = text.slice(start, text.indexOf('\n## ', start + 1) < 0 ? undefined : text.indexOf('\n## ', start + 1))
  const blocks = [...section.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gmu)].map(m => m[1]).filter(Boolean)
  if (blocks.length < 2)
    throw new Error('the Quick start of README.md has no prompt and no second line yet (the docs part of #216)')
  return blocks
}

const sessions = [
  { name: 'session 1: the README prompt, every step approved', pass: 'checkpoint configured, not ready' },
  { name: 'session 2: a new claude process, the second line', pass: 'checkpoint ready' },
  { name: 'session 3: a plain demo task', pass: 'no onboard run, checkpoint byte-equal' },
]
const plan = () => {
  const total = sessions.length * ESTIMATE_PER_SESSION
  return [
    'onboard-smoke plan (nothing is started):',
    ...sessions.map((s, i) => '  ' + (i + 1) + '. ' + s.name + ' -> ' + s.pass),
    'model ' + MODEL + ', estimated spend ' + total.toFixed(2) + ' USD against --max-spend ' + CAP.toFixed(2),
    total > CAP
      ? 'the estimate is over the cap: a real run stops before a session that would pass it'
      : 'the estimate is inside the cap',
  ].join('\n')
}

if (opts['dry-run']) {
  console.log(plan())
  process.exit(0)
}
if (opts.pack === undefined || opts.out === undefined || opts.credentials === undefined) {
  console.error('a real run needs --pack, --credentials and --out. Use --dry-run to see the plan.')
  process.exit(2)
}

const sh = (cmd, args, env, input) =>
  spawnSync(cmd, args, {
    env,
    encoding: 'utf8',
    input,
    windowsHide: true,
    timeout: 600_000,
    shell: process.platform === 'win32' && cmd === 'claude',
  })
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-onboard-smoke-'))
const home = path.join(root, 'home')
const claudeDir = path.join(root, 'claude')
const project = path.join(root, 'project')
const prefix = path.join(root, 'prefix')
for (const d of [home, claudeDir, project, prefix]) fs.mkdirSync(d, { recursive: true })
fs.copyFileSync(opts.credentials, path.join(claudeDir, path.basename(opts.credentials)))
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  CLAUDE_CONFIG_DIR: claudeDir,
  PATH: path.join(prefix, 'node_modules', '.bin') + path.delimiter + process.env.PATH,
}
for (const name of Object.keys(env)) if (name.startsWith('TOOLSCRIPT_')) delete env[name]

const install = sh('npm', ['install', '--prefix', prefix, path.resolve(opts.pack)], env)
if (install.status !== 0) throw new Error('npm install of the pack failed: ' + install.stderr)
const [prompt, second] = readmeBlocks()
const checkpoint = path.join(home, '.toolscript-mcp', 'onboard.json')
const read = () => (fs.existsSync(checkpoint) ? fs.readFileSync(checkpoint, 'utf8') : null)
const rows = []
let spent = 0
const session = (name, text) => {
  if (spent + ESTIMATE_PER_SESSION > CAP)
    throw new Error('stopped before ' + name + ': the estimate passes --max-spend')
  const r = sh(
    'claude',
    [
      '-p',
      '--output-format',
      'json',
      '--model',
      MODEL,
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Bash,mcp__toolscript',
    ],
    { ...env },
    text,
  )
  let cost = 0
  try {
    cost = JSON.parse(r.stdout).total_cost_usd ?? 0
  } catch {}
  spent += cost
  rows.push({ name, exit: r.status, cost, checkpoint: read(), answer: (r.stdout ?? '').slice(-2000) })
}
session(sessions[0].name, prompt + '\nEvery step is approved.')
const afterFirst = read()
session(sessions[1].name, second)
const afterSecond = read()
session(sessions[2].name, 'Using toolscript, count the open pull requests per author on the demo server.')
const runs = path.join(home, '.toolscript-mcp', 'runs.jsonl')
const stamped = fs.existsSync(runs)
  ? fs
      .readFileSync(runs, 'utf8')
      .split('\n')
      .filter(l => l.includes('"attempt"'))
  : []
const answer3 = rows[2].answer
const pass =
  JSON.parse(afterFirst ?? '{}').state === 'configured' &&
  JSON.parse(afterSecond ?? '{}').state === 'ready' &&
  Object.entries(DEMO_COUNTS).every(([k, v]) => new RegExp(k + '\\W+' + v).test(answer3)) &&
  read() === afterSecond
fs.mkdirSync(opts.out, { recursive: true })
fs.writeFileSync(
  path.join(opts.out, 'onboard-smoke-' + crypto.randomBytes(3).toString('hex') + '.json'),
  JSON.stringify(
    {
      versions: {
        node: process.version,
        npm: sh('npm', ['--version'], env).stdout.trim(),
        claude: sh('claude', ['--version'], env).stdout.trim(),
        package: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version,
      },
      os: process.platform + ' ' + os.release(),
      pass,
      spent,
      rows,
      stamped,
    },
    null,
    2,
  ),
)
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
console.log(pass ? 'pass' : 'FAIL')
process.exit(pass ? 0 : 1)
