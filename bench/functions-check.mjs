// The free check of the arm toolscript-export (bench of playbook skills, bar rule 24): with no model and no spend, each function of
// bench/functions/ is saved in a fresh home, the real `skills export --to project --apply` of the build writes its skill into a temp cwd, and
// the call block of that exported skill, filled with the arguments of its task, runs through the built host and passes the check of the
// task. It also checks the exported files (the five folders and no other, no program and no answer in a body) and that the run log names
// the function (`functions`, the strict signal of the bench).
//
//   node bench/functions-check.mjs [--head DIR]      (run `npm run build` in DIR first)

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { homeEnv, readBuild, toolscriptEntry } from './arms.mjs'
import { BOOKING_OPEN, HIGHEST_ALL, OLD_PAYMENTS_ERRORS, POC_TASKS, TASKS } from './data.mjs'
import { FUNCTION_OF, callBlockOf, exportInto, fillCall, functionsRan, writeFunctions } from './export-arm.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { head } = parseArgs({ options: { head: { type: 'string' } } }).values
const build = readBuild(head ?? REPO)
if (build.error) {
  console.error(build.error)
  process.exit(2)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'functions-check-'))
const log = path.join(tmp, 'calls.jsonl')
const home = path.join(tmp, 'home')
const cwd = path.join(tmp, 'cwd')
fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
fs.mkdirSync(cwd, { recursive: true })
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

// One host over stdio with raw JSON-RPC lines, started for each function: the fake server numbers its tickets from INC-101 in each process.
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
    clientInfo: { name: 'functions-check', version: '0' },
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
writeFunctions(home)
const exported = exportInto({ build, home, cwd })
if (exported.status !== 0) {
  console.error(`skills export failed (${exported.status}): ${String(exported.stderr).slice(0, 600)}`)
  process.exit(1)
}
const skillsDir = path.join(cwd, '.claude', 'skills')
const folders = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).sort() : []
const want = Object.values(FUNCTION_OF)
  .map(f => `toolscript-${f.skill}`)
  .sort()
const folderProblems = [
  ...want.filter(f => !folders.includes(f)).map(f => `missing folder ${f}`),
  ...folders.filter(f => !want.includes(f)).map(f => `unexpected folder ${f}`),
]
if (folderProblems.length > 0) failed++
console.log(
  `${folderProblems.length === 0 ? 'PASS' : 'FAIL'} export: ${folders.length} skill folders (${folders.join(', ')})${folderProblems.map(p => `\n  - ${p}`).join('')}`,
)

let descriptionChars = 0
for (const [taskId, fn] of Object.entries(FUNCTION_OF)) {
  const task = [...TASKS, ...POC_TASKS].find(t => t.id === taskId)
  const file = path.join(skillsDir, `toolscript-${fn.skill}`, 'SKILL.md')
  const problems = []
  let verdict = ''
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined
  if (text === undefined) problems.push('no SKILL.md')
  else {
    const description = /^description: (.*)$/m.exec(text)?.[1] ?? ''
    // The cap of `skillsOf` counts the folder name and the description itself (`size` in src/core/skillsexport.ts), not the JSON quotes.
    let plainDescription = description
    try {
      plainDescription = JSON.parse(description)
    } catch {}
    descriptionChars += `toolscript-${fn.skill}`.length + plainDescription.length
    if (!new RegExp(`^name: toolscript-${fn.skill}$`, 'm').test(text))
      problems.push('frontmatter name differs from the folder')
    if ((text.match(/```/g) ?? []).length !== 2) problems.push('the body holds more than the call block')
    for (const secret of [
      'INC-101',
      'OPS-77',
      String(HIGHEST_ALL),
      String(OLD_PAYMENTS_ERRORS),
      String(BOOKING_OPEN),
      'payments, 1940',
    ])
      if (new RegExp(`(^|[^\\w-])${secret}([^\\w]|$)`).test(text)) problems.push(`holds an answer: ${secret}`)
    const block = callBlockOf(text)
    if (block === undefined || !block.startsWith(`return await lib.${fn.name}(`))
      problems.push(`no call block of lib.${fn.name}`)
    else {
      const call = fillCall(block, fn.args)
      if (call.includes('…')) problems.push(`a parameter of the call block has no value: ${block}`)
      else {
        fs.rmSync(log, { force: true })
        fs.rmSync(path.join(home, '.toolscript-mcp', 'runs.jsonl'), { force: true })
        const host = await startHost()
        const { text: reply, isError } = await runProgram(host, call)
        host.close()
        // The answer is the returned value: the text before the footer of run_code.
        const answer = reply.split(/\n\n--- /)[0]
        const calls = callsOf()
        // The run log is written when the run ends: give the host a moment after the reply.
        await new Promise(r => setTimeout(r, 300))
        const ran = functionsRan(home)
        if (isError || !task.check(answer, calls)) problems.push(`task check failed: ${answer.slice(0, 300)}`)
        if (!ran.includes(fn.name)) problems.push(`the run log names ${JSON.stringify(ran)}, not ${fn.name}`)
        verdict = `${call}; calls ${calls.map(c => c.tool).join(',')}; answer ${answer.replace(/\s+/g, ' ').slice(0, 110)}; functions ${ran.join(',')}`
      }
    }
  }
  if (problems.length > 0) failed++
  console.log(
    `${problems.length === 0 ? 'PASS' : 'FAIL'} ${taskId} (toolscript-${fn.skill}): ${verdict}${problems.map(p => `\n  - ${p}`).join('')}`,
  )
}
console.log(`names and descriptions that load in every session: ${descriptionChars} characters of the 1,000 allowed`)
fs.rmSync(tmp, { recursive: true, force: true })
console.log(failed === 0 ? 'all functions pass their task check through their exported call block' : `${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
