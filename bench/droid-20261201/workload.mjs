export default async function runWorkload(call, spec) {
  let calls = 0
  let intermediateCharacters = 0
  async function tracked(name, args) {
    const value = await call(name, args)
    calls += 1
    intermediateCharacters += JSON.stringify(value).length
    return value
  }
  const rows = []
  if (spec.kind === 'single') rows.push(await tracked('mcp__demo__get_pull_request', { number: 1 }))
  else if (spec.kind === 'pagination') {
    let cursor
    do {
      const args = { state: 'open', per_page: 5 }
      if (cursor !== void 0) args.cursor = cursor
      const page = await tracked('mcp__demo__list_pull_requests', args)
      rows.push(...page.pull_requests)
      cursor = page.next_cursor
    } while (cursor !== null)
  } else
    for (let offset = 0; offset < spec.count; offset += 8) {
      const batch = Array.from({ length: Math.min(8, spec.count - offset) }, (_, i) => offset + i)
      const settled = await Promise.allSettled(
        batch.map(i => tracked('mcp__demo__get_pull_request', { number: (i % 40) + 1 })),
      )
      const failed = settled.find(item => item.status === 'rejected')
      if (failed) throw failed.reason
      rows.push(...settled.map(item => item.value))
    }
  const states = { closed: 0, merged: 0, open: 0 }
  const openByAuthor = { ada: 0, bruno: 0, chen: 0, dara: 0, emil: 0, farah: 0 }
  let numberSum = 0
  for (const row of rows) {
    states[row.state] += 1
    numberSum += row.number
    if (row.state === 'open') openByAuthor[row.author] += 1
  }
  return { answer: { total: rows.length, numberSum, states, openByAuthor }, calls, intermediateCharacters }
}
