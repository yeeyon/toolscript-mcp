// Stands in for the gh command in tests/release-gate.test.ts: node --import this file, then the script. FAKE_GH is the mode,
// FAKE_GH_LOG a file that gets one JSON line of arguments for each call. No network, no gh.
//   down:  every call fails with HTTP 401
//   flaky: the first call fails with HTTP 502, every later call answers an empty list
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const real = cp.spawnSync
cp.spawnSync = (command, args, options) => {
  if (command !== 'gh') return real(command, args, options)
  fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\n')
  const calls = fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').length
  if (process.env.FAKE_GH === 'down') return { status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)\n' }
  if (process.env.FAKE_GH === 'flaky' && calls === 1)
    return { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)\n' }
  return {
    status: 0,
    stdout: JSON.stringify({ total_count: 0, workflow_runs: [], jobs: [], artifacts: [] }),
    stderr: '',
  }
}
syncBuiltinESMExports()
