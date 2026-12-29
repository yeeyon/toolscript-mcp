// Preload for the memory turns of `scripts/stress.mjs baseline` (idleGcEnv), in each process that inherits NODE_OPTIONS: the
// bench, its hosts and the broker. Before the idle sample it runs a full collection, so every process is read in one state.
// Without it a host whose memory reducer had not finished held up to 19 MB more (V8 pages and the glibc heap), and how many
// of the 6 hosts were in that state moved the sharing cost by 6 MB a host between turns of one build. It writes its pid to
// IDLE_GC_LOG after the collection, so a sample with a host that was not collected is not judged.
const fs = require('node:fs')

if (require('node:worker_threads').isMainThread && process.env.IDLE_GC_LOG) {
  setTimeout(
    () => {
      for (let i = 0; i < 2; i++) globalThis.gc({ execution: 'sync', type: 'major', flavor: 'last-resort' })
      fs.appendFileSync(process.env.IDLE_GC_LOG, process.pid + '\n')
    },
    Number(process.env.IDLE_GC_AFTER_MS ?? 20_000),
  ).unref()
}
