// What sharing saves on the 2026-07-28 era (#154 PR 12, gate G11), with no host and no model: N raw links (tests/broker-raw.ts)
// on the built broker, one child of tests/modern-server.mjs, against N direct children of the same server. A `legacy` arm
// attaches a legacy entry to the dual kind (a 2025 session), an `auto` arm attaches an auto entry to the modern kind (a
// 2026-07-28 session). The host process costs the same in both arms and is not counted. Run `npm run build` first:
//
//   node --experimental-strip-types bench/memory-raw.ts [--counts 1,6] [--runs 3]
//
// Private bytes are the commit charge on Windows and the resident set elsewhere. One trial at a time, on a temp HOME.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { getDefaultEnvironment } from '../tests/sdk.mjs'
import { brokerFolder } from '../src/core/paths.ts'
import type { Entry } from '../src/core/broker.ts'
import { alive, privateBytes, until } from '../tests/broker-rig.ts'
import { rawLink, type Raw } from '../tests/broker-raw.ts'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BROKER = path.join(ROOT, 'dist', 'host', 'broker.js')
const PEER = path.join(ROOT, 'tests', 'modern-server.mjs')
const { values } = parseArgs({
  options: { counts: { type: 'string', default: '1,6' }, runs: { type: 'string', default: '3' } },
})
const counts = values.counts!.split(',').map(Number)
const runs = Number(values.runs)
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toolscript-memory-raw-')))
process.env.TOOLSCRIPT_BROKER_IDLE_MS = '1000'

type Arm = 'legacy' | 'auto'
const entryOf = (arm: Arm): Entry => ({
  command: process.execPath,
  args: [PEER, arm === 'auto' ? 'modern' : 'dual'],
  env: { ...getDefaultEnvironment() },
  folder: root,
  ...(arm === 'auto' && { protocol: 'auto' as const }),
})
const pidOf = async (link: Raw, arm: Arm): Promise<number> => {
  const params = { name: 'echo', arguments: {} }
  let answer: { result: { content: { text: string }[] } }
  if (arm === 'auto') answer = (await link.client.request('tools/call', params)) as typeof answer
  else {
    await link.client.legacyOpen()
    answer = (await link.client.legacyRequest('tools/call', params)) as typeof answer
  }
  return (JSON.parse(answer.result.content[0]!.text) as { pid: number }).pid
}
const settle = (ms: number) => new Promise(r => setTimeout(r, ms))
const sum = (xs: (number | undefined)[]): number => xs.reduce<number>((n, x) => n + (x ?? 0), 0)

/** One trial: bytes and processes of the broker and its children with n links. */
const shared = async (arm: Arm, n: number) => {
  const home = fs.mkdtempSync(path.join(root, 'h-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  const links = await Promise.all(Array.from({ length: n }, () => rawLink(home, BROKER, entryOf(arm))))
  const pids = new Set(await Promise.all(links.map(l => pidOf(l, arm))))
  const log = fs.readFileSync(path.join(brokerFolder(home), 'broker.log'), 'utf8')
  const broker = [...log.matchAll(/start pid (\d+)/g)].map(m => Number(m[1])).at(-1)!
  await settle(1500)
  const bytes = sum([privateBytes(broker), ...[...pids].map(p => privateBytes(p))])
  for (const l of links) l.close()
  await until('the broker leaves', () => !alive(broker), 15_000)
  return { children: pids.size, processes: 1 + pids.size, bytes }
}
/** n direct children of the same server, as n sessions without sharing would start. */
const direct = async (n: number) => {
  const kids = Array.from({ length: n }, () =>
    spawn(process.execPath, [PEER, 'dual'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }),
  )
  await settle(1500)
  const bytes = sum(kids.map(k => privateBytes(k.pid!)))
  for (const k of kids) k.kill()
  await Promise.all(kids.map(k => new Promise(r => (k.exitCode !== null ? r(0) : k.once('exit', r)))))
  return { children: n, processes: n, bytes }
}
const mb = (b: number): string => (b / 1048576).toFixed(1)
const spread = (xs: number[]): string => `${mb(Math.min(...xs))} to ${mb(Math.max(...xs))}`
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

const rows: string[] = []
try {
  const direct1: number[] = []
  const trial: Record<string, { bytes: number[]; children: number[] }> = {}
  for (let run = 0; run < runs; run++) {
    direct1.push((await direct(1)).bytes)
    for (const arm of ['legacy', 'auto'] as const)
      for (const n of counts) {
        const t = await shared(arm, n)
        const slot = (trial[`${arm} ${n}`] ??= { bytes: [], children: [] })
        slot.bytes.push(t.bytes)
        slot.children.push(t.children)
        console.error(`run ${run + 1} ${arm} N=${n}: ${t.processes} processes, ${mb(t.bytes)} MB, ${t.children} child`)
      }
  }
  rows.push(`direct one session: ${mb(median(direct1))} MB (runs ${spread(direct1)})`)
  for (const arm of ['legacy', 'auto'] as const) {
    const one = median(trial[`${arm} 1`]!.bytes)
    for (const n of counts) {
      const t = trial[`${arm} ${n}`]!
      const saving = t.bytes.map(b => n * one - b)
      rows.push(
        `${arm} N=${n}: children ${[...new Set(t.children)].join('/')}, broker+children ${mb(median(t.bytes))} MB (runs ${spread(t.bytes)}), saving vs N x one-session ${mb(median(saving))} MB (runs ${spread(saving)})`,
      )
    }
  }
  for (const n of counts) rows.push(`N=${n} direct children: ${mb((await direct(n)).bytes)} MB`)
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
console.log(rows.join('\n'))
