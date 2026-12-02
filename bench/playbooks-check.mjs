// The free check of the playbook POC (decision 050, bar item 5): each program of bench/playbooks/*/SKILL.md runs through the built
// host against the bench fake server, with no model and no spend, and the own check of its task passes. It also checks that a
// skill holds its marker line and no answer of a task.
//
//   node bench/playbooks-check.mjs [--head DIR]      (run `npm run build` first)

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { HINT_SKILL, PLAYBOOK_OF, homeEnv, readBuild, toolscriptEntry } from './arms.mjs'
import { BENCH_HINT, HIGHEST_ALL, OLD_PAYMENTS_ERRORS, POC_TASKS, TASKS } from './data.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { head } = parseArgs({ options: { head: { type: 'string' } } }).values
const build = readBuild(head ?? REPO)
if (build.error) {
  console.error(build.error)
  process.exit(2)
}

// The program of a skill: its one js block.
const programOf = text => /```js\n([\s\S]*?)\n```/.exec(text)?.[1]

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'playbook-check-'))
const log = path.join(tmp, 'calls.jsonl')
const home = path.join(tmp, 'home')
fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
const config = path.join(tmp, 'toolscript.json')
fs.writeFileSync(
  config,
  JSON.stringify({
    mcpServers: {
      bench: { command: 'node', args: [path.join(REPO, 'bench', 'fake-server.mjs')], env: { BENCH_LOG: log } },
    },
    policy: [{ match: 'mcp__bench__*', action: 'allow' }],
  }),
)

// One host over stdio with raw JSON-RPC lines, started for each program: the fake server numbers its tickets from INC-101 in each
// process, as it does in a run of the bench. The first SDK and SDK v2 are not needed.
const startHost = async () => {
  const entry = toolscriptEntry(build, config, homeEnv(home))
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...entry.env },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  })
  const waiting = new Map()
  let buffer = ''
  child.stdout.on('data', d => {
    buffer += d
    for (let i; (i = buffer.indexOf('\n')) >= 0; ) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      try {
        const msg = JSON.parse(line)
        waiting.get(msg.id)?.(msg)
      } catch {
        // not a JSON line
      }
    }
  })
  let next = 1
  const send = (method, params) =>
    new Promise(resolve => {
      const id = next++
      waiting.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'playbooks-check', version: '0' },
  })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  return {
    send,
    close: () => {
      child.stdin.end()
      setTimeout(() => child.kill(), 3000).unref()
    },
  }
}

const callsOf = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []
const runProgram = async (host, code) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await host.send('tools/call', { name: 'run_code', arguments: { code } })
    const text = reply.result?.content?.map(c => c.text).join('') ?? JSON.stringify(reply.error)
    if (!/still connecting/i.test(text)) return { text, isError: reply.result?.isError === true }
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error('bench server did not connect')
}

let failed = 0
for (const [taskId, name] of Object.entries(PLAYBOOK_OF)) {
  const task = [...TASKS, ...POC_TASKS].find(t => t.id === taskId)
  const skill = fs.readFileSync(path.join(REPO, 'bench', 'playbooks', name, 'SKILL.md'), 'utf8')
  const program = programOf(skill)
  const problems = []
  if (!new RegExp(`^name: ${name}$`, 'm').test(skill)) problems.push('frontmatter name differs from the folder')
  if (program === undefined) problems.push('no js block')
  else if (!program.split('\n').some(l => l.trim() === `// playbook ${name}`)) problems.push('no marker line')
  // An answer of a task must never be inside a skill.
  for (const secret of ['INC-101', 'OPS-77', String(HIGHEST_ALL), String(OLD_PAYMENTS_ERRORS), 'payments, 1940'])
    if (new RegExp(`(^|[^\\w-])${secret}([^\\w]|$)`).test(skill)) problems.push(`holds an answer: ${secret}`)
  let verdict = ''
  if (program !== undefined) {
    fs.rmSync(log, { force: true })
    const host = await startHost()
    const { text, isError } = await runProgram(host, program)
    host.close()
    // The answer is the returned value: the text before the footer of run_code.
    const answer = text.split(/\n\n--- /)[0]
    const calls = callsOf()
    const ok = !isError && task.check(answer, calls)
    if (!ok) problems.push(`task check failed: ${answer.slice(0, 300)}`)
    verdict = `calls ${calls.map(c => c.tool).join(',')}; answer ${answer.replace(/\s+/g, ' ').slice(0, 120)}`
  }
  if (problems.length > 0) failed++
  console.log(
    `${problems.length === 0 ? 'PASS' : 'FAIL'} ${taskId} (${name}): ${verdict}${problems.map(p => `\n  - ${p}`).join('')}`,
  )
}
// The skill of the hint-as-skill arm holds the facts of BENCH_HINT, bullet for bullet, and no program.
{
  const skill = fs.readFileSync(path.join(REPO, 'bench', 'hintskill', HINT_SKILL, 'SKILL.md'), 'utf8')
  const bullets = BENCH_HINT.split('\n').filter(l => l.startsWith('- '))
  const problems = [
    ...bullets.filter(b => !skill.includes(b)).map(b => `missing bullet: ${b.slice(0, 40)}`),
    ...(skill.includes('```') || /call\(/.test(skill) ? ['holds a program'] : []),
    ...(new RegExp(`^name: ${HINT_SKILL}$`, 'm').test(skill) ? [] : ['frontmatter name differs']),
  ]
  if (problems.length > 0) failed++
  console.log(
    `${problems.length === 0 ? 'PASS' : 'FAIL'} ${HINT_SKILL}: the ${bullets.length} bullets of BENCH_HINT, no program${problems.map(p => `\n  - ${p}`).join('')}`,
  )
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(failed === 0 ? 'all programs pass their task check' : `${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
