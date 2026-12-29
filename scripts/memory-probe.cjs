// Preload for the memory turns of `scripts/stress.mjs baseline` (memoryEnv), in each process that inherits NODE_OPTIONS: the
// bench, its hosts and the broker. Shortly before the idle sample it writes one line to MEMORY_PROBE_LOG with its pid and
// process.memoryUsage(), on Linux also the private dirty KB of the glibc `[heap]` and of its largest anonymous maps. The
// lines go to baseline.json and no row judges them: they show where a process that reads heavier holds its memory.
const fs = require('node:fs')

const maps = () => {
  let heapKb = 0
  const anonKb = []
  for (const block of fs.readFileSync('/proc/self/smaps', 'utf8').split(/\n(?=[0-9a-f]+-[0-9a-f]+ )/)) {
    const name = block.slice(0, block.indexOf('\n')).split(/\s+/).slice(5).join(' ')
    const kb = Number(/^Private_Dirty:\s+(\d+)/m.exec(block)?.[1] ?? 0)
    if (name === '[heap]') heapKb += kb
    else if (name === '') anonKb.push(kb)
  }
  return { heapKb, anonKb: anonKb.sort((a, b) => b - a).slice(0, 5) }
}

if (require('node:worker_threads').isMainThread && process.env.MEMORY_PROBE_LOG) {
  setTimeout(
    () => {
      const usage = process.memoryUsage()
      const smaps = process.platform === 'linux' ? maps() : {}
      fs.appendFileSync(process.env.MEMORY_PROBE_LOG, JSON.stringify({ pid: process.pid, usage, ...smaps }) + '\n')
    },
    Number(process.env.MEMORY_PROBE_MS ?? 28_000),
  ).unref()
}
