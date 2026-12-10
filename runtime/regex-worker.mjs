// The worker thread of Workspace `search` with `regex: true` (issue #332). Fixed code with Node built-ins only. It gets a
// pattern list, the flags and the text of one file that the walk opened and proved, and answers the places that match. It
// reads no file and writes nothing to stdout or stderr. The host ends it when a scan runs too long (a pattern can backtrack
// with no end), when it is idle and at close. One message in, one message out, never more than one job at a time.
import { parentPort } from 'node:worker_threads'

// Calls `on(index)` for each non-empty match of `re` (a `g` regular expression) in `line`. An empty match is no match: the
// scan goes on one unit later. `on` returns false to stop.
const each = (re, line, on) => {
  re.lastIndex = 0
  for (let m = re.exec(line); m !== null; m = re.exec(line)) {
    if (m[0] === '') re.lastIndex++
    else if (on(m.index) === false) return
  }
}

const scan = ({ patterns, flags, text, kind, cap }) => {
  const regexes = patterns.map(p => new RegExp(p, flags))
  const counts = patterns.map(() => 0)
  const hits = []
  let found = false
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
    for (let t = 0; t < regexes.length; t++) {
      if (kind === 'matches' && counts[t] >= cap) continue
      each(regexes[t], line, at => {
        counts[t]++
        if (kind === 'files') return ((found = true), false)
        if (kind === 'matches') {
          hits.push(t, i + 1, at + 1)
          return counts[t] < cap
        }
        return true
      })
      if (found) return { found, hits, counts }
    }
    if (kind === 'matches' && counts.every(c => c >= cap)) break
  }
  return { found, hits, counts }
}

parentPort.on('message', job => {
  try {
    parentPort.postMessage({ id: job.id, ...scan(job) })
  } catch {
    parentPort.postMessage({ id: job.id, failed: true })
  }
})
