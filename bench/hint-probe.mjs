// Where does a user hint file reach the model? A no-model probe of the built host (decision 050). The HOME holds BENCH_HINT as
// hints/bench.md, as the hint arm of bench/interactive.mjs writes it, and the config names the server bench. For each protocol
// the probe asks every surface that a model reads and prints which of them hold a sentence of the hint:
// the opening (initialize instructions), tools/list, search_tools, run_code (a good call, a failed call, a call to a missing
// project) and, on 2026-07-28, skills/list and resources/read.
//
//   node bench/hint-probe.mjs        (run `npm run build` first; prints one table, exits 0)

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLAUDE_CODE_CAPABILITIES, createClient, streamTransport } from '../tests/modern-client.mjs'
import { BENCH_HINT } from './data.mjs'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SENTENCES = BENCH_HINT.split('\n')
  .filter(l => l.startsWith('- '))
  .map(l => l.slice(2).split(/(?<=\.)\s/)[0])
const holds = value => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\\"/g, '"')
  return SENTENCES.filter(s => text.includes(s)).length
}

const probe = async (protocol, modern) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hint-probe-'))
  const home = path.join(tmp, 'home')
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  fs.mkdirSync(path.join(home, '.toolscript-mcp', 'hints'), { recursive: true })
  fs.writeFileSync(path.join(home, '.toolscript-mcp', 'hints', 'bench.md'), BENCH_HINT)
  const config = path.join(tmp, 'toolscript.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      mcpServers: { bench: { command: process.execPath, args: [path.join(REPO, 'bench', 'fake-server.mjs')] } },
      policy: [{ match: 'mcp__bench__*', action: 'allow' }],
    }),
  )
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TOOLSCRIPT_SHARE: '0',
  }
  for (const k of Object.keys(env)) if (k.startsWith('TOOLSCRIPT_') && k !== 'TOOLSCRIPT_SHARE') delete env[k]
  if (protocol) env.TOOLSCRIPT_PROTOCOL = protocol
  const child = spawn(process.execPath, [path.join(REPO, 'dist', 'host', 'main.js'), '--config', config], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  })
  const client = createClient(streamTransport(child.stdout, child.stdin), {
    capabilities: modern ? CLAUDE_CODE_CAPABILITIES : {},
    timeoutMs: 60_000,
  })
  const ask = (method, params = {}) => (modern ? client.request(method, params) : client.legacyRequest(method, params))
  const rows = []
  const note = (surface, value) => rows.push([surface, holds(value)])
  try {
    if (modern) note('server/discover', await client.discover())
    else note('initialize (instructions)', await client.legacyOpen())
    note('tools/list', await ask('tools/list'))
    const run = async (name, code) => {
      for (let i = 0; i < 4; i++) {
        const reply = await ask('tools/call', { name: 'run_code', arguments: { code } })
        if (!/still connecting/i.test(JSON.stringify(reply))) return reply
        await new Promise(r => setTimeout(r, 1000))
      }
    }
    note(
      'search_tools "create incident ticket"',
      await ask('tools/call', { name: 'search_tools', arguments: { query: 'create incident ticket' } }),
    )
    note(
      'search_tools "mcp__bench__create_ticket"',
      await ask('tools/call', { name: 'search_tools', arguments: { query: 'mcp__bench__create_ticket' } }),
    )
    note('run_code, a good call', await run('good', "return await call('mcp__bench__create_ticket', { title: 'x' })"))
    note(
      'run_code, a call that fails',
      await run('fail', "return await call('mcp__bench__list_issues', { project: 'NOPE' })"),
    )
    note(
      'run_code, a wrong tool name',
      await run('typo', "return await call('mcp__bench__create_tickets', { title: 'x' })"),
    )
    if (modern) {
      const listed = await ask('skills/list')
      note('skills/list', listed)
      const uri = listed.result?.skills?.[0]?.uri
      rows.push(['skills/list names a skill', listed.result?.skills?.length ?? 0])
      if (uri) note('resources/read of that skill', await ask('resources/read', { uri }))
    } else {
      const listed = await ask('skills/list')
      rows.push(['skills/list', listed.error ? `error ${listed.error.code}` : 'answered'])
    }
  } finally {
    client.close()
    child.stdin.end()
    setTimeout(() => child.kill(), 3000).unref()
  }
  return rows
}

const show = (title, rows) => {
  console.log(`\n${title}\n${rows.map(([s, n]) => `  ${String(n).padEnd(8)} ${s}`).join('\n')}`)
}
console.log(`sentences of the hint looked for: ${SENTENCES.length}. The number is how many of them the surface holds.`)
show('default (legacy), HOME has hints/bench.md', await probe(undefined, false))
show('TOOLSCRIPT_PROTOCOL=auto, a 2026-07-28 client', await probe('auto', true))
process.exit(0)
