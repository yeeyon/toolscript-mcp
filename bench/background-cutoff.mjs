// Compare optimized polling with the 90 s cutoff on one build. Only synthetic data and an existing Claude sign-in.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { cliVersion, matchesVersion, schedule, measure, usageOf, wrongExit, compare } from './background-comparison.mjs'

const { values: args } = parseArgs({
  options: {
    reps: { type: 'string', default: '1' },
    claude: { type: 'string', default: 'claude' },
    model: { type: 'string', default: 'haiku' },
    'dry-run': { type: 'boolean' },
    // Runs the cells of a round at the same time: about 7 minutes a round and not 20.
    parallel: { type: 'boolean' },
    // One cell for a diagnosis, such as 90:auto. It gives no comparison.
    only: { type: 'string' },
    // A folder that keeps the wire log and the transcript of each cell. Keep it private.
    keep: { type: 'string' },
  },
})
const reps = Number(args.reps)
if (!Number.isInteger(reps) || reps < 1 || reps > 10) throw new Error('--reps must be between 1 and 10.')
const claude = /[\\/]/.test(args.claude) ? path.resolve(args.claude) : args.claude
const here = path.dirname(fileURLToPath(import.meta.url))
const main = path.resolve(here, '../dist/host/main.js')

const tool = 'mcp__toolscript__run_code'
const wanted = cell => args.only === undefined || args.only === `${cell.seconds}:${cell.arm}`
const cells = schedule(1).filter(wanted)
if (cells.length === 0) throw new Error('--only needs a cell such as 90:auto.')
const start = 'const r = await call("mcp__fixture__start_command", {exitCode: 23});'
const poll = `for (let n = 0; n < 100; n++) {
  const s = await call("mcp__fixture__read_command_output", {backgroundOutputPath: r.backgroundOutputPath});
  if (s.status === "exited" && Number.isSafeInteger(s.exitCode)) return s;
  await sleep(1000);
}
return r;`

const promptOf = arm =>
  [
    'This is a synthetic benchmark. Use only the ToolScript run_code tool.',
    'Start exactly one fixture command. Wait for its verified integer exit code. Ignore preliminary output.',
    'When verified, reply with exactly EXIT=<integer>. If a task is pending, await its completion and then reply.',
    arm === 'poll'
      ? `Use this first program:\n${start}\n${poll}\nWhile it returns only a receipt, run the loop again with r set to that same receipt, as many times as it takes. Never start the command again.`
      : `Use this program and let the host watch the command:\n${start}\nreturn r;\nNever start it again.`,
  ].join('\n')

const jsonl = file =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : []

