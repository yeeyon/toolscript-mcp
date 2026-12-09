// Run one isolated stdio host for the task-input benchmark and client smoke.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createClient, streamTransport } from '../tests/modern-client.mjs'

const caps = { elicitation: { form: {} }, extensions: { 'io.modelcontextprotocol/tasks': {} } }
export function startInputHost(parent, main, enabled) {
  const dir = mkdtempSync(path.join(parent, 'host-'))
  const config = path.join(dir, 'config.json')
  const log = path.join(dir, 'calls.jsonl')
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        bench: { command: process.execPath, args: [path.join(import.meta.dirname, 'task-input-server.mjs'), log] },
      },
      policy: [{ match: 'mcp__bench__*', action: 'allow' }],
    }),
  )
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TOOLSCRIPT_')))
  Object.assign(env, {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    TOOLSCRIPT_SHARE: '0',
    TOOLSCRIPT_PROTOCOL: 'auto',
  })
  if (enabled) Object.assign(env, { TOOLSCRIPT_TASKS: '1', TOOLSCRIPT_TASK_ELICIT_SERVER: 'bench' })
  const child = spawn(process.execPath, [path.resolve(main), '--config', config], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exit = new Promise(done => child.once('exit', done))
  child.stderr.pipe(process.stderr)
  const client = createClient(streamTransport(child.stdout, child.stdin), { capabilities: caps, timeoutMs: 15000 })
  const events = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(l => JSON.parse(l))
      : []
  return { client, events, child, exit }
}
