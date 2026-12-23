// A host process for the hard-kill test (issue #149): it runs one task with the real helper of this OS and waits. The
// test kills it with SIGKILL, and then checks that no process of the task stays. It ends by itself in 120 s.
import path from 'node:path'
import { createTaskRunner } from '../src/host/workspace/task.ts'

// A third argument `background` starts the task as `start_task` does.
const [dir, mode, kind] = process.argv.slice(2) as [string, string, string | undefined]
const runner = createTaskRunner({
  valid: [
    {
      name: 'x',
      file: process.execPath,
      args: [path.join(import.meta.dirname, 'task-child.mjs'), 'orphan', dir, mode],
      cwd: dir,
      timeoutMs: 120_000,
      env: { ...process.env } as Record<string, string>,
      proveCwd: async () => {},
      ...(kind === 'background' && { background: true }),
    },
  ],
  invalid: [],
})
const signal = new AbortController().signal
;(kind === 'background' ? runner.start('x', signal) : runner.run('x', signal)).catch(error =>
  process.stderr.write(`run failed: ${(error as Error).message}\n`),
)
setTimeout(() => process.exit(0), 120_000)