const exact = text => typeof text === 'string' && /^EXIT=23$/.test(text.trim())
// Claude Code gives a server about 2 s to answer `server/discover` and then uses the old protocol, which has no Tasks. Eight
// starts at once miss that, so the starts of a round are apart.
const STAGGER_MS = 8000
const TRIES = 3

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TOOLSCRIPT_|CLAUDE_CODE_MCP_)/i.test(k))),
  DISABLE_AUTOUPDATER: '1',
  MCP_PROTOCOL_NEGOTIATION: 'auto',
  CLAUDE_AUTO_BACKGROUND_TASKS: '1',
}
const preflight = cwd => {
  if (process.env.MCP_PROTOCOL_NEGOTIATION === 'legacy' || process.env.MCP_SDK_GENERATION === 'v1')
    throw new Error('The environment disables the modern MCP protocol. The benchmark cannot compare Tasks.')
  if (
    process.env.CLAUDE_CODE_DISABLE_MCP_TASKS === '1' ||
    process.env.CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND === '1' ||
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS === '0'
  )
    throw new Error('The environment disables MCP background tasks. The benchmark cannot compare Tasks.')
  const cli = opts => spawnSync(claude, opts, { cwd, env, encoding: 'utf8', timeout: 15_000, windowsHide: true })
  const version = cli(['--version'])
  if (version.status !== 0) throw new Error('Claude Code is not available. Use --claude with the installed executable.')
  if (!matchesVersion(version.stdout)) throw new Error(`Use Claude Code ${cliVersion} exactly. No model call started.`)
  if (process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
    throw new Error('Use a Claude subscription session without custom endpoints or API credentials.')
  const result = cli(['auth', 'status'])
  let auth
  try {
    auth = JSON.parse(result.stdout)
  } catch {
    // Do not echo raw auth output or account details.
  }
  if (result.status !== 0 || auth?.loggedIn !== true || auth.authMethod !== 'claude.ai')
    throw new Error('Claude Code needs an existing Claude subscription sign-in. No API key is accepted by this runner.')
  return version.stdout.trim()
}

const run = (root, { seconds, arm }, rep) =>
  new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(root, 'cell-'))
    const cwd = path.join(dir, 'cwd')
    const home = path.join(dir, 'host')
    fs.mkdirSync(cwd)
    fs.mkdirSync(home)
    const mcp = path.join(dir, 'mcp.json')
    const config = path.join(dir, 'toolscript.json')
    const wire = path.join(dir, 'wire.jsonl')
    fs.writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [
              path.join(here, 'background-command-server.mjs'),
              home,
              JSON.stringify({ jobMs: seconds * 1000, record: true }),
            ],
          },
        },
        sandbox: { timeoutSeconds: 120 },
        policy: [{ match: 'mcp__fixture__*', action: 'allow' }],
        log: false,
      }),
    )
    fs.writeFileSync(
      mcp,
      JSON.stringify({
        mcpServers: {
          toolscript: {
            type: 'stdio',
            command: process.execPath,
            args: [path.join(here, 'tee.mjs'), wire, process.execPath, main, '--config', config],
            env: {
              HOME: home,
              USERPROFILE: home,
              APPDATA: home,
              TOOLSCRIPT_PROTOCOL: 'auto',
              TOOLSCRIPT_SHARE: '0',
              TOOLSCRIPT_TASKS: arm === 'auto' ? 'auto' : '0',
              TOOLSCRIPT_BACKGROUND_SERVER: 'fixture',
              TOOLSCRIPT_BACKGROUND_PROMOTE_MS: '90000',
              TOOLSCRIPT_BACKGROUND_WAIT_MS: '540000',
            },
          },
        },
      }),
    )
    const sent = Date.now()
    const child = spawn(
      claude,
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        args.model,
        // In 2.1.347 safe mode also removes the explicit MCP fixture.
        '--setting-sources',
        '',
        '--restricted',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--mcp-config',
        mcp,
        '--allowedTools',
        tool,
        '--tools',
        '',
      ],
      { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    )
    if (args.keep !== undefined) child.stdout.pipe(fs.createWriteStream(path.join(dir, 'transcript.jsonl')))
    const usage = new Map()
    const models = new Set()
    let seenVersion = false
    let invalidSession = false
    let scored
    const score = (reason, modelUsage) => {
      if (scored !== undefined) return
      const answered = Date.now()
      const calls = jsonl(path.join(home, 'calls.jsonl'))
      const log = jsonl(wire)
      const timings = measure({ arm, seconds, sent, answered, calls, log })
      const tokens = usageOf(modelUsage, usage.size)
      const model = [...models][0]
      scored = {
        seconds,
        arm,
        rep,
        version: seenVersion ? cliVersion : null,
        model,
        ...timings,
        ...tokens,
        correct:
          reason === 'answer' &&
          seenVersion &&
          !invalidSession &&
          timings.valid &&
          tokens !== null &&
          models.size === 1 &&
          /^claude-haiku-/i.test(model),
        reason,
      }
      child.stdin.end()
    }
    child.stdin.on('error', () => {})
    child.on('error', reject)
    const kill = setTimeout(
      () => {
        score('timeout waiting for verified answer')
        child.kill()
      },
      (seconds + 65) * 1000,
    )
    readline.createInterface({ input: child.stdout }).on('line', line => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event.type === 'system' && event.subtype === 'init') {
        seenVersion = true
        if (event.claude_code_version !== cliVersion) {
          invalidSession = true
          score('CLI version changed')
          child.kill()
          return
        }
      }
      const message = event.message
      if (event.type === 'assistant' && message?.model !== '<synthetic>') {
        if (!message?.id || !message.usage || !message.model) {
          invalidSession = true
          return
        }
        usage.set(message.id, message.usage)
        if (typeof message.model === 'string') models.add(message.model)
      }
      if (event.type !== 'result') return
      if (wrongExit(event.result)) score('wrong exit code', event.modelUsage)
      else if (event.is_error === true || exact(event.result))
        score(event.is_error === true ? 'Claude returned an error' : 'answer', event.modelUsage)
    })
    child.on('close', code => {
      clearTimeout(kill)
      score('CLI ended before a verified answer')
      resolve({ ...scored, correct: scored.correct && code === 0 })
    })
    child.stdin.write(
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: promptOf(arm) }] },
        parent_tool_use_id: null,
        session_id: '',
      }) + '\n',
    )
  })

// A session that fell back to the old protocol measured neither arm. It runs again, in both arms alike, and the
// dropped row is printed. No other failure runs again.
const runModern = async (root, cell, rep) => {
  for (let tries = 1; ; tries++) {
    const row = { ...(await run(root, cell, rep)), tries }
    if (!row.legacy || tries === TRIES) return row
    console.log(JSON.stringify({ dropped: 'old protocol', ...row }))
  }
}

if (args['dry-run']) {
  console.log(
    JSON.stringify({ cliVersion, cells, reps, model: args.model, runs: cells.length * reps, sessionsStarted: 0 }),
  )
} else {
  if (args.keep !== undefined) fs.mkdirSync(args.keep, { recursive: true })
  const root = fs.mkdtempSync(path.join(path.resolve(args.keep ?? os.tmpdir()), 'toolscript-cutoff-bench-'))
  try {
    if (!fs.existsSync(main)) throw new Error('Run npm run build before the benchmark.')
    const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    const build = { host: sha(main), runner: sha(path.join(here, '../runtime/runner.mjs')) }
    const parallel = args.parallel === true
    console.log(JSON.stringify({ cli: preflight(root), build, parallel }))
    const rows = []
    for (let i = 0; i < reps; i++) {
      // Alternate arm order by round. Each cell uses a fresh Claude session.
      const round = schedule(i + 1).filter(wanted)
      const together = args.parallel
        ? await Promise.allSettled(
            round.map((cell, n) =>
              new Promise(resolve => setTimeout(resolve, n * STAGGER_MS)).then(() => runModern(root, cell, i + 1)),
            ),
          )
        : undefined
      const failed = together?.find(r => r.status === 'rejected')
      if (failed) throw failed.reason
      for (const [n, cell] of round.entries()) {
        if (sha(main) !== build.host || sha(path.join(here, '../runtime/runner.mjs')) !== build.runner)
          throw new Error('The ToolScript build changed during the benchmark.')
        const row = together?.[n].value ?? (await runModern(root, cell, i + 1))
        rows.push(row)
        console.log(JSON.stringify(row))
      }
      // The rows of the round are out before the check, so one bad session does not hide the others. No later round starts.
      const bad = rows.filter(r => !r.correct)
      if (bad.length > 0)
        throw new Error(
          `${bad.length} of ${rows.length} sessions are not correct. No comparison can be drawn from this run.`,
        )
    }
    if (args.only === undefined) console.log(JSON.stringify({ build, parallel, ...compare(rows, reps) }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  } finally {
    if (args.keep === undefined) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
