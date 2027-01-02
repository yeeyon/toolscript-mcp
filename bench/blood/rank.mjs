// Imported only in the isolated Blood build. The build exposes the same query,
// schema and token helpers used by the production ranker in protocol.ts.
import { readFileSync } from 'node:fs'
import { rankParts } from '../../src/core/protocol.ts'

const {
  rankQuery,
  words,
  trimStop,
  stem,
  ABBREVIATIONS,
  wholeWordRe,
  FILLER,
  splitName,
  nameWords,
  coveredBy,
  joinedIn,
} = rankParts
const wasm = readFileSync(new URL('../../bench/blood/search.wasm', import.meta.url))
const module = new WebAssembly.Module(wasm)
if (WebAssembly.Module.imports(module).length) throw new Error('Expected freestanding Wasm')
const e = new WebAssembly.Instance(module).exports
e.__wasm_call_ctors?.()

// A reusable, bounded scratch buffer. A trap or an over-budget input fails
// the trial. No TypeScript measurements can silently enter the Blood arm.
const MAX_CELLS = 4 * 1024 * 1024
let ptr = 0
let capacity = 0
export let scored = 0
const reserve = bytes => {
  if (bytes <= capacity) return
  if (ptr) e.blood_free(ptr, capacity)
  capacity = 2 ** Math.ceil(Math.log2(bytes))
  ptr = e.blood_alloc(capacity, 16) >>> 0
  if (!ptr) throw new Error('Blood allocation failed')
}

export const rankTools = (tools, query, limit) => {
  if (!tools.length) return []
  const q = rankQuery(query)
  const unicode = /[^\x00-\x7f]/.test(q)
  const qwords = words(q)
  const qset = new Set(qwords)
  const nextReal = Array(qwords.length + 1).fill(qwords.length)
  for (let i = qwords.length - 1; i >= 0; i--) nextReal[i] = FILLER.has(qwords[i]) ? nextReal[i + 1] : i
  const idents = q
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_.-]+/u)
    .map(trimStop)
    .filter(Boolean)
  const hits = new Set()
  const servers = new Map()
  const start = 2 + 4 * qwords.length
  const stride = 4 + qwords.length
  let used = start + stride * tools.length
  if (used > MAX_CELLS) throw new RangeError('Rank frame too large')
  let data = new Uint32Array(Math.max(used, 4096))
  const take = n => {
    const at = used
    used += n
    if (used > MAX_CELLS) throw new RangeError('Rank frame too large')
    if (used > data.length) {
      const larger = new Uint32Array(Math.min(MAX_CELLS, Math.max(data.length * 2, used)))
      larger.set(data)
      data = larger
    }
    return at
  }
  const put = s => {
    const at = take(s.length + 1)
    data[at] = s.length
    for (let i = 0; i < s.length; i++) data[at + 1 + i] = s.charCodeAt(i)
    return at
  }
  // A put can replace the array, so resolve all offsets before writing them.
  data[1] = qwords.length
  const terms = qwords.map((word, i) => {
    const plural = word.endsWith('s')
    const short = plural ? word.slice(0, -1) : word
    const phrase = ABBREVIATIONS.get(short)
    const cut = stem(word)
    const pos = put(word)
    const root = cut === word ? 0 : put(cut)
    data.set([pos, root, Number(FILLER.has(word)), phrase ? (plural ? 2 : 1) : 0], 2 + 4 * i)
    return phrase && { short, plural, phrase, long: phrase.replace(' ', ''), whole: wholeWordRe(short) }
  })
  for (const [r, tool] of tools.entries()) {
    const name = (unicode ? tool.name.normalize('NFC') : tool.name).toLowerCase()
    const { server, short } = splitName(name)
    const desc = (unicode ? tool.description.slice(0, 8192).normalize('NFC') : tool.description).toLowerCase()
    if (!servers.has(server)) servers.set(server, new Set(words(server)))
    const ofServer = servers.get(server)
    const alias = server + '__' + short
    let base = 0
    if (idents.includes(name)) {
      base = 1000
      hits.add(name)
      if (server && idents.includes(alias)) hits.add(alias)
    } else if (server && idents.includes(alias)) {
      base = 900
      hits.add(alias)
    } else if (idents.includes(short) && (idents.length === 1 || /[_.-]/.test(short))) base = 800
    const row = start + r * stride
    const segs = nameWords(tool.name)
    const offsets = segs.map(put)
    const parts = take(1 + segs.length)
    data[parts] = segs.length
    data.set(offsets, parts + 1)
    const title = put(short)
    const description = put(desc)
    data.set([base, title, description, parts], row)
    const covered = coveredBy(tool.values, qwords, nextReal, qset)
    for (const [i, word] of qwords.entries()) {
      let flags = ofServer.has(word) ? 1 : 0
      if (tool.actions?.has(word)) flags |= 2
      if (covered.has(i)) flags |= 4
      const a = terms[i]
      if (a) {
        if (joinedIn(segs, word)) flags |= 8
        if (joinedIn(segs, a.plural ? a.long + 's' : a.long)) flags |= 16
        if (a.plural && (joinedIn(segs, a.short) || joinedIn(segs, a.long))) flags |= 32
        if (a.whole.test(desc)) flags |= 64
        if (desc.includes(a.phrase)) flags |= 128
      }
      data[row + 4 + i] = flags
    }
  }
  const resultOffset = Math.ceil(used / 2) * 8
  const count = tools.length * 3
  reserve(resultOffset + count * 8)
  new Uint32Array(e.memory.buffer, ptr, used).set(data.subarray(0, used))
  if (e.rank_tools(ptr, used, ptr + resultOffset, count) !== 1) throw new Error('Blood rank failed')
  scored++
  const scores = new Float64Array(e.memory.buffer, ptr + resultOffset, tools.length)
  const exact = idents.length > 0 && idents.every(id => hits.has(id))
  const order = []
  for (let i = 0; i < tools.length; i++) {
    if (!Number.isFinite(scores[i])) throw new Error('Invalid score')
    if (qwords.length && scores[i] <= 0) continue
    if (!exact || data[start + stride * i] >= 900) order.push(i)
  }
  return order
    .sort((a, b) => scores[b] - scores[a] || tools[a].name.localeCompare(tools[b].name))
    .slice(0, limit)
    .map(i => tools[i])
}
