// One process of tests/gain-history-proc.test.ts. Its zone is the TZ of its environment, set by the parent at spawn.
// Modes (arguments after the mode), each answers with one JSON line on stdout:
//   append <home> <prefix> <count> <maxBytes>   appends measured lines `<prefix>-<n>`: { ok: [n...], errors: [text...] }
//   probe                                        { offset, day } of 2026-03-07T23:30:00Z: how this process cuts a day
//   fold <home> <nowISO> <line>                  appends `line` with a tiny rotation size, so the log folds: { errors }
//   rows <home> <nowISO> <days>                  { rows } of the window, as `gain` reads them

import { readGainRows } from '../src/host/gain.ts'
import { localDay } from '../src/host/gainstore.ts'
import { appendRunLog } from '../src/host/runlog.ts'

const [mode = '', ...rest] = process.argv.slice(2)
const say = (value: unknown) => void process.stdout.write(`${JSON.stringify(value)}\n`)

if (mode === 'probe') {
  const t = new Date('2026-03-07T23:30:00Z')
  say({ offset: t.getTimezoneOffset(), day: localDay(t) })
} else if (mode === 'append') {
  const [home = '', prefix = '', count = '0', maxBytes = '1200'] = rest
  const ok: number[] = []
  const errors: string[] = []
  for (let n = 0; n < Number(count); n++) {
    const line = `${JSON.stringify({
      time: new Date().toISOString(),
      id: `${prefix}-${n}`,
      ms: 1,
      ending: 'done',
      chars: 1,
      calls: [{ tool: 'mcp__github__list_issues', decision: 'allow', ms: 1, ok: true }],
      gain: { downstreamBytes: 1000 + n, returnedBytes: 10 },
    })}\n`
    const before = errors.length
    await appendRunLog(home, line, e => errors.push(e), { maxBytes: Number(maxBytes) })
    if (errors.length === before) ok.push(n)
  }
  say({ ok, errors })
} else if (mode === 'fold') {
  const [home = '', nowText = '', line = ''] = rest
  const errors: string[] = []
  await appendRunLog(home, `${line}\n`, e => errors.push(e), { maxBytes: 10, now: () => new Date(nowText) })
  say({ errors })
} else if (mode === 'rows') {
  const [home = '', nowText = '', days = '90'] = rest
  const { rows, unreadable } = await readGainRows(home, new Date(nowText), Number(days))
  say({ rows, unreadable })
} else {
  throw new Error(`unknown mode ${mode}`)
}
