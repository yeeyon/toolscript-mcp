// A host of its own for tests/childtransport-cmd.test.ts, so a test sees what is left when a host is gone.
// `held <shim.cmd> <pid file>`: starts the server, closes the transport as a host that ends does, and exits at once. The
// tree kill starts only after 2.5 s.
// `killed <pid>`: starts the tree kill of a process of the test, and is gone at once.
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { endTree } from '../src/host/broker.ts'
import { ChildTransport } from '../src/host/childtransport.ts'

const [mode, target, pidFile] = process.argv.slice(2) as ['held' | 'killed', string, string]
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
if (mode === 'killed') {
  void endTree({ pid: Number(target), exitCode: null, signalCode: null } as ChildProcess)
  process.exit(0)
}
const transport = new ChildTransport({
  command: target,
  args: [],
  env: {},
  kill: async proc => {
    await sleep(2500)
    return endTree(proc)
  },
})
await transport.start()
while (!fs.existsSync(pidFile)) await sleep(25)
transport.hurry()
await transport.close()
process.exit(0)
