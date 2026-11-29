// One start of toolscript-mcp on `auto`, timed from the spawn to the reply to `server/discover`, with a hint folder of 20 files
// of about 2 KB that name the one server of the config (so Skills apply), and Skills on or off (TOOLSCRIPT_SKILLS=0). This is
// the row `skills start` of the baseline of scripts/stress.mjs: it asks what the Skills scan costs a person. Run `npm run build`
// first.
//
//   node scripts/skills-start.mjs --main <main.js> --skills 0|1 [--files 20]
//
// Prints `discover: <ms> ms` and `skills: attached|none`. With --skills 1 and no Skills in the answer it exits 1: a row that
// measured nothing must not pass. A temp HOME holds the files, so no file of the person is read. Node built-ins and the raw
// modern client of tests/modern-client.mjs only.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport } from '../tests/modern-client.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const { values } = parseArgs({
  options: {
    main: { type: 'string' },
    skills: { type: 'string', default: '1' },
    files: { type: 'string', default: '20' },
  },
})
const main = path.resolve(values.main ?? path.join(ROOT, 'dist', 'host', 'main.js'))
const skills = values.skills !== '0'
const files = Number(values.files)
const SKILLS_ID = 'io.modelcontextprotocol/skills'
const NL = String.fromCharCode(10)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-skills-start-'))
const home = path.join(dir, 'home')
const hints = path.join(home, '.toolscript-mcp', 'hints')
fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
fs.mkdirSync(hints, { recursive: true })
const line = '- Notes on the arguments, the result format and the limits of this server, in one line.' + NL
for (let i = 0; i < files; i++) {
  const name = `person-${String(i).padStart(2, '0')}.md`
  fs.writeFileSync(path.join(hints, name), ['---', 'servers: [bench1]', '---', line.repeat(22)].join(NL))
}
const config = path.join(dir, 'config.json')
const fake = { command: process.execPath, args: [path.join(ROOT, 'bench', 'fake-server.mjs')] }
fs.writeFileSync(config, JSON.stringify({ mcpServers: { bench1: fake } }))

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  TOOLSCRIPT_SHARE: '0',
  TOOLSCRIPT_PROTOCOL: 'auto',
}
delete env.TOOLSCRIPT_SKILLS
if (!skills) env.TOOLSCRIPT_SKILLS = '0'

const killTree = pid => {
  if (process.platform === 'win32')
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
}

let code = 0
const t0 = performance.now()
const child = spawn(process.execPath, [main, '--config', config], {
  env,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})
child.stderr.resume()
const exited = new Promise(resolve => child.once('exit', resolve))
const client = createClient(streamTransport(child.stdout, child.stdin), {
  capabilities: CLAUDE_CODE_CAPABILITIES,
  timeoutMs: 60_000,
})
try {
  const reply = await client.discover()
  const ms = performance.now() - t0
  const attached = reply.result?.capabilities?.extensions?.[SKILLS_ID] !== undefined
  console.log(`discover: ${Math.round(ms)} ms`)
  console.log(`skills: ${attached ? 'attached' : 'none'}`)
  if (attached !== skills) code = 1
} catch (error) {
  console.error(`no discover reply: ${error instanceof Error ? error.message : String(error)}`)
  code = 1
} finally {
  client.close()
  const timer = setTimeout(() => killTree(child.pid), 5000)
  await exited
  clearTimeout(timer)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
process.exit(code)
