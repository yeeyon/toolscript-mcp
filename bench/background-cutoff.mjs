// Compare optimized polling with the 90 s cutoff on one build. Only synthetic data and an existing Claude sign-in.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    reps: { type: 'string', default: '1' },
    claude: { type: 'string', default: 'claude' },
    model: { type: 'string', default: 'haiku' },
    'dry-run': { type: 'boolean' },
  },
})
const reps = Number(args.reps)
if (!Number.isInteger(reps) || reps < 1 || reps > 10) throw new Error('--reps must be between 1 and 10.')
const claude = /[\\/]/.test(args.claude) ? path.resolve(args.claude) : args.claude
const here = path.dirname(fileURLToPath(import.meta.url))
const main = path.resolve(here, '../dist/host/main.js')
const tasks = 'io.modelcontextprotocol/tasks'
const tool = 'mcp__toolscript__run_code'
const cells = [30, 180].flatMap(seconds => ['poll', 'cutoff'].map(arm => ({ seconds, arm })))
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
      ? `Use this first program:\n${start}\n${poll}\nIf it returns only a receipt, run the loop again with r set to that same receipt. Never start it again.`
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
const sum = (all, key) => all.reduce((total, usage) => total + (usage[key] ?? 0), 0)
const exact = text => typeof text === 'string' && /^EXIT=23$/.test(text.trim())

const env = { ...process.env, MCP_PROTOCOL_NEGOTIATION: 'auto', CLAUDE_AUTO_BACKGROUND_TASKS: '1' }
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
  if (!version.stdout.startsWith('2.1.345 '))
    console.log('CLI differs from the original 2.1.345. Treat this as a comparison on the installed version.')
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
              TOOLSCRIPT_TASKS: arm === 'cutoff' ? '1' : '0',
              TOOLSCRIPT_BACKGROUND_SERVER: 'fixture',
              TOOLSCRIPT_BACKGROUND_PROMOTE_MS: '90000',
              TOOLSCRIPT_BACKGROUND_WAIT_MS: '540000',
            },
          },
        },
      }),
    )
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
        '--safe-mode',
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
    const usage = new Map()
    const models = new Set()
    let scored
    const score = reason => {
      if (scored !== undefined) return
      const calls = jsonl(path.join(home, 'calls.jsonl'))
      const log = jsonl(wire)
      const started = calls.filter(r => r.event === 'start')
      const exits = calls.filter(r => r.event === 'exit').length
      const handles = log.filter(r => r.for === 'tools/call' && r.resultType === 'task')
      const completed = log.some(r => r.for === 'tasks/get' && r.taskStatus === 'completed')
      const capable = log.some(
        r => r.method === 'tools/call' && r.clientCapabilities?.extensions?.[tasks] !== undefined,
      )
      const firstTaskMs = handles[0] && started[0] ? Date.parse(handles[0].t) - started[0].at : null
      const shape =
        arm === 'cutoff' && seconds === 180
          ? handles.length === 1 && completed && firstTaskMs >= 90_000
          : handles.length === 0
      const all = [...usage.values()]
      const input = sum(all, 'input_tokens')
      const cacheRead = sum(all, 'cache_read_input_tokens')
      const cacheWrite = sum(all, 'cache_creation_input_tokens')
      scored = {
        seconds,
        arm,
        rep,
        promptTokens: input + cacheRead + cacheWrite,
        apiCalls: all.length,
        input,
        cacheRead,
        cacheWrite,
        output: sum(all, 'output_tokens'),
        models: [...models],
        starts: started.length,
        handles: handles.length,
        completed,
        firstTaskMs,
        correct:
          reason === 'answer' &&
          started.length === 1 &&
          exits === 1 &&
          shape &&
          all.length > 0 &&
          (arm !== 'cutoff' || capable) &&
          models.size === 1 &&
          [...models].every(model => /haiku/i.test(model)),
        reason: arm === 'cutoff' && !capable && started.length > 0 ? 'client did not advertise Tasks' : reason,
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
      const message = event.message
      if (event.type === 'assistant' && message?.id && message.usage && message.model !== '<synthetic>') {
        usage.set(message.id, message.usage)
        if (typeof message.model === 'string') models.add(message.model)
      }
      if (event.type === 'result' && (event.is_error === true || exact(event.result)))
        score(event.is_error === true ? 'Claude returned an error' : 'answer')
    })
    child.on('close', () => {
      clearTimeout(kill)
      score('CLI ended before a verified answer')
      resolve(scored)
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

const median = values => {
  const a = [...values].sort((x, y) => x - y)
  return (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2
}

if (args['dry-run']) {
  console.log(JSON.stringify({ cells, reps, model: args.model, runs: cells.length * reps, sessionsStarted: 0 }))
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-cutoff-bench-'))
  try {
    if (!fs.existsSync(main)) throw new Error('Run npm run build before the benchmark.')
    console.log(preflight(root))
    const rows = []
    let model
    for (let i = 0; i < reps; i++) {
      // Alternate arm order by round. Each cell uses a fresh Claude session.
      for (const cell of i % 2 === 0 ? cells : [cells[1], cells[0], cells[3], cells[2]]) {
        const row = await run(root, cell, i + 1)
        rows.push(row)
        console.log(JSON.stringify(row))
        if (!row.correct)
          throw new Error('This cell is invalid. No benchmark conclusion can be drawn from the partial run.')
        model ??= row.models[0]
        if (row.models[0] !== model)
          throw new Error('The Haiku model changed between cells. The comparison is invalid.')
      }
    }
    console.table(
      cells.map(cell => {
        const group = rows.filter(row => row.seconds === cell.seconds && row.arm === cell.arm)
        return {
          ...cell,
          promptTokens: median(group.map(r => r.promptTokens)),
          apiCalls: median(group.map(r => r.apiCalls)),
        }
      }),
    )
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
